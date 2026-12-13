import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { resolveSafeWebEntryPath } from "@agentx/kernel";
import {
  type BridgeProcessTracker,
  createOutOfProcessPlugin,
  type PluginDefinition,
  type PluginManifest,
  PluginManifestSchema,
  type PluginSource,
} from "@agentx/plugin-sdk";
import {
  createHintPlaceholderManifest,
  findHintMismatchInDir,
  findManifestMismatch,
  inspectDeclarationFile,
  inspectPackageJsonAgentx,
  inspectStandaloneSidecarManifest,
  type MinimalHintDeclaration,
  readInstallMeta,
  resolveUnifiedDirServerEntry,
} from "./plugin-ownership.ts";

/**
 * Dynamically loads local plugins placed under `$AGENTX_DATA_DIR/plugins/`.
 * Supports both in-process TS/ESM plugins (`index.ts|mjs|js`, `entry.server`, or `*.ts|mjs|js`) and
 * out-of-process JSON-RPC 2.0 plugins (`plugin.json` / `package.json#agentx` with `"mode": "out-of-process"`).
 * Works both in dev mode and inside `bun build --compile` single binaries.
 */
export interface LocalPluginsLoadOptions {
  startupSignal?: AbortSignal;
  processTracker?: BridgeProcessTracker;
  disabledIds?: ReadonlySet<string>;
}

export interface LoadedLocalPlugin {
  definition: PluginDefinition<unknown>;
  source: Exclude<PluginSource, "builtin">;
  origin?: string;
  pluginDir?: string;
  webEntryPath?: string;
  resolveDefinition?: (signal: AbortSignal) => Promise<PluginDefinition<unknown> | null>;
  isPlaceholderManifest?: boolean;
}

function createFailingPluginStub(manifest: PluginManifest, errorMessage: string): PluginDefinition {
  return {
    manifest,
    setup() {
      throw new Error(errorMessage);
    },
  };
}

function validateExportedManifest(
  declared: PluginManifest | undefined,
  hint: MinimalHintDeclaration | undefined,
  parsed: PluginManifest,
  pluginDir?: string,
): string | null {
  if (declared) {
    const mismatch = findManifestMismatch(declared, parsed);
    if (mismatch) return mismatch;
  }
  if (hint) {
    const hintMismatch = findHintMismatchInDir(hint, parsed, pluginDir);
    if (hintMismatch) return hintMismatch;
  }
  return null;
}

