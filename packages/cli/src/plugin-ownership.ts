import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { type PluginManifest, PluginManifestSchema, type PluginSource } from "@agentx/plugin-sdk";
import { PLUGIN_ID_RE, PLUGIN_INSTALL_META_FILE } from "./plugin-installer-stage.ts";

export interface PluginInstallMeta {
  id: string;
  version: string;
  source: Exclude<PluginSource, "builtin">;
  origin: string;
  installedAt: number;
  manifest: PluginManifest;
}

export type ManifestFileInspection =
  | { state: "missing" }
  | { state: "valid"; id: string; manifest: PluginManifest }
  | { state: "corrupt"; reason: string };

export type DirectoryOwnership =
  | { kind: "managed"; id: string }
  | { kind: "manual"; id: string }
  | { kind: "ambiguous"; reason: string }
  | { kind: "unmanaged"; reason: string };

export function readInstallMeta(dir: string): PluginInstallMeta | null {
  const metaPath = join(dir, PLUGIN_INSTALL_META_FILE);
  if (!existsSync(metaPath)) return null;
  try {
    const raw = JSON.parse(readFileSync(metaPath, "utf8")) as Record<string, unknown>;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    if (typeof raw.id !== "string" || !PLUGIN_ID_RE.test(raw.id)) return null;
    if (raw.source !== "local" && raw.source !== "git" && raw.source !== "npm") return null;
    if (typeof raw.origin !== "string" || typeof raw.version !== "string") return null;
    const parsedManifest = PluginManifestSchema.safeParse(raw.manifest);
    if (!parsedManifest.success) return null;
    if (parsedManifest.data.id !== raw.id) return null;
    return {
      id: raw.id,
      version: raw.version,
      source: raw.source,
      origin: raw.origin,
      installedAt: typeof raw.installedAt === "number" ? raw.installedAt : 0,
      manifest: parsedManifest.data,
    };
  } catch {
    return null;
  }
}

export function inspectManifestJson(filePath: string): ManifestFileInspection {
  if (!existsSync(filePath)) return { state: "missing" };
  try {
    const parsed = PluginManifestSchema.safeParse(JSON.parse(readFileSync(filePath, "utf8")));
    if (!parsed.success) {
      return { state: "corrupt", reason: "invalid plugin.json schema" };
    }
    return { state: "valid", id: parsed.data.id, manifest: parsed.data };
  } catch {
    return { state: "corrupt", reason: "malformed plugin.json" };
  }
}

export function inspectPluginDirectoryOwnership(dir: string): DirectoryOwnership {
  try {
    const lst = lstatSync(dir);
    if (lst.isSymbolicLink() || !lst.isDirectory()) {
      return { kind: "unmanaged", reason: "target is not a regular directory" };
    }
  } catch {
    return { kind: "unmanaged", reason: "target directory cannot be inspected" };
  }

  const metaPath = join(dir, PLUGIN_INSTALL_META_FILE);
  const manifestCheck = inspectManifestJson(join(dir, "plugin.json"));

  if (existsSync(metaPath)) {
    const meta = readInstallMeta(dir);
    if (!meta) {
      return {
        kind: "ambiguous",
        reason: `corrupt or inconsistent ${PLUGIN_INSTALL_META_FILE}`,
      };
    }
    if (manifestCheck.state === "corrupt") {
      return { kind: "ambiguous", reason: manifestCheck.reason };
    }
    if (manifestCheck.state === "valid" && manifestCheck.id !== meta.id) {
      return {
        kind: "ambiguous",
        reason: `${PLUGIN_INSTALL_META_FILE} declares "${meta.id}" but plugin.json declares "${manifestCheck.id}"`,
      };
    }
    return { kind: "managed", id: meta.id };
  }

  if (manifestCheck.state === "corrupt") {
    return { kind: "ambiguous", reason: manifestCheck.reason };
  }
  if (manifestCheck.state === "valid") {
    return { kind: "manual", id: manifestCheck.id };
  }
  return { kind: "unmanaged", reason: "directory is not a CLI-managed plugin installation" };
}

export function inspectStandaloneSidecarManifest(
  pluginsDir: string,
  fileName: string,
): { path: string; inspection: ManifestFileInspection } | null {
  const base = fileName.replace(/\.(ts|js|mjs)$/, "");
  const candidates = [
    join(pluginsDir, `${fileName}.plugin.json`),
    join(pluginsDir, `${base}.plugin.json`),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return { path: candidate, inspection: inspectManifestJson(candidate) };
    }
  }
  return null;
}

