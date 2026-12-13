import { randomUUID } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import {
  deleteInstalledPluginRow,
  readPluginEnabledMap,
  setInstalledPluginEnabled,
  upsertInstalledPluginRow,
} from "@agentx/kernel";
import { type PluginManifest, PluginManifestSchema, type PluginSource } from "@agentx/plugin-sdk";
import {
  assertNoEscapingSymlinks,
  classifyPluginSource,
  discoverAndValidateManifest,
  PLUGIN_ID_RE,
  PLUGIN_INSTALL_META_FILE,
  pluginIdToDirName,
  stageFromGit,
  stageFromLocal,
  stageFromNpm,
} from "./plugin-installer-stage.ts";

export {
  classifyPluginSource,
  PLUGIN_INSTALL_META_FILE,
  pluginIdToDirName,
} from "./plugin-installer-stage.ts";

const DEFAULT_CMD_TIMEOUT_MS = 60_000;

export interface PluginInstallMeta {
  id: string;
  version: string;
  source: Exclude<PluginSource, "builtin">;
  origin: string;
  installedAt: number;
  manifest: PluginManifest;
}

export interface InstalledPluginRecord {
  id: string;
  name: string;
  version: string;
  source: PluginSource;
  mode: PluginManifest["mode"];
  origin?: string;
  dir?: string;
  enabled: boolean;
  installedAt?: number;
}

export interface InstallPluginOptions {
  pluginsDir: string;
  dbPath?: string;
  force?: boolean;
  builtinIds?: ReadonlySet<string>;
  npmRegistry?: string;
  timeoutMs?: number;
}

export interface RemovePluginOptions {
  pluginsDir: string;
  dbPath?: string;
  builtinIds?: ReadonlySet<string>;
}

export interface ListInstalledPluginsOptions {
  pluginsDir: string;
  dbPath?: string;
  builtinManifests?: PluginManifest[];
}

function sanitizeManifestForMeta(manifest: PluginManifest): PluginManifest {
  if (!manifest.process?.env) return manifest;
  return {
    ...manifest,
    process: {
      ...manifest.process,
      env: Object.fromEntries(Object.keys(manifest.process.env).map((k) => [k, "[REDACTED]"])),
    },
  };
}

type DirectoryOwnership =
  | { kind: "managed"; id: string }
  | { kind: "manual"; id: string }
  | { kind: "ambiguous"; reason: string }
  | { kind: "unmanaged"; reason: string };

function inspectPluginDirectoryOwnership(dir: string): DirectoryOwnership {
  try {
    const lst = lstatSync(dir);
    if (lst.isSymbolicLink() || !lst.isDirectory()) {
      return { kind: "unmanaged", reason: "target is not a regular directory" };
    }
  } catch {
    return { kind: "unmanaged", reason: "target directory cannot be inspected" };
  }

  const metaPath = join(dir, PLUGIN_INSTALL_META_FILE);
  const manifestId = readIdFromJson(join(dir, "plugin.json"));
  if (existsSync(metaPath)) {
    const meta = readInstallMeta(dir);
    if (!meta || !PLUGIN_ID_RE.test(meta.id)) {
      return { kind: "ambiguous", reason: `corrupt ${PLUGIN_INSTALL_META_FILE}` };
    }
    if (manifestId && manifestId !== meta.id) {
      return {
        kind: "ambiguous",
        reason: `${PLUGIN_INSTALL_META_FILE} declares "${meta.id}" but plugin.json declares "${manifestId}"`,
      };
    }
    return { kind: "managed", id: meta.id };
  }

  if (manifestId && PLUGIN_ID_RE.test(manifestId)) {
    return { kind: "manual", id: manifestId };
  }

  return { kind: "unmanaged", reason: "directory is not a CLI-managed plugin installation" };
}