function createLazyLocalPluginEntry(
  declaredManifest: PluginManifest,
  targetPath: string,
  options: { hintOnly?: boolean; hint?: MinimalHintDeclaration; pluginDir?: string } = {},
): Pick<LoadedLocalPlugin, "definition" | "resolveDefinition" | "isPlaceholderManifest"> {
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
    return { manifest: parsed, setup: mod.default.setup };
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

export async function loadLocalDirectoryPluginEntries(
  pluginsDir: string,
  options: LocalPluginsLoadOptions = {},
): Promise<LoadedLocalPlugin[]> {
  if (!existsSync(pluginsDir)) return [];
  const loaded: LoadedLocalPlugin[] = [];

  for (const entry of readdirSync(pluginsDir, { withFileTypes: true })) {
    if (entry.name.startsWith(".")) continue;
    if (entry.isDirectory()) {
      const dir = join(pluginsDir, entry.name);
      const installMeta = readInstallMeta(dir);
      const source: Exclude<PluginSource, "builtin"> = installMeta?.source ?? "local";
      const origin = installMeta?.origin;
      const manifestPath = join(dir, "plugin.json");
      const manifestCheck = inspectDeclarationFile(manifestPath, !installMeta, "plugin.json");
      let fileManifest: PluginManifest | undefined;
      let hintDecl: MinimalHintDeclaration | undefined;

      if (manifestCheck.state === "corrupt") {
        const msg = `Failed to parse plugin manifest "${manifestPath}": ${manifestCheck.reason}`;
        if (installMeta) {
          loaded.push({
            definition: createFailingPluginStub(installMeta.manifest, msg),
            source,
            origin,
            pluginDir: dir,
          });
          continue;
        }
        throw new Error(msg);
      }
      if (manifestCheck.state === "valid") {
        fileManifest = manifestCheck.manifest;
      } else if (manifestCheck.state === "hint") {
        hintDecl = manifestCheck;
      }

      if (installMeta && fileManifest && installMeta.id !== fileManifest.id) {
        loaded.push({
          definition: createFailingPluginStub(
            installMeta.manifest,
            `Plugin manifest ID mismatch: install metadata declares "${installMeta.id}" but plugin.json declares "${fileManifest.id}"`,
          ),
          source,
          origin,
          pluginDir: dir,
        });
        continue;
      }

      if (!fileManifest && !hintDecl) {
        const pkgPath = join(dir, "package.json");
        const pkgCheck = inspectPackageJsonAgentx(pkgPath, true);
        if (pkgCheck.state === "corrupt") {
          const msg = `Failed to parse plugin manifest "${pkgPath}": ${pkgCheck.reason}`;
          if (installMeta) {
            loaded.push({
              definition: createFailingPluginStub(installMeta.manifest, msg),
              source,
              origin,
              pluginDir: dir,
            });
            continue;
          }
          throw new Error(msg);
        }
        if (pkgCheck.state === "valid") {
          if (installMeta && installMeta.id !== pkgCheck.manifest.id) {
            loaded.push({
              definition: createFailingPluginStub(
                installMeta.manifest,
                `Plugin manifest ID mismatch: install metadata declares "${installMeta.id}" but package.json#agentx declares "${pkgCheck.manifest.id}"`,
              ),
              source,
              origin,
              pluginDir: dir,
            });
            continue;
          }
          fileManifest = pkgCheck.manifest;
        } else if (pkgCheck.state === "hint") {
          if (installMeta && installMeta.id !== pkgCheck.id) {
            loaded.push({
              definition: createFailingPluginStub(
                installMeta.manifest,
                `Plugin manifest ID mismatch: install metadata declares "${installMeta.id}" but package.json#agentx declares "${pkgCheck.id}"`,
              ),
              source,
              origin,
              pluginDir: dir,
            });
            continue;
          }
          hintDecl = pkgCheck;
        }
      }

      const declaredManifest = fileManifest ?? installMeta?.manifest;
      const declaredId = declaredManifest?.id ?? hintDecl?.id;

      if (declaredManifest?.mode === "out-of-process") {
        loaded.push({
          definition: createOutOfProcessPlugin(declaredManifest, {
            pluginDir: dir,
            startupSignal: options.startupSignal,
            processTracker: options.processTracker,
          }) as PluginDefinition<unknown>,
          source,
          origin,
          pluginDir: dir,
          webEntryPath: resolveSafeWebEntryPath(dir, declaredManifest.entry?.web),
        });
        continue;
      }

      const declaredWebEntry = declaredManifest?.entry?.web ?? hintDecl?.webEntry;
      const entryResolved = resolveUnifiedDirServerEntry(
        dir,
        declaredManifest?.entry?.server,
        hintDecl?.serverEntry,
      );
      if (entryResolved.kind === "conflict") {
        const stubManifest =
          declaredManifest ?? (hintDecl ? createHintPlaceholderManifest(hintDecl) : undefined);
        if (stubManifest) {
          loaded.push({
            definition: createFailingPluginStub(stubManifest, entryResolved.reason),
            source,
            origin,
            pluginDir: dir,
          });
        }
        continue;
      }
      if (entryResolved.kind === "missing") continue;
      const target = entryResolved.target;

      if (declaredId && options.disabledIds?.has(declaredId)) {
        const lazyManifest =
          declaredManifest ?? (hintDecl ? createHintPlaceholderManifest(hintDecl) : undefined);
        if (lazyManifest) {
          loaded.push({
            ...createLazyLocalPluginEntry(lazyManifest, target, {
              hintOnly: !declaredManifest,
              hint: hintDecl,
              pluginDir: dir,
            }),
            source,
            origin,
            pluginDir: dir,
            webEntryPath: resolveSafeWebEntryPath(dir, declaredWebEntry),
          });
          continue;
        }
      }

      let mod: { default?: PluginDefinition<unknown> };
      try {
        mod = (await import(pathToFileURL(target).href)) as {
          default?: PluginDefinition<unknown>;
        };
      } catch (err) {
        const stubManifest =
          declaredManifest ?? (hintDecl ? createHintPlaceholderManifest(hintDecl) : undefined);
        if (stubManifest) {
          loaded.push({
            definition: createFailingPluginStub(
              stubManifest,
              `Failed to load plugin module "${target}": ${err instanceof Error ? err.message : String(err)}`,
            ),
            source,
            origin,
            pluginDir: dir,
            webEntryPath: resolveSafeWebEntryPath(dir, declaredWebEntry),
          });
          continue;
        }
        throw err;
      }

      if (mod.default?.manifest && typeof mod.default.setup === "function") {
        const parsedMod = PluginManifestSchema.parse(mod.default.manifest);
        const mismatch = validateExportedManifest(declaredManifest, hintDecl, parsedMod, dir);
        if (mismatch) {
          const stubManifest =
            declaredManifest ?? (hintDecl ? createHintPlaceholderManifest(hintDecl) : parsedMod);
          loaded.push({
            definition: createFailingPluginStub(stubManifest, mismatch),
            source,
            origin,
            pluginDir: dir,
          });
          continue;
        }
        const webRel = parsedMod.entry?.web ?? declaredWebEntry;
        loaded.push({
          definition: mod.default,
          source,
          origin,
          pluginDir: dir,
          webEntryPath: resolveSafeWebEntryPath(dir, webRel),
        });
      }
      continue;
    }

    if (!/\.(ts|js|mjs)$/.test(entry.name)) continue;
    const target = join(pluginsDir, entry.name);
    if (!existsSync(target)) continue;

    const sidecar = inspectStandaloneSidecarManifest(pluginsDir, entry.name, true);
    if (sidecar) {
      if (sidecar.inspection.state === "corrupt") {
        throw new Error(
          `Failed to parse plugin manifest "${sidecar.path}": ${sidecar.inspection.reason}`,
        );
      }
      if (sidecar.inspection.state === "valid" || sidecar.inspection.state === "hint") {
        const fullManifest =
          sidecar.inspection.state === "valid" ? sidecar.inspection.manifest : undefined;
        const placeholderManifest =
          sidecar.inspection.state === "valid"
            ? sidecar.inspection.manifest
            : createHintPlaceholderManifest(sidecar.inspection);
        if (options.disabledIds?.has(sidecar.inspection.id)) {
          loaded.push({
            ...createLazyLocalPluginEntry(placeholderManifest, target, {
              hintOnly: !fullManifest,
              hint: sidecar.inspection.state === "hint" ? sidecar.inspection : undefined,
            }),
            source: "local",
          });
          continue;
        }
        let mod: { default?: PluginDefinition<unknown> };
        try {
          mod = (await import(pathToFileURL(target).href)) as {
            default?: PluginDefinition<unknown>;
          };
        } catch (err) {
          loaded.push({
            definition: createFailingPluginStub(
              placeholderManifest,
              `Failed to load plugin module "${target}": ${err instanceof Error ? err.message : String(err)}`,
            ),
            source: "local",
          });
          continue;
        }
        if (mod.default?.manifest && typeof mod.default.setup === "function") {
          const parsedMod = PluginManifestSchema.parse(mod.default.manifest);
          const mismatch = validateExportedManifest(
            fullManifest,
            sidecar.inspection.state === "hint" ? sidecar.inspection : undefined,
            parsedMod,
          );
          if (mismatch) {
            loaded.push({
              definition: createFailingPluginStub(fullManifest ?? placeholderManifest, mismatch),
              source: "local",
            });
            continue;
          }
          loaded.push({ definition: mod.default, source: "local" });
        }
        continue;
      }
    }

    const mod = (await import(pathToFileURL(target).href)) as {
      default?: PluginDefinition<unknown>;
    };
    if (mod.default?.manifest && typeof mod.default.setup === "function") {
      loaded.push({ definition: mod.default, source: "local" });
    }
  }
  return loaded;
}

export async function loadLocalDirectoryPlugins(
  pluginsDir: string,
  options: LocalPluginsLoadOptions = {},
): Promise<PluginDefinition<unknown>[]> {
  const entries = await loadLocalDirectoryPluginEntries(pluginsDir, options);
  return entries.map((e) => e.definition);
}