export function inspectUnmanagedMcpHint(
  filePath: string,
): { id: string; mcpTools: string[]; serverEntry?: string } | null {
  if (!existsSync(filePath)) return null;
  try {
    const raw = JSON.parse(readFileSync(filePath, "utf8")) as unknown;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    const rec = raw as Record<string, unknown>;
    if (typeof rec.id !== "string" || !PLUGIN_ID_RE.test(rec.id)) return null;
    const contributes = rec.contributes;
    if (!contributes || typeof contributes !== "object" || Array.isArray(contributes)) return null;
    const tools = (contributes as Record<string, unknown>).mcpTools;
    if (!Array.isArray(tools)) return null;
    const validTools = tools.filter(
      (t): t is string => typeof t === "string" && t.trim().length > 0,
    );
    if (validTools.length === 0) return null;
    const entry = rec.entry;
    const serverEntry =
      entry &&
      typeof entry === "object" &&
      !Array.isArray(entry) &&
      typeof (entry as Record<string, unknown>).server === "string"
        ? ((entry as Record<string, unknown>).server as string)
        : undefined;
    return { id: rec.id, mcpTools: validTools, serverEntry };
  } catch {
    return null;
  }
}

function canonicalizeJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalizeJson);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const v = (value as Record<string, unknown>)[key];
      if (v !== undefined) out[key] = canonicalizeJson(v);
    }
    return out;
  }
  return value;
}

function sortedUnique(items: readonly string[]): string[] {
  return Array.from(new Set(items)).sort();
}

function normalizeContributes(contributes: PluginManifest["contributes"]): unknown {
  const rec = (contributes ?? {}) as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(rec).sort()) {
    const v = rec[key];
    if (v === undefined) continue;
    if (Array.isArray(v)) {
      if (v.length === 0) continue;
      if (v.every((item) => typeof item === "string")) {
        out[key] = sortedUnique(v as string[]);
      } else {
        out[key] = v.map(canonicalizeJson);
      }
      continue;
    }
    out[key] = canonicalizeJson(v);
  }
  return out;
}

export function findManifestMismatch(
  declared: PluginManifest,
  exported: PluginManifest,
  sourceLabel = "entrypoint",
): string | null {
  if (declared.id !== exported.id) {
    return `Plugin manifest ID mismatch: declared "${declared.id}" but ${sourceLabel} exports "${exported.id}"`;
  }
  if (declared.mode !== exported.mode) {
    return `Plugin manifest mode mismatch: declared "${declared.mode}" but ${sourceLabel} exports "${exported.mode}"`;
  }
  if (
    JSON.stringify(sortedUnique(declared.provides)) !==
    JSON.stringify(sortedUnique(exported.provides))
  ) {
    return `Plugin manifest provides mismatch between declared manifest and ${sourceLabel} for "${declared.id}"`;
  }
  if (
    JSON.stringify(sortedUnique(declared.inject.required)) !==
    JSON.stringify(sortedUnique(exported.inject.required))
  ) {
    return `Plugin manifest inject.required mismatch between declared manifest and ${sourceLabel} for "${declared.id}"`;
  }
  if (
    JSON.stringify(sortedUnique(declared.inject.optional)) !==
    JSON.stringify(sortedUnique(exported.inject.optional))
  ) {
    return `Plugin manifest inject.optional mismatch between declared manifest and ${sourceLabel} for "${declared.id}"`;
  }
  if (
    JSON.stringify(sortedUnique(declared.permissions)) !==
    JSON.stringify(sortedUnique(exported.permissions))
  ) {
    return `Plugin manifest permissions mismatch between declared manifest and ${sourceLabel} for "${declared.id}"`;
  }
  if (
    JSON.stringify(normalizeContributes(declared.contributes)) !==
    JSON.stringify(normalizeContributes(exported.contributes))
  ) {
    return `Plugin manifest contributes mismatch between declared manifest and ${sourceLabel} for "${declared.id}"`;
  }
  if (
    JSON.stringify(canonicalizeJson(declared.configJsonSchema)) !==
    JSON.stringify(canonicalizeJson(exported.configJsonSchema))
  ) {
    return `Plugin manifest configJsonSchema mismatch between declared manifest and ${sourceLabel} for "${declared.id}"`;
  }
  if ((declared.entry?.web ?? undefined) !== (exported.entry?.web ?? undefined)) {
    return `Plugin manifest entry.web mismatch between declared manifest and ${sourceLabel} for "${declared.id}"`;
  }
  if (
    exported.entry?.server &&
    declared.entry?.server &&
    declared.entry.server !== exported.entry.server
  ) {
    return `Plugin manifest entry.server mismatch between declared manifest and ${sourceLabel} for "${declared.id}"`;
  }
  return null;
}

