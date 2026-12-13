import { pathToFileURL } from "node:url";
import { resolveSafeWebEntryPath } from "@agentx/kernel";
import {
  attachLazyPluginMetadata,
  getLazyPluginMetadata,
  type PluginDefinition,
  type PluginManifest,
  PluginManifestSchema,
} from "@agentx/plugin-sdk";
import {
  createHintPlaceholderManifest,
  findHintMismatchInDir,
  findManifestMismatchInDir,
  type MinimalHintDeclaration,
} from "./plugin-ownership.ts";

export interface DisabledFallbackStub {
  manifest: PluginManifest;
  isPlaceholderManifest: boolean;
}

export function createFailingPluginStub(
  manifest: PluginManifest,
  errorMessage: string,
): PluginDefinition {
  return {
    manifest,
    setup() {
      throw new Error(errorMessage);
    },
  };
}

export function collectDisabledFallbackStubs(
  decl: {
    fallbackManifests?: readonly PluginManifest[];
    fallbackHints?: readonly MinimalHintDeclaration[];
  },
  disabledIds?: ReadonlySet<string>,
  persistedProvides?: ReadonlyMap<string, readonly string[]>,
): DisabledFallbackStub[] {
  if (!disabledIds || disabledIds.size === 0) return [];
  const providesById = new Map<string, Set<string>>();
  const addCandidate = (id: string, provides?: readonly string[]) => {
    if (!disabledIds.has(id)) return;
    let set = providesById.get(id);
    if (!set) {
      set = new Set(persistedProvides?.get(id) ?? []);
      providesById.set(id, set);
    }
    for (const svc of provides ?? []) set.add(svc);
  };
  for (const manifest of decl.fallbackManifests ?? []) {
    addCandidate(manifest.id, manifest.provides);
  }
  for (const hint of decl.fallbackHints ?? []) {
    addCandidate(hint.id);
  }
  return Array.from(providesById.entries()).map(([id, provides]) => ({
    manifest: createHintPlaceholderManifest({ id, mcpTools: [] }, Array.from(provides)),
    isPlaceholderManifest: true,
  }));
}

export function validateExportedManifest(
  declared: PluginManifest | undefined,
  hint: MinimalHintDeclaration | undefined,
  parsed: PluginManifest,
  pluginDir?: string,
): string | null {
  if (declared) {
    const mismatch = findManifestMismatchInDir(declared, parsed, pluginDir);
    if (mismatch) return mismatch;
  }
  if (hint) {
    const hintMismatch = findHintMismatchInDir(hint, parsed, pluginDir);
    if (hintMismatch) return hintMismatch;
  }
  return null;
}

export function createLazyLocalPluginEntry(
  declaredManifest: PluginManifest,
  targetPath: string,
  options: { hintOnly?: boolean; hint?: MinimalHintDeclaration; pluginDir?: string } = {},
): {
  definition: PluginDefinition<unknown>;
  resolveDefinition: (signal: AbortSignal) => Promise<PluginDefinition<unknown> | null>;
  isPlaceholderManifest: boolean;
} {
  const resolveDefinition = async (
    signal: AbortSignal,
  ): Promise<PluginDefinition<unknown> | null> => {
    if (signal.aborted) return null;
    const importPromise = import(
      `${pathToFileURL(targetPath).href}?load=${Date.now()}`
    ) as Promise<{
      default?: PluginDefinition<unknown>;
    }>;
    void importPromise.catch(() => undefined);
    const mod = await new Promise<{ default?: PluginDefinition<unknown> } | null>(
      (resolveImport, rejectImport) => {
        if (signal.aborted) {
          resolveImport(null);
          return;
        }
        const onAbort = () => resolveImport(null);
        signal.addEventListener("abort", onAbort, { once: true });
        importPromise.then(
          (value) => {
            signal.removeEventListener("abort", onAbort);
            resolveImport(value);
          },
          (err) => {
            signal.removeEventListener("abort", onAbort);
            rejectImport(err);
          },
        );
      },
    );
    if (signal.aborted || !mod) return null;
    if (!mod.default?.manifest || typeof mod.default.setup !== "function") {
      throw new Error(`Plugin entrypoint "${targetPath}" must default-export { manifest, setup }`);
    }
    const parsed = PluginManifestSchema.parse(mod.default.manifest);
    const mismatch = validateExportedManifest(
      options.hintOnly ? undefined : declaredManifest,
      options.hint,
      parsed,
      options.pluginDir,
    );
    if (mismatch) throw new Error(mismatch);
    if (options.hintOnly && !options.hint && parsed.id !== declaredManifest.id) {
      throw new Error(
        `Plugin manifest ID mismatch: declared "${declaredManifest.id}" but entrypoint exports "${parsed.id}"`,
      );
    }
    if (signal.aborted) return null;
    const innerMeta = getLazyPluginMetadata(mod.default);
    const concrete: PluginDefinition<unknown> = { manifest: parsed, setup: mod.default.setup };
    const nextDir = innerMeta?.pluginDir ?? options.pluginDir;
    const resolvedWeb =
      innerMeta?.webEntryPath ??
      resolveSafeWebEntryPath(nextDir, parsed.entry?.web ?? options.hint?.webEntry);
    return nextDir ||
      resolvedWeb ||
      innerMeta?.resolveDefinition ||
      innerMeta?.isPlaceholderManifest
      ? attachLazyPluginMetadata(concrete, {
          ...innerMeta,
          pluginDir: nextDir,
          webEntryPath: resolvedWeb,
          isPlaceholderManifest: innerMeta?.isPlaceholderManifest ?? false,
        })
      : concrete;
  };
  return {
    definition: {
      manifest: declaredManifest,
      setup() {
        // Replaced by `resolveDefinition` before activation.
      },
    },
    resolveDefinition,
    isPlaceholderManifest: Boolean(options.hintOnly),
  };
}