export async function installPlugin(
  rawSpec: string,
  options: InstallPluginOptions,
): Promise<InstalledPluginRecord> {
  const { source, target } = classifyPluginSource(rawSpec);
  const pluginsDir = resolve(options.pluginsDir);
  mkdirSync(pluginsDir, { recursive: true });
  const timeoutMs = options.timeoutMs ?? DEFAULT_CMD_TIMEOUT_MS;
  const stageDir = join(pluginsDir, `.staging-${randomUUID()}`);

  try {
    if (source === "local") {
      mkdirSync(stageDir, { recursive: true });
      await stageFromLocal(target, stageDir);
    } else if (source === "git") {
      await stageFromGit(target, stageDir, { npmRegistry: options.npmRegistry, timeoutMs });
    } else {
      mkdirSync(stageDir, { recursive: true });
      await stageFromNpm(target, stageDir, { npmRegistry: options.npmRegistry, timeoutMs });
    }

    assertNoEscapingSymlinks(stageDir);
    const manifest = await discoverAndValidateManifest(stageDir);

    if (options.builtinIds?.has(manifest.id)) {
      throw new Error(
        `Cannot install plugin "${manifest.id}": conflicts with a built-in plugin ID`,
      );
    }

    const dirName = pluginIdToDirName(manifest.id);
    const targetDir = resolve(pluginsDir, dirName);
    if (relative(pluginsDir, targetDir) !== dirName) {
      throw new Error(`Resolved install directory for "${manifest.id}" escapes plugins directory`);
    }

    const now = Date.now();
    const meta: PluginInstallMeta = {
      id: manifest.id,
      version: manifest.version,
      source,
      origin: rawSpec.trim(),
      installedAt: now,
      manifest: sanitizeManifestForMeta(manifest),
    };
    writeFileSync(join(stageDir, PLUGIN_INSTALL_META_FILE), `${JSON.stringify(meta, null, 2)}\n`);

    let enabled = true;
    const dbPayload = {
      id: manifest.id,
      version: manifest.version,
      source,
      mode: manifest.mode,
      manifest: meta.manifest,
      now,
    };

    if (existsSync(targetDir)) {
      const ownership = inspectPluginDirectoryOwnership(targetDir);
      if (ownership.kind !== "managed" || ownership.id !== manifest.id) {
        if (ownership.kind === "managed") {
          throw new Error(
            `Refusing to overwrite "${targetDir}": belongs to installed plugin "${ownership.id}", not "${manifest.id}"`,
          );
        }
        if (ownership.kind === "manual") {
          throw new Error(
            `Refusing to overwrite manually placed local plugin directory "${targetDir}" (plugin "${ownership.id}")`,
          );
        }
        throw new Error(`Refusing to overwrite "${targetDir}": ${ownership.reason}`);
      }
      if (!options.force) {
        throw new Error(
          `Plugin "${manifest.id}" is already installed at "${targetDir}"; pass --force to reinstall`,
        );
      }

      const backupDir = join(pluginsDir, `.backup-${randomUUID()}`);
      renameSync(targetDir, backupDir);
      try {
        renameSync(stageDir, targetDir);
      } catch (err) {
        renameSync(backupDir, targetDir);
        throw err;
      }
      try {
        if (options.dbPath) {
          enabled = upsertInstalledPluginRow(options.dbPath, dbPayload);
        }
      } catch (err) {
        rmSync(targetDir, { recursive: true, force: true });
        renameSync(backupDir, targetDir);
        throw err;
      }
      rmSync(backupDir, { recursive: true, force: true });
    } else {
      renameSync(stageDir, targetDir);
      try {
        if (options.dbPath) {
          enabled = upsertInstalledPluginRow(options.dbPath, dbPayload);
        }
      } catch (err) {
        rmSync(targetDir, { recursive: true, force: true });
        throw err;
      }
    }

    return {
      id: manifest.id,
      name: manifest.name,
      version: manifest.version,
      source,
      mode: manifest.mode,
      origin: meta.origin,
      dir: targetDir,
      enabled,
      installedAt: now,
    };
  } finally {
    if (existsSync(stageDir)) {
      rmSync(stageDir, { recursive: true, force: true });
    }
  }
}

