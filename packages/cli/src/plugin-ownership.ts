import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { type PluginManifest, PluginManifestSchema, type PluginSource } from "@agentx/plugin-sdk";
import { PLUGIN_ID_RE, PLUGIN_INSTALL_META_FILE } from "./plugin-installer-stage.ts";
import {
  extractStaticModuleManifestId,
  findHintMismatch,
  inspectDeclarationFile,
  inspectPackageJsonAgentx,
  inspectStandaloneSidecarManifest,
  type MinimalHintDeclaration,
} from "./plugin-manifest-inspect.ts";

export {
  createHintPlaceholderManifest,
  type DeclarationFileInspection,
  extractStaticModuleManifestId,
  findHintMismatch,
  findManifestMismatch,
  inspectDeclarationFile,
  inspectManifestJson,
  inspectPackageJsonAgentx,
  inspectStandaloneSidecarManifest,
  type ManifestFileInspection,
  type MinimalHintDeclaration,
} from "./plugin-manifest-inspect.ts";

export interface PluginInstallMeta {
  id: string;
  version: string;
  source: Exclude<PluginSource, "builtin">;
  origin: string;
  installedAt: number;
  manifest: PluginManifest;
}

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
  const manifestCheck = inspectDeclarationFile(join(dir, "plugin.json"), true, "plugin.json");
  const pkgCheck = inspectPackageJsonAgentx(join(dir, "package.json"), true);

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
    if (pkgCheck.state === "corrupt") {
      return { kind: "ambiguous", reason: pkgCheck.reason };
    }
    if (
      (manifestCheck.state === "valid" || manifestCheck.state === "hint") &&
      manifestCheck.id !== meta.id
    ) {
      return {
        kind: "ambiguous",
        reason: `${PLUGIN_INSTALL_META_FILE} declares "${meta.id}" but plugin.json declares "${manifestCheck.id}"`,
      };
    }
    if ((pkgCheck.state === "valid" || pkgCheck.state === "hint") && pkgCheck.id !== meta.id) {
      return {
        kind: "ambiguous",
        reason: `${PLUGIN_INSTALL_META_FILE} declares "${meta.id}" but package.json#agentx declares "${pkgCheck.id}"`,
      };
    }
    return { kind: "managed", id: meta.id };
  }

  if (manifestCheck.state === "corrupt") {
    return { kind: "ambiguous", reason: manifestCheck.reason };
  }
  if (pkgCheck.state === "corrupt") {
    return { kind: "ambiguous", reason: pkgCheck.reason };
  }
  const manifestId =
    manifestCheck.state === "valid" || manifestCheck.state === "hint"
      ? manifestCheck.id
      : undefined;
  const pkgId = pkgCheck.state === "valid" || pkgCheck.state === "hint" ? pkgCheck.id : undefined;
  if (manifestId && pkgId && manifestId !== pkgId) {
    return {
      kind: "ambiguous",
      reason: `plugin.json declares "${manifestId}" but package.json#agentx declares "${pkgId}"`,
    };
  }
  if (manifestId) return { kind: "manual", id: manifestId };
  if (pkgId) return { kind: "manual", id: pkgId };
  return { kind: "unmanaged", reason: "directory is not a CLI-managed plugin installation" };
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
      const installMeta = readInstallMeta(candidate);
      const manifestCheck = inspectDeclarationFile(
        join(candidate, "plugin.json"),
        true,
        "plugin.json",
      );
      const pkgCheck = inspectPackageJsonAgentx(join(candidate, "package.json"), true);

      // Jointly check ALL declared identities so relocated directories with conflicting
      // `.agentx-install.json` and `plugin.json` never slip past conflict detection.
      const declaredIds = new Set<string>();
      if (installMeta) declaredIds.add(installMeta.id);
      if (manifestCheck.state === "valid" || manifestCheck.state === "hint") {
        declaredIds.add(manifestCheck.id);
      }
      if (pkgCheck.state === "valid" || pkgCheck.state === "hint") {
        declaredIds.add(pkgCheck.id);
      }

      if (declaredIds.has(pluginId)) {
        throw new Error(
          `Cannot install plugin "${pluginId}": another plugin directory at "${candidate}" already owns or declares "${pluginId}"`,
        );
      }
      if (declaredIds.size > 0) continue;

      if (!installMeta) {
        const defaultEntry = ["index.ts", "index.mjs", "index.js"]
          .map((f) => join(candidate, f))
          .find((p) => existsSync(p));
        if (defaultEntry) {
          const staticCheck = extractStaticModuleManifestId(defaultEntry);
          if (staticCheck.kind === "id" && staticCheck.id === pluginId) {
            throw new Error(
              `Cannot install plugin "${pluginId}": local plugin directory at "${candidate}" already exports "${pluginId}"`,
            );
          }
          if (staticCheck.kind === "dynamic") {
            throw new Error(
              `Cannot install plugin "${pluginId}": unable to statically verify plugin ID of unmanaged directory "${candidate}"; add a plugin.json manifest or remove it first`,
            );
          }
        }
      }
      continue;
    }

    if (isFile && /\.(ts|js|mjs)$/.test(entry.name)) {
      const sidecar = inspectStandaloneSidecarManifest(pluginsDir, entry.name, true);
      if (
        sidecar &&
        (sidecar.inspection.state === "valid" || sidecar.inspection.state === "hint")
      ) {
        if (sidecar.inspection.id === pluginId) {
          throw new Error(
            `Cannot install plugin "${pluginId}": standalone plugin sidecar "${sidecar.path}" already declares "${pluginId}"`,
          );
        }
        continue;
      }
      const staticCheck = extractStaticModuleManifestId(candidate);
      if (staticCheck.kind === "id" && staticCheck.id === pluginId) {
        throw new Error(
          `Cannot install plugin "${pluginId}": standalone plugin file "${candidate}" already exports "${pluginId}"`,
        );
      }
      if (staticCheck.kind === "dynamic") {
        throw new Error(
          `Cannot install plugin "${pluginId}": unable to statically verify plugin ID of standalone file "${candidate}"; add a sidecar plugin.json manifest or remove it first`,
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

export type UnifiedServerEntryResult =
  | { kind: "ok"; target: string }
  | { kind: "missing" }
  | { kind: "conflict"; reason: string };

/**
 * Resolves a plugin directory's server entrypoint consistently across Install, Host, and MCP.
 * Fails closed (`conflict`) if both a manifest and a hint declare `entry.server` pointing to
 * different files.
 */
export function resolveUnifiedDirServerEntry(
  pluginDir: string,
  declaredServerEntry?: string,
  hintServerEntry?: string,
): UnifiedServerEntryResult {
  if (declaredServerEntry && hintServerEntry) {
    const declaredPath = resolveConfinedServerEntry(pluginDir, declaredServerEntry);
    const hintPath = resolveConfinedServerEntry(pluginDir, hintServerEntry);
    if (!declaredPath || !hintPath || declaredPath !== hintPath) {
      return {
        kind: "conflict",
        reason: `Plugin entry.server conflict: manifest declares "${declaredServerEntry}" but hint declares "${hintServerEntry}"`,
      };
    }
    return { kind: "ok", target: declaredPath };
  }
  const chosen = declaredServerEntry ?? hintServerEntry;
  if (chosen) {
    const resolved = resolveConfinedServerEntry(pluginDir, chosen);
    return resolved ? { kind: "ok", target: resolved } : { kind: "missing" };
  }
  const fallback = ["index.ts", "index.mjs", "index.js"]
    .map((f) => join(pluginDir, f))
    .find((p) => existsSync(p));
  return fallback ? { kind: "ok", target: fallback } : { kind: "missing" };
}

export function findHintMismatchInDir(
  hint: MinimalHintDeclaration,
  exported: PluginManifest,
  pluginDir?: string,
  sourceLabel = "entrypoint",
): string | null {
  return findHintMismatch(
    hint,
    exported,
    sourceLabel,
    pluginDir
      ? (decl, exp) => {
          const a = resolveConfinedServerEntry(pluginDir, decl);
          const b = resolveConfinedServerEntry(pluginDir, exp);
          return a !== undefined && b !== undefined ? a === b : decl.trim() === exp.trim();
        }
      : undefined,
  );
}
