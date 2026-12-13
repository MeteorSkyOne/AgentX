import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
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

export function assertNoForeignPluginIdConflict(
  pluginsDir: string,
  pluginId: string,
  targetDir: string,
): void {
  if (!existsSync(pluginsDir)) return;
  const resolvedTarget = resolve(targetDir);
  for (const entry of readdirSync(pluginsDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
    const candidate = resolve(pluginsDir, entry.name);
    if (candidate === resolvedTarget) continue;
    const ownership = inspectPluginDirectoryOwnership(candidate);
    if (ownership.kind === "manual" && ownership.id === pluginId) {
      throw new Error(
        `Cannot install plugin "${pluginId}": manually placed plugin directory already exists at "${candidate}"`,
      );
    }
    if (ownership.kind === "managed" && ownership.id === pluginId) {
      throw new Error(
        `Cannot install plugin "${pluginId}": another managed directory at "${candidate}" already owns "${pluginId}"`,
      );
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
