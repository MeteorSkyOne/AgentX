import { existsSync, readdirSync, readFileSync } from "node:fs";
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
      startupSignal: options.startupSignal,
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

function readJsonFileSafe(filePath: string): Record<string, unknown> | null {
  if (!existsSync(filePath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf8")) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function hasNonEmptyMcpToolsList(obj: Record<string, unknown> | null): boolean {
  if (!obj) return false;
  const contributes = obj.contributes;
  if (contributes && typeof contributes === "object" && !Array.isArray(contributes)) {
    const tools = (contributes as Record<string, unknown>).mcpTools;
    if (Array.isArray(tools) && tools.some((t) => typeof t === "string" && t.trim().length > 0)) {
      return true;
    }
  }
  const agentxMeta = obj.agentx;
  if (agentxMeta && typeof agentxMeta === "object" && !Array.isArray(agentxMeta)) {
    return hasNonEmptyMcpToolsList(agentxMeta as Record<string, unknown>);
  }
  return false;
}

function resolveLocalPluginEntry(
  pluginsDir: string,
  entry: { name: string; isDirectory: () => boolean },
): { target: string; manifestCandidates: string[] } | null {
  if (entry.isDirectory()) {
    const dir = join(pluginsDir, entry.name);
    const entryFile = ["index.ts", "index.mjs", "index.js"]
      .map((f) => join(dir, f))
      .find((p) => existsSync(p));
    if (!entryFile) return null;
    return {
      target: entryFile,
      manifestCandidates: [join(dir, "plugin.json"), join(dir, "package.json")],
    };
  }
  if (!/\.(ts|js|mjs)$/.test(entry.name)) return null;
  const target = join(pluginsDir, entry.name);
  if (!existsSync(target)) return null;
  const base = entry.name.replace(/\.(ts|js|mjs)$/, "");
  return {
    target,
    manifestCandidates: [
      join(pluginsDir, `${entry.name}.plugin.json`),
      join(pluginsDir, `${base}.plugin.json`),
    ],
  };
}

/**
 * Loads only third-party local plugins that declaratively advertise MCP tools in a
 * JSON manifest (`plugin.json`, `package.json#agentx`, or `<file>.plugin.json`) BEFORE
 * calling dynamic `import()`. Unrelated local plugins are never imported or executed,
 * guaranteeing pure stdout JSON-RPC 2.0 framing and zero unwanted side effects.
 */
export async function loadMcpToolLocalPlugins(
  pluginsDir: string,
): Promise<PluginDefinition<unknown>[]> {
  if (!existsSync(pluginsDir)) return [];
  const loaded: PluginDefinition<unknown>[] = [];

  for (const entry of readdirSync(pluginsDir, { withFileTypes: true })) {
    const resolved = resolveLocalPluginEntry(pluginsDir, entry);
    if (!resolved) continue;

    const declaresMcpTools = resolved.manifestCandidates.some((candidate) =>
      hasNonEmptyMcpToolsList(readJsonFileSafe(candidate)),
    );
    if (!declaresMcpTools) continue;

    const mod = (await import(pathToFileURL(resolved.target).href)) as {
      default?: PluginDefinition<unknown>;
    };
    const plugin = mod.default;
    if (
      plugin?.manifest &&
      typeof plugin.setup === "function" &&
      Array.isArray(plugin.manifest.contributes?.mcpTools) &&
      plugin.manifest.contributes.mcpTools.length > 0
    ) {
      loaded.push(plugin);
    }
  }
  return loaded;
}
