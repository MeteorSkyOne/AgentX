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
  createHintPlaceholderManifest,
  findManifestMismatch,
  inspectDeclarationFile,
  inspectPackageJsonAgentx,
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

function createLazyLocalPluginEntry(
  declaredManifest: PluginManifest,
  targetPath: string,
  options: { hintOnly?: boolean } = {},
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
    if (options.hintOnly) {
      if (parsed.id !== declaredManifest.id) {
        throw new Error(
          `Plugin manifest ID mismatch: declared "${declaredManifest.id}" but entrypoint exports "${parsed.id}"`,
        );
      }
    } else {
      const mismatch = findManifestMismatch(declaredManifest, parsed);
      if (mismatch) {
        throw new Error(mismatch);
      }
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
      let hintDecl: { id: string; mcpTools: string[]; serverEntry?: string } | undefined;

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

      if (!fileManifest && !hintDecl && !installMeta) {
        const pkgCheck = inspectPackageJsonAgentx(join(dir, "package.json"), true);
        if (pkgCheck.state === "corrupt") {
          throw new Error(
            `Failed to parse plugin manifest "${join(dir, "package.json")}": ${pkgCheck.reason}`,
          );
        }
        if (pkgCheck.state === "valid") {
          fileManifest = pkgCheck.manifest;
        } else if (pkgCheck.state === "hint") {
          hintDecl = pkgCheck;
        }
      }

      const declaredManifest = fileManifest ?? installMeta?.manifest;
      const declaredId = declaredManifest?.id ?? hintDecl?.id;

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

      const declaredServerEntry = declaredManifest?.entry?.server ?? hintDecl?.serverEntry;
      const declaredWebEntry = declaredManifest?.entry?.web;
      const target = declaredServerEntry
        ? resolveConfinedServerEntry(dir, declaredServerEntry)
        : ["index.ts", "index.mjs", "index.js"].map((f) => join(dir, f)).find((p) => existsSync(p));
      if (!target) continue;

      if (declaredId && options.disabledIds?.has(declaredId)) {
        const lazyManifest =
          declaredManifest ?? (hintDecl ? createHintPlaceholderManifest(hintDecl) : undefined);
        if (lazyManifest) {
          loaded.push({
            ...createLazyLocalPluginEntry(lazyManifest, target, {
              hintOnly: !declaredManifest,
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
        } else if (hintDecl && parsedMod.id !== hintDecl.id) {
          loaded.push({
            definition: createFailingPluginStub(
              createHintPlaceholderManifest(hintDecl),
              `Plugin manifest ID mismatch: declared "${hintDecl.id}" but entrypoint exports "${parsedMod.id}"`,
            ),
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
          if (fullManifest) {
            const mismatch = findManifestMismatch(fullManifest, parsedMod);
            if (mismatch) {
              loaded.push({
                definition: createFailingPluginStub(fullManifest, mismatch),
                source: "local",
              });
              continue;
            }
          } else if (parsedMod.id !== sidecar.inspection.id) {
            loaded.push({
              definition: createFailingPluginStub(
                placeholderManifest,
                `Plugin manifest ID mismatch: declared "${sidecar.inspection.id}" but entrypoint exports "${parsedMod.id}"`,
              ),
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
