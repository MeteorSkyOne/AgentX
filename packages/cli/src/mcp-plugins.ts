import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { resolveSafeWebEntryPath } from "@agentx/kernel";
import { createMcpBridgePlugin } from "@agentx/plugin-mcp-bridge";
import {
  type BridgeProcessTracker,
  createOutOfProcessPlugin,
  type PluginDefinition,
  type PluginManifest,
  PluginManifestSchema,
  type PluginSource,
} from "@agentx/plugin-sdk";
import {
  findManifestMismatch,
  inspectDeclarationFile,
  inspectPackageJsonAgentx,
  inspectStandaloneSidecarManifest,
  readInstallMeta,
  resolveConfinedServerEntry,
} from "./plugin-ownership.ts";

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

function resolveDirServerEntry(dir: string, declaredServerEntry?: string): string | null {
  const entryFile = declaredServerEntry
    ? resolveConfinedServerEntry(dir, declaredServerEntry)
    : ["index.ts", "index.mjs", "index.js"].map((f) => join(dir, f)).find((p) => existsSync(p));
  return entryFile ?? null;
}

async function importValidatedMcpPlugin(
  target: string,
  expected: { declared?: PluginManifest; expectedId?: string },
): Promise<PluginDefinition<unknown> | null> {
  const mod = (await import(pathToFileURL(target).href)) as {
    default?: PluginDefinition<unknown>;
  };
  const plugin = mod.default;
  if (!plugin?.manifest || typeof plugin.setup !== "function") return null;
  const parsed = PluginManifestSchema.safeParse(plugin.manifest);
  if (!parsed.success) return null;
  if (
    !Array.isArray(parsed.data.contributes?.mcpTools) ||
    parsed.data.contributes.mcpTools.length === 0
  ) {
    return null;
  }
  if (expected.declared && findManifestMismatch(expected.declared, parsed.data)) return null;
  if (expected.expectedId && parsed.data.id !== expected.expectedId) return null;
  return plugin;
}

function buildOutOfProcessMcpEntry(
  manifest: PluginManifest,
  dir: string,
  source: Exclude<PluginSource, "builtin">,
  origin: string | undefined,
  options: LoadMcpLocalPluginsOptions,
): McpLocalPluginEntry | null {
  if (!hasNonEmptyMcpToolsList(manifest as unknown as Record<string, unknown>)) return null;
  return {
    definition: createOutOfProcessPlugin(manifest, {
      pluginDir: dir,
      startupSignal: options.startupSignal,
      processTracker: options.processTracker,
    }) as PluginDefinition<unknown>,
    source,
    origin,
    pluginDir: dir,
    webEntryPath: resolveSafeWebEntryPath(dir, manifest.entry?.web),
  };
}