async function readExportedModulePluginId(entryPath: string): Promise<string | null> {
  try {
    const mod = (await import(`${pathToFileURL(entryPath).href}?conflict=${Date.now()}`)) as {
      default?: { manifest?: unknown };
    };
    const parsed = PluginManifestSchema.safeParse(mod.default?.manifest);
    return parsed.success ? parsed.data.id : null;
  } catch {
    return null;
  }
}

export async function assertNoForeignPluginIdConflict(
  pluginsDir: string,
  pluginId: string,
  targetDir: string,
): Promise<void> {
  if (!existsSync(pluginsDir)) return;
  const resolvedTarget = resolve(targetDir);
  for (const entry of readdirSync(pluginsDir, { withFileTypes: true })) {
    if (entry.name.startsWith(".")) continue;
    const candidate = resolve(pluginsDir, entry.name);
    if (candidate === resolvedTarget) continue;

    let isDir = entry.isDirectory();
    let isFile = entry.isFile();
    if (entry.isSymbolicLink()) {
      try {
        const st = statSync(candidate);
        isDir = st.isDirectory();
        isFile = st.isFile();
      } catch {
        continue;
      }
    }

    if (isDir) {
      const manifestCheck = inspectManifestJson(join(candidate, "plugin.json"));
      if (manifestCheck.state === "valid") {
        if (manifestCheck.id === pluginId) {
          throw new Error(
            `Cannot install plugin "${pluginId}": another plugin directory at "${candidate}" already declares "${pluginId}"`,
          );
        }
        continue;
      }
      const installMeta = readInstallMeta(candidate);
      if (installMeta) {
        if (installMeta.id === pluginId) {
          throw new Error(
            `Cannot install plugin "${pluginId}": another managed directory at "${candidate}" already owns "${pluginId}"`,
          );
        }
        continue;
      }
      if (manifestCheck.state === "missing") {
        const defaultEntry = ["index.ts", "index.mjs", "index.js"]
          .map((f) => join(candidate, f))
          .find((p) => existsSync(p));
        if (defaultEntry) {
          const exportedId = await readExportedModulePluginId(defaultEntry);
          if (exportedId === pluginId) {
            throw new Error(
              `Cannot install plugin "${pluginId}": local plugin directory at "${candidate}" already exports "${pluginId}"`,
            );
          }
        }
      }
      continue;
    }

    if (isFile && /\.(ts|js|mjs)$/.test(entry.name)) {
      const sidecar = inspectStandaloneSidecarManifest(pluginsDir, entry.name);
      if (sidecar?.inspection.state === "valid") {
        if (sidecar.inspection.id === pluginId) {
          throw new Error(
            `Cannot install plugin "${pluginId}": standalone plugin sidecar "${sidecar.path}" already declares "${pluginId}"`,
          );
        }
        continue;
      }
      const exportedId = await readExportedModulePluginId(candidate);
      if (exportedId === pluginId) {
        throw new Error(
          `Cannot install plugin "${pluginId}": standalone plugin file "${candidate}" already exports "${pluginId}"`,
        );
      }
    }
  }
}

export function resolveConfinedServerEntry(
  pluginDir: string,
  declared: string,
): string | undefined {
  const trimmed = declared.trim();
  if (!trimmed || isAbsolute(trimmed)) return undefined;
  let rootReal: string;
  try {
    rootReal = realpathSync(pluginDir);
  } catch {
    return undefined;
  }
  const full = resolve(rootReal, trimmed);
  if (!existsSync(full)) return undefined;
  let targetReal: string;
  try {
    targetReal = realpathSync(full);
  } catch {
    return undefined;
  }
  const rel = relative(rootReal, targetReal);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) return undefined;
  return targetReal;
}
