import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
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
import type { PluginDefinition } from "@agentx/plugin-sdk";
import terminalPlugin from "@agentx/plugin-terminal";
import workspaceFilesPlugin from "@agentx/plugin-workspace-files";

export interface BuiltinPluginsOptions {
  dbPath?: string;
  dataDir?: string;
}

export interface McpCliBuiltinPluginsOptions extends BuiltinPluginsOptions {
  scopeFilter?: {
    orgId?: string;
    projectId?: string;
  };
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
    }) as PluginDefinition<unknown>,
    workspaceFilesPlugin as PluginDefinition<unknown>,
    terminalPlugin as PluginDefinition<unknown>,
  ];
}

/**
 * Minimal built-in plugin assembly for `agentx mcp` CLI mode.
 * Deliberately excludes background schedulers, notification delivery workers,
 * metrics collectors, and agent runtimes so launching `agentx mcp` against a live
 * SQLite database never interferes with or fails active work owned by `agentx start`.
 */
export function getMcpCliBuiltinPlugins(
  options: McpCliBuiltinPluginsOptions = {},
): PluginDefinition<unknown>[] {
  return [
    createMcpBridgePlugin({
      dbPath: options.dbPath,
      dataDir: options.dataDir,
      scopeFilter: options.scopeFilter,
    }) as PluginDefinition<unknown>,
  ];
}

/**
 * Dynamically imports local TypeScript/ESM plugins placed under `$AGENTX_DATA_DIR/plugins/`.
 * Works both in dev mode and inside `bun build --compile` single binaries.
 */
export async function loadLocalDirectoryPlugins(
  pluginsDir: string,
): Promise<PluginDefinition<unknown>[]> {
  if (!existsSync(pluginsDir)) return [];
  const loaded: PluginDefinition<unknown>[] = [];

  for (const entry of readdirSync(pluginsDir, { withFileTypes: true })) {
    const target = entry.isDirectory()
      ? join(pluginsDir, entry.name, "index.ts")
      : /\.(ts|js|mjs)$/.test(entry.name)
        ? join(pluginsDir, entry.name)
        : null;
    if (!target || !existsSync(target)) continue;

    const mod = (await import(pathToFileURL(target).href)) as {
      default?: PluginDefinition<unknown>;
    };
    if (mod.default?.manifest && typeof mod.default.setup === "function") {
      loaded.push(mod.default);
    }
  }
  return loaded;
}

/**
 * Loads only third-party local plugins that explicitly declare MCP tools in
 * `manifest.contributes.mcpTools`, keeping `agentx mcp` free of unrelated
 * background services while still discovering external MCP tool plugins.
 */
export async function loadMcpToolLocalPlugins(
  pluginsDir: string,
): Promise<PluginDefinition<unknown>[]> {
  const all = await loadLocalDirectoryPlugins(pluginsDir);
  return all.filter(
    (plugin) =>
      Array.isArray(plugin.manifest.contributes?.mcpTools) &&
      plugin.manifest.contributes.mcpTools.length > 0,
  );
}