/**
 * Loads only third-party local plugins that declaratively advertise MCP tools in a
 * JSON manifest (`plugin.json`, `package.json#agentx`, or `<file>.plugin.json`) BEFORE
 * calling dynamic `import()`. Unrelated or disabled local plugins are never imported.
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
      const manifestCheck = inspectDeclarationFile(join(dir, "plugin.json"), true, "plugin.json");

      if (manifestCheck.state === "corrupt") continue;

      if (manifestCheck.state === "hint") {
        if (installMeta && installMeta.id !== manifestCheck.id) continue;
        if (options.disabledIds?.has(manifestCheck.id)) continue;
        const target = resolveDirServerEntry(
          dir,
          manifestCheck.serverEntry ?? installMeta?.manifest.entry?.server,
        );
        if (!target) continue;
        const plugin = await importValidatedMcpPlugin(
          target,
          installMeta ? { declared: installMeta.manifest } : { expectedId: manifestCheck.id },
        );
        if (plugin) {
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

      if (manifestCheck.state === "valid") {
        const fileManifest = manifestCheck.manifest;
        if (installMeta && installMeta.id !== fileManifest.id) continue;
        if (options.disabledIds?.has(fileManifest.id)) continue;

        if (fileManifest.mode === "out-of-process") {
          const oop = buildOutOfProcessMcpEntry(fileManifest, dir, source, origin, options);
          if (oop) loaded.push(oop);
          continue;
        }

        const declaresMcpTools =
          hasNonEmptyMcpToolsList(fileManifest as unknown as Record<string, unknown>) ||
          hasNonEmptyMcpToolsList(readJsonFileSafe(join(dir, "package.json")));
        if (!declaresMcpTools) continue;
        const target = resolveDirServerEntry(
          dir,
          fileManifest.entry?.server ?? installMeta?.manifest.entry?.server,
        );
        if (!target) continue;
        const plugin = await importValidatedMcpPlugin(target, { declared: fileManifest });
        if (plugin) {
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

      // manifestCheck.state === "missing": check package.json#agentx and installMeta BEFORE importing
      const pkgCheck = inspectPackageJsonAgentx(join(dir, "package.json"), true);
      if (pkgCheck.state === "corrupt") continue;

      if (pkgCheck.state === "valid") {
        if (installMeta && installMeta.id !== pkgCheck.id) continue;
        if (options.disabledIds?.has(pkgCheck.id)) continue;
        if (pkgCheck.manifest.mode === "out-of-process") {
          const oop = buildOutOfProcessMcpEntry(pkgCheck.manifest, dir, source, origin, options);
          if (oop) loaded.push(oop);
          continue;
        }
        if (!hasNonEmptyMcpToolsList(pkgCheck.manifest as unknown as Record<string, unknown>)) {
          continue;
        }
        const target = resolveDirServerEntry(
          dir,
          pkgCheck.manifest.entry?.server ?? installMeta?.manifest.entry?.server,
        );
        if (!target) continue;
        const plugin = await importValidatedMcpPlugin(target, { declared: pkgCheck.manifest });
        if (plugin) {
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

      if (pkgCheck.state === "hint") {
        if (installMeta && installMeta.id !== pkgCheck.id) continue;
        if (options.disabledIds?.has(pkgCheck.id)) continue;
        const target = resolveDirServerEntry(
          dir,
          pkgCheck.serverEntry ?? installMeta?.manifest.entry?.server,
        );
        if (!target) continue;
        const plugin = await importValidatedMcpPlugin(
          target,
          installMeta ? { declared: installMeta.manifest } : { expectedId: pkgCheck.id },
        );
        if (plugin) {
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

      // Neither plugin.json nor package.json#agentx exists; check installMeta
      if (!installMeta) continue;
      if (options.disabledIds?.has(installMeta.id)) continue;
      if (installMeta.manifest.mode === "out-of-process") {
        const oop = buildOutOfProcessMcpEntry(installMeta.manifest, dir, source, origin, options);
        if (oop) loaded.push(oop);
        continue;
      }
      if (!hasNonEmptyMcpToolsList(installMeta.manifest as unknown as Record<string, unknown>)) {
        continue;
      }
      const target = resolveDirServerEntry(dir, installMeta.manifest.entry?.server);
      if (!target) continue;
      const plugin = await importValidatedMcpPlugin(target, { declared: installMeta.manifest });
      if (plugin) {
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

    if (!/\.(ts|js|mjs)$/.test(entry.name)) continue;
    const target = join(pluginsDir, entry.name);
    if (!existsSync(target)) continue;

    const sidecar = inspectStandaloneSidecarManifest(pluginsDir, entry.name, true);
    if (!sidecar || sidecar.inspection.state === "corrupt") continue;
    if (sidecar.inspection.state === "valid") {
      const declared = sidecar.inspection.manifest;
      if (options.disabledIds?.has(declared.id)) continue;
      if (!hasNonEmptyMcpToolsList(declared as unknown as Record<string, unknown>)) continue;
      const plugin = await importValidatedMcpPlugin(target, { declared });
      if (plugin) {
        loaded.push({ definition: plugin, source: "local" });
      }
      continue;
    }
    if (sidecar.inspection.state === "hint") {
      if (options.disabledIds?.has(sidecar.inspection.id)) continue;
      const plugin = await importValidatedMcpPlugin(target, { expectedId: sidecar.inspection.id });
      if (plugin) {
        loaded.push({ definition: plugin, source: "local" });
      }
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
