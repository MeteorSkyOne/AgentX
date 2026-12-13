import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { resolveSafeWebEntryPath } from "@agentx/kernel";
import diagramsPlugin from "@agentx/plugin-diagrams";
import exampleNotesPlugin from "@agentx/plugin-example-notes";
import { createMcpBridgePlugin } from "@agentx/plugin-mcp-bridge";
import metricsPlugin from "@agentx/plugin-metrics";
import notificationsPlugin from "@agentx/plugin-notifications";
import roadmapPlugin from "@agentx/plugin-roadmap";
import agyRuntimePlugin from "@agentx/plugin-runtime-agy";
import claudeRuntimePlugin from "@agentx/plugin-runtime-claude";
import codexRuntimePlugin from "@agentx/plugin-runtime-codex";
import fakeRuntimePlugin from "@agentx/plugin-runtime-fake";
import piRuntimePlugin from "@agentx/plugin-runtime-pi";
import scheduledTasksPlugin from "@agentx/plugin-scheduled-tasks";
import {
  type BridgeProcessTracker,
  createOutOfProcessPlugin,
  type PluginDefinition,
  type PluginManifest,
  PluginManifestSchema,
  type PluginSource,
} from "@agentx/plugin-sdk";
import terminalPlugin from "@agentx/plugin-terminal";
import workspaceFilesPlugin from "@agentx/plugin-workspace-files";
import {
  findManifestMismatch,
  inspectManifestJson,
  inspectStandaloneSidecarManifest,
  readInstallMeta,
  resolveConfinedServerEntry,
} from "./plugin-ownership.ts";

export {
  getMcpCliBuiltinPlugins,
  loadMcpToolLocalPluginEntries,
  loadMcpToolLocalPlugins,
  type McpCliBuiltinPluginsOptions,
} from "./mcp-plugins.ts";

export interface BuiltinPluginsOptions {
  dbPath?: string;
  dataDir?: string;
  startupSignal?: AbortSignal;
}

export function getBuiltinPlugins(
  options: BuiltinPluginsOptions = {},
): PluginDefinition<unknown>[] {
  return [
    fakeRuntimePlugin as PluginDefinition<unknown>,
    claudeRuntimePlugin as PluginDefinition<unknown>,
    codexRuntimePlugin as PluginDefinition<unknown>,
    piRuntimePlugin as PluginDefinition<unknown>,
    agyRuntimePlugin as PluginDefinition<unknown>,
    exampleNotesPlugin as PluginDefinition<unknown>,
    roadmapPlugin as PluginDefinition<unknown>,
    scheduledTasksPlugin as PluginDefinition<unknown>,
    metricsPlugin as PluginDefinition<unknown>,
    notificationsPlugin as PluginDefinition<unknown>,
    diagramsPlugin as PluginDefinition<unknown>,
    createMcpBridgePlugin({
      dbPath: options.dbPath,
      dataDir: options.dataDir,
      startupSignal: options.startupSignal,
    }) as PluginDefinition<unknown>,
    workspaceFilesPlugin as PluginDefinition<unknown>,
    terminalPlugin as PluginDefinition<unknown>,
  ];
}

export function getBuiltinPluginIds(): ReadonlySet<string> {
  return new Set(getBuiltinPlugins().map((p) => p.manifest.id));
}

