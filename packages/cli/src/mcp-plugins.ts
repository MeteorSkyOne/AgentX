import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { resolveSafeWebEntryPath } from "@agentx/kernel";
import { createMcpBridgePlugin } from "@agentx/plugin-mcp-bridge";
import {
  type BridgeProcessTracker,
  createOutOfProcessPlugin,
  type PluginDefinition,
  PluginManifestSchema,
  type PluginSource,
} from "@agentx/plugin-sdk";
import { readInstallMeta, resolveConfinedServerEntry } from "./plugin-ownership.ts";

export interface McpLocalPluginEntry {
  definition: PluginDefinition<unknown>;
  source: Exclude<PluginSource, "builtin">;
  origin?: string;
  pluginDir?: string;
  webEntryPath?: string;
}

export interface LoadMcpLocalPluginsOptions {
  startupSignal?: AbortSignal;
  processTracker?: BridgeProcessTracker;
  disabledIds?: ReadonlySet<string>;
}

export interface McpCliBuiltinPluginsOptions {
  dbPath?: string;
  dataDir?: string;
  scopeFilter?: {
    orgId?: string;
    projectId?: string;
  };
  startupSignal?: AbortSignal;
}

/**
 * Minimal built-in plugin assembly for `agentx mcp` CLI mode.
 * Imports ONLY `@agentx/plugin-mcp-bridge` — never loads or executes unrelated
 * background schedulers, notification workers, metrics collectors, or agent runtimes.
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

function extractDeclaredServerEntry(
  pluginJson: Record<string, unknown> | null,
  installMetaEntry?: string,
): string | undefined {
  const entry = pluginJson?.entry;
  if (entry && typeof entry === "object" && !Array.isArray(entry)) {
    const server = (entry as Record<string, unknown>).server;
    if (typeof server === "string" && server.trim()) return server;
  }
  return installMetaEntry;
}

function resolveLocalPluginEntry(
  pluginsDir: string,
  entry: { name: string; isDirectory: () => boolean },
  declaredServerEntry?: string,
): { target: string; manifestCandidates: string[] } | null {
  if (entry.isDirectory()) {
    const dir = join(pluginsDir, entry.name);
    const entryFile = declaredServerEntry
      ? resolveConfinedServerEntry(dir, declaredServerEntry)
      : ["index.ts", "index.mjs", "index.js"].map((f) => join(dir, f)).find((p) => existsSync(p));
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
 * calling dynamic `import()`. Unrelated local plugins are never imported or executed.
 */
export async function loadMcpToolLocalPluginEntries(
  pluginsDir: string,
  options: LoadMcpLocalPluginsOptions = {},
): Promise<McpLocalPluginEntry[]> {
  if (!existsSync(pluginsDir)) return [];
  const loaded: McpLocalPluginEntry[] = [];

  for (const entry of readdirSync(pluginsDir, { withFileTypes: true })) {
    if (entry.name.startsWith(".")) continue;
    if (entry.isDirectory()) {
      const dir = join(pluginsDir, entry.name);
      const installMeta = readInstallMeta(dir);
      const source: Exclude<PluginSource, "builtin"> = installMeta?.source ?? "local";
      const origin = installMeta?.origin;
      const pluginJson = readJsonFileSafe(join(dir, "plugin.json"));
      const declaredId =
        (typeof pluginJson?.id === "string" ? pluginJson.id : undefined) ?? installMeta?.id;
      if (declaredId && options.disabledIds?.has(declaredId)) continue;
      if (installMeta && typeof pluginJson?.id === "string" && pluginJson.id !== installMeta.id) {
        continue;
      }

      if (pluginJson?.mode === "out-of-process") {
        if (!hasNonEmptyMcpToolsList(pluginJson)) continue;
        const parsed = PluginManifestSchema.safeParse(pluginJson);
        if (!parsed.success) continue;
        loaded.push({
          definition: createOutOfProcessPlugin(parsed.data, {
            pluginDir: dir,
            startupSignal: options.startupSignal,
            processTracker: options.processTracker,
          }) as PluginDefinition<unknown>,
          source,
          origin,
          pluginDir: dir,
          webEntryPath: resolveSafeWebEntryPath(dir, parsed.data.entry?.web),
        });
        continue;
      }

      const declaredServerEntry = extractDeclaredServerEntry(
        pluginJson,
        installMeta?.manifest.entry?.server,
      );
      const resolved = resolveLocalPluginEntry(pluginsDir, entry, declaredServerEntry);
      if (!resolved) continue;
      const declaresMcpTools =
        hasNonEmptyMcpToolsList(
          installMeta ? (installMeta.manifest as unknown as Record<string, unknown>) : null,
        ) ||
        resolved.manifestCandidates.some((candidate) =>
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
        if (declaredId && plugin.manifest.id !== declaredId) continue;
        loaded.push({
          definition: plugin,
          source,
          origin,
          pluginDir: dir,
          webEntryPath: resolveSafeWebEntryPath(dir, plugin.manifest.entry?.web),
        });
      }
      continue;
    }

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
      if (options.disabledIds?.has(plugin.manifest.id)) continue;
      loaded.push({ definition: plugin, source: "local" });
    }
  }
  return loaded;
}

export async function loadMcpToolLocalPlugins(
  pluginsDir: string,
  options: LoadMcpLocalPluginsOptions = {},
): Promise<PluginDefinition<unknown>[]> {
  const entries = await loadMcpToolLocalPluginEntries(pluginsDir, options);
  return entries.map((e) => e.definition);
}
