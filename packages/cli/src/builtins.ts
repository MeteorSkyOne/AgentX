import diagramsPlugin from "@agentx/plugin-diagrams";
import exampleNotesPlugin from "@agentx/plugin-example-notes";
import { createMcpBridgePlugin } from "@agentx/plugin-mcp-bridge";
import metricsPlugin from "@agentx/plugin-metrics";
import notificationsPlugin from "@agentx/plugin-notifications";
import roadmapPlugin from "@agentx/plugin-roadmap";
import { createAgyRuntimePlugin } from "@agentx/plugin-runtime-agy";
import { createClaudeRuntimePlugin } from "@agentx/plugin-runtime-claude";
import { createCodexRuntimePlugin } from "@agentx/plugin-runtime-codex";
import fakeRuntimePlugin from "@agentx/plugin-runtime-fake";
import { createPiRuntimePlugin } from "@agentx/plugin-runtime-pi";
import scheduledTasksPlugin from "@agentx/plugin-scheduled-tasks";
import type { PluginDefinition } from "@agentx/plugin-sdk";
import systemOpsPlugin from "@agentx/plugin-system-ops";
import terminalPlugin from "@agentx/plugin-terminal";
import workspaceFilesPlugin from "@agentx/plugin-workspace-files";

export {
  type LoadedLocalPlugin,
  type LocalPluginsLoadOptions,
  loadLocalDirectoryPluginEntries,
  loadLocalDirectoryPlugins,
} from "./local-plugins.ts";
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
  runtimeCommands?: Record<string, string>;
}

export function getBuiltinPlugins(
  options: BuiltinPluginsOptions = {},
): PluginDefinition<unknown>[] {
  const cmds = options.runtimeCommands;
  return [
    fakeRuntimePlugin as PluginDefinition<unknown>,
    createClaudeRuntimePlugin({
      command: cmds?.claude,
    }) as PluginDefinition<unknown>,
    createCodexRuntimePlugin({
      command: cmds?.codex,
    }) as PluginDefinition<unknown>,
    createPiRuntimePlugin({
      command: cmds?.pi,
    }) as PluginDefinition<unknown>,
    createAgyRuntimePlugin({
      command: cmds?.agy,
    }) as PluginDefinition<unknown>,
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
    systemOpsPlugin as PluginDefinition<unknown>,
  ];
}

export function getBuiltinPluginIds(): ReadonlySet<string> {
  return new Set(getBuiltinPlugins().map((p) => p.manifest.id));
}