/**
 * Dynamically loads local plugins placed under `$AGENTX_DATA_DIR/plugins/`.
 * Supports both in-process TS/ESM plugins (`index.ts|mjs|js`, `entry.server`, or `*.ts|mjs|js`) and
 * out-of-process JSON-RPC 2.0 plugins (`plugin.json` with `"mode": "out-of-process"`).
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
}

function createFailingPluginStub(manifest: PluginManifest, errorMessage: string): PluginDefinition {
  return {
    manifest,
    setup() {
      throw new Error(errorMessage);
    },
  };
}

function createLazyLocalPlugin(
  declaredManifest: PluginManifest,
  targetPath: string,
): PluginDefinition {
  return {
    manifest: declaredManifest,
    async setup(ctx) {
      if (ctx.signal.aborted) return;
      const importPromise = import(
        `${pathToFileURL(targetPath).href}?load=${Date.now()}`
      ) as Promise<{
        default?: PluginDefinition<unknown>;
      }>;
      void importPromise.catch(() => undefined);
      const mod = await new Promise<{ default?: PluginDefinition<unknown> } | null>(
        (resolveImport, rejectImport) => {
          if (ctx.signal.aborted) {
            resolveImport(null);
            return;
          }
          const onAbort = () => resolveImport(null);
          ctx.signal.addEventListener("abort", onAbort, { once: true });
          importPromise.then(
            (value) => {
              ctx.signal.removeEventListener("abort", onAbort);
              resolveImport(value);
            },
            (err) => {
              ctx.signal.removeEventListener("abort", onAbort);
              rejectImport(err);
            },
          );
        },
      );
      if (ctx.signal.aborted || !mod) return;
      if (!mod.default?.manifest || typeof mod.default.setup !== "function") {
        throw new Error(
          `Plugin entrypoint "${targetPath}" must default-export { manifest, setup }`,
        );
      }
      const parsed = PluginManifestSchema.parse(mod.default.manifest);
      const mismatch = findManifestMismatch(declaredManifest, parsed);
      if (mismatch) {
        throw new Error(mismatch);
      }
      if (ctx.signal.aborted) return;
      return mod.default.setup(ctx);
    },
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
      const manifestCheck = inspectManifestJson(manifestPath);
      let fileManifest: PluginManifest | undefined;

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

      const declaredManifest = fileManifest ?? installMeta?.manifest;
      const declaredId = declaredManifest?.id;

      if (fileManifest?.mode === "out-of-process") {
        loaded.push({
          definition: createOutOfProcessPlugin(fileManifest, {
            pluginDir: dir,
            startupSignal: options.startupSignal,
            processTracker: options.processTracker,
          }) as PluginDefinition<unknown>,
          source,
          origin,
          pluginDir: dir,
          webEntryPath: resolveSafeWebEntryPath(dir, fileManifest.entry?.web),
        });
        continue;
      }

      const declaredServerEntry = declaredManifest?.entry?.server;
      const declaredWebEntry = declaredManifest?.entry?.web;
      const target = declaredServerEntry
        ? resolveConfinedServerEntry(dir, declaredServerEntry)
        : ["index.ts", "index.mjs", "index.js"].map((f) => join(dir, f)).find((p) => existsSync(p));
      if (!target) continue;

      if (declaredManifest && declaredId && options.disabledIds?.has(declaredId)) {
        loaded.push({
          definition: createLazyLocalPlugin(declaredManifest, target),
          source,
          origin,
          pluginDir: dir,
          webEntryPath: resolveSafeWebEntryPath(dir, declaredWebEntry),
        });
        continue;
      }

      let mod: { default?: PluginDefinition<unknown> };
      try {
        mod = (await import(pathToFileURL(target).href)) as {
          default?: PluginDefinition<unknown>;
        };
      } catch (err) {
        if (declaredManifest) {
          loaded.push({
            definition: createFailingPluginStub(
              declaredManifest,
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
        if (declaredManifest) {
          const mismatch = findManifestMismatch(declaredManifest, parsedMod);
          if (mismatch) {
            loaded.push({
              definition: createFailingPluginStub(declaredManifest, mismatch),
              source,
              origin,
              pluginDir: dir,
            });
            continue;
          }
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

    const sidecar = inspectStandaloneSidecarManifest(pluginsDir, entry.name);
    if (sidecar) {
      if (sidecar.inspection.state === "corrupt") {
        throw new Error(
          `Failed to parse plugin manifest "${sidecar.path}": ${sidecar.inspection.reason}`,
        );
      }
      if (sidecar.inspection.state === "valid") {
        const declaredManifest = sidecar.inspection.manifest;
        if (options.disabledIds?.has(declaredManifest.id)) {
          loaded.push({
            definition: createLazyLocalPlugin(declaredManifest, target),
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
              declaredManifest,
              `Failed to load plugin module "${target}": ${err instanceof Error ? err.message : String(err)}`,
            ),
            source: "local",
          });
          continue;
        }
        if (mod.default?.manifest && typeof mod.default.setup === "function") {
          const parsedMod = PluginManifestSchema.parse(mod.default.manifest);
          const mismatch = findManifestMismatch(declaredManifest, parsedMod);
          if (mismatch) {
            loaded.push({
              definition: createFailingPluginStub(declaredManifest, mismatch),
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
