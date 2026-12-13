import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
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
  PluginManifestSchema,
  type PluginSource,
} from "@agentx/plugin-sdk";
import terminalPlugin from "@agentx/plugin-terminal";
import workspaceFilesPlugin from "@agentx/plugin-workspace-files";
import { readInstallMeta } from "./plugin-installer.ts";

export {
  getMcpCliBuiltinPlugins,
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
}

export interface LoadedLocalPlugin {
  definition: PluginDefinition<unknown>;
  source: Exclude<PluginSource, "builtin">;
  origin?: string;
  pluginDir?: string;
  webEntryPath?: string;
}

function resolveConfinedServerEntry(pluginDir: string, declared: string): string | undefined {
  const trimmed = declared.trim();
  if (!trimmed || isAbsolute(trimmed)) return undefined;
  const rootReal = realpathSync(pluginDir);
  const full = resolve(rootReal, trimmed);
  if (!existsSync(full)) return undefined;
  const targetReal = realpathSync(full);
  const rel = relative(rootReal, targetReal);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) return undefined;
  return targetReal;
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
      let declaredServerEntry: string | undefined;
      let declaredWebEntry: string | undefined;

      if (existsSync(manifestPath)) {
        try {
          const raw = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, unknown>;
          if (raw && typeof raw === "object" && raw.mode === "out-of-process") {
            const manifest = PluginManifestSchema.parse(raw);
            loaded.push({
              definition: createOutOfProcessPlugin(manifest, {
                pluginDir: dir,
                startupSignal: options.startupSignal,
                processTracker: options.processTracker,
              }) as PluginDefinition<unknown>,
              source,
              origin,
              pluginDir: dir,
              webEntryPath: resolveSafeWebEntryPath(dir, manifest.entry?.web),
            });
            continue;
          }
          if (raw && typeof raw === "object") {
            const manifest = PluginManifestSchema.parse(raw);
            declaredServerEntry = manifest.entry?.server;
            declaredWebEntry = manifest.entry?.web;
          }
        } catch (err) {
          throw new Error(
            `Failed to parse plugin manifest "${manifestPath}": ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }

      const target = declaredServerEntry
        ? resolveConfinedServerEntry(dir, declaredServerEntry)
        : ["index.ts", "index.mjs", "index.js"].map((f) => join(dir, f)).find((p) => existsSync(p));
      if (!target) continue;
      const mod = (await import(pathToFileURL(target).href)) as {
        default?: PluginDefinition<unknown>;
      };
      if (mod.default?.manifest && typeof mod.default.setup === "function") {
        const webRel = mod.default.manifest.entry?.web ?? declaredWebEntry;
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