export function removePlugin(
  pluginId: string,
  options: RemovePluginOptions,
): { id: string; removedDir: string } {
  if (!PLUGIN_ID_RE.test(pluginId)) {
    throw new Error(`Invalid plugin ID "${pluginId}"`);
  }
  if (options.builtinIds?.has(pluginId)) {
    throw new Error(`Cannot remove built-in plugin "${pluginId}"`);
  }

  const pluginsDir = resolve(options.pluginsDir);
  if (!existsSync(pluginsDir)) {
    throw new Error(`Plugin "${pluginId}" is not installed`);
  }

  const managedMatches: string[] = [];
  const manualMatches: string[] = [];
  for (const entry of readdirSync(pluginsDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
    const candidate = resolve(pluginsDir, entry.name);
    const ownership = inspectPluginDirectoryOwnership(candidate);
    if (ownership.kind === "managed" && ownership.id === pluginId) {
      managedMatches.push(candidate);
    } else if (ownership.kind === "manual" && ownership.id === pluginId) {
      manualMatches.push(candidate);
    }
  }

  if (managedMatches.length > 1) {
    throw new Error(`Ambiguous plugin "${pluginId}": multiple installed directories match`);
  }

  const targetDir = managedMatches[0] ?? null;
  if (!targetDir) {
    if (manualMatches.length > 0) {
      throw new Error(
        `Refusing to remove manually placed local plugin "${pluginId}" at "${manualMatches[0]}": not managed by "agentx plugin install"`,
      );
    }
    const expectedDir = resolve(pluginsDir, pluginIdToDirName(pluginId));
    if (existsSync(expectedDir)) {
      const expectedOwnership = inspectPluginDirectoryOwnership(expectedDir);
      if (expectedOwnership.kind === "managed") {
        throw new Error(
          `Refusing to remove "${expectedDir}": belongs to plugin "${expectedOwnership.id}", not "${pluginId}"`,
        );
      }
      if (expectedOwnership.kind === "manual") {
        throw new Error(
          `Refusing to remove "${expectedDir}": manually placed directory belongs to plugin "${expectedOwnership.id}", not "${pluginId}"`,
        );
      }
      throw new Error(`Refusing to remove "${expectedDir}": ${expectedOwnership.reason}`);
    }
    throw new Error(`Plugin "${pluginId}" is not installed in "${pluginsDir}"`);
  }

  const rel = relative(realpathSync(pluginsDir), realpathSync(targetDir));
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) {
    throw new Error(`Refusing to remove directory outside "${pluginsDir}"`);
  }

  const backupDir = join(pluginsDir, `.remove-backup-${randomUUID()}`);
  renameSync(targetDir, backupDir);
  try {
    if (options.dbPath) {
      deleteInstalledPluginRow(options.dbPath, pluginId);
    }
  } catch (err) {
    renameSync(backupDir, targetDir);
    throw err;
  }
  rmSync(backupDir, { recursive: true, force: true });

  return { id: pluginId, removedDir: targetDir };
}

export function setPluginEnabledOffline(pluginId: string, enabled: boolean, dbPath: string): void {
  if (!PLUGIN_ID_RE.test(pluginId)) {
    throw new Error(`Invalid plugin ID "${pluginId}"`);
  }
  setInstalledPluginEnabled(dbPath, pluginId, enabled);
}

export function listInstalledPlugins(
  options: ListInstalledPluginsOptions,
): InstalledPluginRecord[] {
  const enabledById = options.dbPath
    ? readPluginEnabledMap(options.dbPath)
    : new Map<string, boolean>();

  const byId = new Map<string, InstalledPluginRecord>();
  for (const m of options.builtinManifests ?? []) {
    byId.set(m.id, {
      id: m.id,
      name: m.name,
      version: m.version,
      source: "builtin",
      mode: m.mode,
      enabled: enabledById.get(m.id) ?? true,
    });
  }

  const pluginsDir = resolve(options.pluginsDir);
  if (existsSync(pluginsDir)) {
    for (const entry of readdirSync(pluginsDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
      const dir = join(pluginsDir, entry.name);
      const meta = readInstallMeta(dir);
      if (meta) {
        byId.set(meta.id, {
          id: meta.id,
          name: meta.manifest.name,
          version: meta.version,
          source: meta.source,
          mode: meta.manifest.mode,
          origin: meta.origin,
          dir,
          enabled: enabledById.get(meta.id) ?? true,
          installedAt: meta.installedAt,
        });
        continue;
      }
      const manifestPath = join(dir, "plugin.json");
      if (existsSync(manifestPath)) {
        try {
          const parsed = PluginManifestSchema.parse(JSON.parse(readFileSync(manifestPath, "utf8")));
          byId.set(parsed.id, {
            id: parsed.id,
            name: parsed.name,
            version: parsed.version,
            source: "local",
            mode: parsed.mode,
            dir,
            enabled: enabledById.get(parsed.id) ?? true,
          });
        } catch {
          // skip malformed external manifest in listing
        }
      }
    }
  }

  return Array.from(byId.values()).sort((a, b) => a.id.localeCompare(b.id));
}

export function readInstallMeta(dir: string): PluginInstallMeta | null {
  const metaPath = join(dir, PLUGIN_INSTALL_META_FILE);
  if (!existsSync(metaPath)) return null;
  try {
    const raw = JSON.parse(readFileSync(metaPath, "utf8")) as PluginInstallMeta;
    if (!raw || typeof raw.id !== "string" || !raw.manifest) return null;
    return raw;
  } catch {
    return null;
  }
}

function readIdFromJson(filePath: string): string | null {
  if (!existsSync(filePath)) return null;
  try {
    const raw = JSON.parse(readFileSync(filePath, "utf8")) as { id?: unknown };
    return typeof raw.id === "string" ? raw.id : null;
  } catch {
    return null;
  }
}
