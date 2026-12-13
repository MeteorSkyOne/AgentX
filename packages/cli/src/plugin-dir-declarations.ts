import { existsSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import type { PluginManifest } from "@agentx/plugin-sdk";
import {
  findHintMismatch,
  findManifestMismatch,
  inspectDeclarationFile,
  inspectPackageJsonAgentx,
  type MinimalHintDeclaration,
} from "./plugin-manifest-inspect.ts";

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

export type PluginDirDeclarationResolution =
  | {
      kind: "ok";
      fileManifest?: PluginManifest;
      hintDecl?: MinimalHintDeclaration;
      effectiveServerEntry?: string;
      effectiveWebEntry?: string;
    }
  | { kind: "ignore" }
  | {
      kind: "corrupt";
      path: string;
      reason: string;
      fallbackManifests?: PluginManifest[];
      fallbackHints?: MinimalHintDeclaration[];
    };

function makeCorruptResolution(
  path: string,
  reason: string,
  checks: ReadonlyArray<ReturnType<typeof inspectDeclarationFile>>,
): Extract<PluginDirDeclarationResolution, { kind: "corrupt" }> {
  const fallbackManifests: PluginManifest[] = [];
  const fallbackHints: MinimalHintDeclaration[] = [];
  for (const check of checks) {
    if (check.state === "valid") fallbackManifests.push(check.manifest);
    else if (check.state === "hint") fallbackHints.push(check);
  }
  return {
    kind: "corrupt",
    path,
    reason,
    ...(fallbackManifests.length > 0 ? { fallbackManifests } : {}),
    ...(fallbackHints.length > 0 ? { fallbackHints } : {}),
  };
}

function sameOptionalDirEntry(dir: string, a?: string, b?: string): boolean {
  if (!a || !b) return true;
  const ra = resolveConfinedServerEntry(dir, a);
  const rb = resolveConfinedServerEntry(dir, b);
  return ra !== undefined && rb !== undefined ? ra === rb : a.trim() === b.trim();
}

export function findManifestMismatchInDir(
  declared: PluginManifest,
  exported: PluginManifest,
  pluginDir?: string,
  sourceLabel = "entrypoint",
  options: { allowOneSidedEntry?: boolean } = {},
): string | null {
  return findManifestMismatch(declared, exported, sourceLabel, {
    compareEntry: (_field, a, b) => {
      if (a === undefined && b === undefined) return true;
      if (a === undefined || b === undefined) return Boolean(options.allowOneSidedEntry);
      return pluginDir ? sameOptionalDirEntry(pluginDir, a, b) : a.trim() === b.trim();
    },
  });
}

/**
 * Jointly inspects `plugin.json` and `package.json#agentx` in a plugin directory so
 * Installer, Host, and MCP always agree on effective `entry.server`, `entry.web`,
 * conflicts, and unrelated non-plugin scratch directories.
 */
export function inspectPluginDirDeclarations(
  dir: string,
  options: {
    allowMinimalPluginJson: boolean;
    installMeta?: { id: string } | null;
    ignoreUnrelatedPackageJson?: boolean;
  },
): PluginDirDeclarationResolution {
  const manifestPath = join(dir, "plugin.json");
  const pkgPath = join(dir, "package.json");
  const manifestCheck = inspectDeclarationFile(
    manifestPath,
    options.allowMinimalPluginJson,
    "plugin.json",
  );
  const pkgCheck = inspectPackageJsonAgentx(pkgPath, true);
  if (manifestCheck.state === "corrupt") {
    return makeCorruptResolution(manifestPath, manifestCheck.reason, [pkgCheck]);
  }

  if (pkgCheck.state === "corrupt") {
    const hasPluginArtifacts =
      Boolean(options.installMeta) ||
      manifestCheck.state !== "missing" ||
      ["index.ts", "index.mjs", "index.js"].some((f) => existsSync(join(dir, f)));
    if (options.ignoreUnrelatedPackageJson && !hasPluginArtifacts) {
      return { kind: "ignore" };
    }
    return makeCorruptResolution(pkgPath, pkgCheck.reason, [manifestCheck]);
  }

  let fileManifest: PluginManifest | undefined;
  let hintDecl: MinimalHintDeclaration | undefined;

  if (manifestCheck.state === "valid" && pkgCheck.state === "valid") {
    const mismatch = findManifestMismatchInDir(
      manifestCheck.manifest,
      pkgCheck.manifest,
      dir,
      '"package.json#agentx"',
      { allowOneSidedEntry: true },
    );
    if (mismatch) {
      return makeCorruptResolution(pkgPath, mismatch, [manifestCheck, pkgCheck]);
    }
    const mergedServer = manifestCheck.manifest.entry?.server ?? pkgCheck.manifest.entry?.server;
    const mergedWeb = manifestCheck.manifest.entry?.web ?? pkgCheck.manifest.entry?.web;
    fileManifest =
      mergedServer || mergedWeb
        ? {
            ...manifestCheck.manifest,
            entry: {
              ...(mergedServer ? { server: mergedServer } : {}),
              ...(mergedWeb ? { web: mergedWeb } : {}),
            },
          }
        : manifestCheck.manifest;
  } else if (manifestCheck.state === "valid" && pkgCheck.state === "hint") {
    const mismatch = findHintMismatchInDir(pkgCheck, manifestCheck.manifest, dir, '"plugin.json"');
    if (mismatch) {
      return makeCorruptResolution(pkgPath, mismatch, [manifestCheck, pkgCheck]);
    }
    fileManifest = manifestCheck.manifest;
    hintDecl = pkgCheck;
  } else if (manifestCheck.state === "hint" && pkgCheck.state === "valid") {
    const mismatch = findHintMismatchInDir(
      manifestCheck,
      pkgCheck.manifest,
      dir,
      '"package.json#agentx"',
    );
    if (mismatch) {
      return makeCorruptResolution(pkgPath, mismatch, [manifestCheck, pkgCheck]);
    }
    fileManifest = pkgCheck.manifest;
    hintDecl = manifestCheck;
  } else if (manifestCheck.state === "hint" && pkgCheck.state === "hint") {
    if (manifestCheck.id !== pkgCheck.id) {
      return makeCorruptResolution(
        pkgPath,
        `Plugin manifest ID mismatch: plugin.json declares "${manifestCheck.id}" but package.json#agentx declares "${pkgCheck.id}"`,
        [manifestCheck, pkgCheck],
      );
    }
    if (
      manifestCheck.version !== undefined &&
      pkgCheck.version !== undefined &&
      manifestCheck.version !== pkgCheck.version
    ) {
      return makeCorruptResolution(
        pkgPath,
        `Plugin manifest version mismatch: plugin.json declares "${manifestCheck.version}" but package.json#agentx declares "${pkgCheck.version}"`,
        [manifestCheck, pkgCheck],
      );
    }
    if (!sameOptionalDirEntry(dir, manifestCheck.serverEntry, pkgCheck.serverEntry)) {
      return makeCorruptResolution(
        pkgPath,
        "Plugin entry.server conflict between plugin.json and package.json#agentx",
        [manifestCheck, pkgCheck],
      );
    }
    if (!sameOptionalDirEntry(dir, manifestCheck.webEntry, pkgCheck.webEntry)) {
      return makeCorruptResolution(
        pkgPath,
        "Plugin entry.web conflict between plugin.json and package.json#agentx",
        [manifestCheck, pkgCheck],
      );
    }
    hintDecl = {
      id: manifestCheck.id,
      mcpTools: Array.from(new Set([...manifestCheck.mcpTools, ...pkgCheck.mcpTools])),
      version: manifestCheck.version ?? pkgCheck.version,
      serverEntry: manifestCheck.serverEntry ?? pkgCheck.serverEntry,
      webEntry: manifestCheck.webEntry ?? pkgCheck.webEntry,
    };
  } else {
    fileManifest =
      manifestCheck.state === "valid"
        ? manifestCheck.manifest
        : pkgCheck.state === "valid"
          ? pkgCheck.manifest
          : undefined;
    hintDecl =
      manifestCheck.state === "hint"
        ? manifestCheck
        : pkgCheck.state === "hint"
          ? pkgCheck
          : undefined;
  }

  if (options.installMeta && fileManifest && options.installMeta.id !== fileManifest.id) {
    return makeCorruptResolution(
      manifestPath,
      `Plugin manifest ID mismatch: install metadata declares "${options.installMeta.id}" but manifest declares "${fileManifest.id}"`,
      [manifestCheck, pkgCheck],
    );
  }
  if (options.installMeta && hintDecl && options.installMeta.id !== hintDecl.id) {
    return makeCorruptResolution(
      pkgPath,
      `Plugin manifest ID mismatch: install metadata declares "${options.installMeta.id}" but hint declares "${hintDecl.id}"`,
      [manifestCheck, pkgCheck],
    );
  }

  return {
    kind: "ok",
    fileManifest,
    hintDecl,
    effectiveServerEntry: fileManifest?.entry?.server ?? hintDecl?.serverEntry,
    effectiveWebEntry: fileManifest?.entry?.web ?? hintDecl?.webEntry,
  };
}
