import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { resolveSafeWebEntryPath } from "@agentx/kernel";
import {
  attachLazyPluginMetadata,
  type BridgeProcessTracker,
  createOutOfProcessPlugin,
  getLazyPluginMetadata,
  type LazyPluginMetadata,
  type PluginDefinition,
  type PluginManifest,
  PluginManifestSchema,
  type PluginSource,
} from "@agentx/plugin-sdk";
import {
  collectDisabledFallbackStubs,
  createFailingPluginStub,
  createLazyLocalPluginEntry,
  validateExportedManifest,
} from "./local-plugins-helpers.ts";
import {
  createHintPlaceholderManifest,
  inspectDeclarationFile,
  inspectPluginDirDeclarations,
  inspectStandaloneSidecarManifest,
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
  persistedProvides?: ReadonlyMap<string, readonly string[]>;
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

export async function loadLocalDirectoryPluginEntries(
  pluginsDir: string,
  options: LocalPluginsLoadOptions = {},
): Promise<LoadedLocalPlugin[]> {
  if (!existsSync(pluginsDir)) return [];
  const loaded: LoadedLocalPlugin[] = [];
  const deferredCorruptStubs: LoadedLocalPlugin[] = [];
  const consumedSidecarPaths = new Set<string>();
  const standaloneSidecarFiles: Array<{ name: string; path: string }> = [];

  for (const entry of readdirSync(pluginsDir, { withFileTypes: true })) {
    if (entry.name.startsWith(".")) continue;
    if (entry.isDirectory()) {
      const dir = join(pluginsDir, entry.name);
      const installMeta = readInstallMeta(dir);
      const source: Exclude<PluginSource, "builtin"> = installMeta?.source ?? "local";
      const origin = installMeta?.origin;
      const makeDirStub = (
        manifest: PluginManifest,
        msg: string,
        isPlaceholderManifest = false,
      ): LoadedLocalPlugin => ({
        definition: createFailingPluginStub(manifest, msg),
        source,
        origin,
        pluginDir: dir,
        ...(isPlaceholderManifest ? { isPlaceholderManifest: true } : {}),
      });
      const pushDirStub = (manifest: PluginManifest, msg: string, isPlaceholderManifest = false) =>
        loaded.push(makeDirStub(manifest, msg, isPlaceholderManifest));

      const decl = inspectPluginDirDeclarations(dir, {
        allowMinimalPluginJson: !installMeta,
        installMeta,
        ignoreUnrelatedPackageJson: true,
      });
      if (decl.kind === "ignore") continue;
      if (decl.kind === "corrupt") {
        const msg = `Failed to parse plugin manifest "${decl.path}": ${decl.reason}`;
        if (installMeta) {
          pushDirStub(installMeta.manifest, msg);
          continue;
        }
        const disabledFallbacks = collectDisabledFallbackStubs(
          decl,
          options.disabledIds,
          options.persistedProvides,
        );
        if (disabledFallbacks.length > 0) {
          for (const fallback of disabledFallbacks) {
            deferredCorruptStubs.push(
              makeDirStub(fallback.manifest, msg, fallback.isPlaceholderManifest),
            );
          }
          continue;
        }
        throw new Error(msg);
      }

      const fileManifest = decl.fileManifest;
      const hintDecl = decl.hintDecl;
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
          webEntryPath: resolveSafeWebEntryPath(
            dir,
            declaredManifest.entry?.web ?? decl.effectiveWebEntry,
          ),
        });
        continue;
      }

      const declaredWebEntry = declaredManifest?.entry?.web ?? decl.effectiveWebEntry;
      const entryResolved = resolveUnifiedDirServerEntry(
        dir,
        declaredManifest?.entry?.server,
        hintDecl?.serverEntry,
      );
      if (entryResolved.kind === "conflict") {
        const stubManifest =
          declaredManifest ??
          (hintDecl
            ? createHintPlaceholderManifest(hintDecl, options.persistedProvides?.get(hintDecl.id))
            : undefined);
        if (stubManifest) {
          pushDirStub(stubManifest, entryResolved.reason, !declaredManifest);
        }
        continue;
      }
      if (entryResolved.kind === "missing") {
        if (declaredId && options.disabledIds?.has(declaredId)) {
          const persisted = options.persistedProvides?.get(declaredId);
          const stubManifest = declaredManifest
            ? {
                ...declaredManifest,
                provides: Array.from(new Set([...(persisted ?? []), ...declaredManifest.provides])),
              }
            : hintDecl
              ? createHintPlaceholderManifest(hintDecl, persisted)
              : undefined;
          if (stubManifest) {
            pushDirStub(stubManifest, `Plugin "${declaredId}" entrypoint is missing`, true);
          }
        }
        continue;
      }
      const target = entryResolved.target;

      if (declaredId && options.disabledIds?.has(declaredId)) {
        const lazyManifest =
          declaredManifest ??
          (hintDecl
            ? createHintPlaceholderManifest(hintDecl, options.persistedProvides?.get(hintDecl.id))
            : undefined);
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
          declaredManifest ??
          (hintDecl
            ? createHintPlaceholderManifest(hintDecl, options.persistedProvides?.get(hintDecl.id))
            : undefined);
        if (stubManifest) {
          loaded.push({
            ...makeDirStub(
              stubManifest,
              `Failed to load plugin module "${target}": ${err instanceof Error ? err.message : String(err)}`,
              !declaredManifest,
            ),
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
            declaredManifest ??
            (hintDecl
              ? createHintPlaceholderManifest(hintDecl, options.persistedProvides?.get(hintDecl.id))
              : parsedMod);
          pushDirStub(stubManifest, mismatch, !declaredManifest && Boolean(hintDecl));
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

    if (entry.name.endsWith(".plugin.json")) {
      standaloneSidecarFiles.push({ name: entry.name, path: join(pluginsDir, entry.name) });
      continue;
    }
    if (!/\.(ts|js|mjs)$/.test(entry.name)) continue;
    const target = join(pluginsDir, entry.name);
    if (!existsSync(target)) continue;

    const sidecar = inspectStandaloneSidecarManifest(pluginsDir, entry.name, true);
    if (sidecar) {
      consumedSidecarPaths.add(sidecar.path);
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
            : createHintPlaceholderManifest(
                sidecar.inspection,
                options.persistedProvides?.get(sidecar.inspection.id),
              );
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
            ...(!fullManifest ? { isPlaceholderManifest: true } : {}),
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
              ...(!fullManifest ? { isPlaceholderManifest: true } : {}),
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

  for (const sidecarFile of standaloneSidecarFiles) {
    if (consumedSidecarPaths.has(sidecarFile.path)) continue;
    const inspection = inspectDeclarationFile(sidecarFile.path, true, sidecarFile.name);
    if (
      (inspection.state === "valid" || inspection.state === "hint") &&
      options.disabledIds?.has(inspection.id)
    ) {
      const persisted = options.persistedProvides?.get(inspection.id);
      const stubProvides =
        inspection.state === "valid"
          ? Array.from(new Set([...(persisted ?? []), ...inspection.manifest.provides]))
          : persisted;
      const stubManifest =
        inspection.state === "valid"
          ? { ...inspection.manifest, provides: [...(stubProvides ?? [])] }
          : createHintPlaceholderManifest(inspection, stubProvides);
      deferredCorruptStubs.push({
        definition: createFailingPluginStub(
          stubManifest,
          `Plugin "${inspection.id}" entrypoint is missing`,
        ),
        source: "local",
        isPlaceholderManifest: true,
      });
    }
  }

  if (deferredCorruptStubs.length > 0) {
    const loadedIds = new Set(loaded.map((item) => item.definition.manifest.id));
    for (const candidate of deferredCorruptStubs) {
      const id = candidate.definition.manifest.id;
      if (!loadedIds.has(id)) {
        loadedIds.add(id);
        loaded.push(candidate);
      }
    }
  }

  return loaded;
}

export async function loadLocalDirectoryPlugins(
  pluginsDir: string,
  options: LocalPluginsLoadOptions = {},
): Promise<PluginDefinition<unknown>[]> {
  const entries = await loadLocalDirectoryPluginEntries(pluginsDir, options);
  return entries.map((e) => {
    const existingMeta = getLazyPluginMetadata(e.definition);
    const merged: LazyPluginMetadata = {
      ...existingMeta,
      ...(e.resolveDefinition ? { resolveDefinition: e.resolveDefinition } : {}),
      ...(e.isPlaceholderManifest !== undefined
        ? { isPlaceholderManifest: e.isPlaceholderManifest }
        : {}),
      ...(e.pluginDir !== undefined ? { pluginDir: e.pluginDir } : {}),
      ...(e.webEntryPath !== undefined ? { webEntryPath: e.webEntryPath } : {}),
    };
    return merged.resolveDefinition ||
      merged.isPlaceholderManifest ||
      merged.pluginDir ||
      merged.webEntryPath
      ? attachLazyPluginMetadata(
          { manifest: e.definition.manifest, setup: e.definition.setup },
          merged,
        )
      : e.definition;
  });
}
