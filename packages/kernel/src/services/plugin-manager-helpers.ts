import { existsSync, mkdirSync, realpathSync, statSync } from "node:fs";
import { extname, isAbsolute, relative, resolve } from "node:path";
import type { PluginDefinition, PluginSnapshot } from "@agentx/core";
import type {
  PluginConfigScopeType,
  PluginLifecycleState,
  PluginManifest,
  PluginMode,
  PluginSource,
} from "@agentx/protocol";
import { eq } from "drizzle-orm";
import { type KernelDatabase, openKernelDatabase } from "../db/database.ts";
import { plugins as pluginsTable } from "../db/schema.ts";
import type { ConfigValidationIssue } from "./plugin-config-schema.ts";

export const MAX_WEB_ENTRY_BYTES = 2 * 1024 * 1024;
const ALLOWED_WEB_EXTS = new Set([".js", ".mjs"]);

export interface PluginRegistrationMeta {
  source?: PluginSource;
  origin?: string;
  pluginDir?: string;
  webEntryPath?: string;
  resolveDefinition?: (signal: AbortSignal) => Promise<PluginDefinition<unknown> | null>;
  isPlaceholderManifest?: boolean;
}

export interface StoredPluginMeta {
  manifest: PluginManifest;
  source: PluginSource;
  origin?: string;
  pluginDir?: string;
  webEntryPath?: string;
  isPlaceholderManifest: boolean;
}

export interface ManagedPluginInfo {
  id: string;
  name: string;
  version: string;
  description?: string;
  source: PluginSource;
  mode: PluginMode;
  state: PluginLifecycleState;
  enabled: boolean;
  permissions: PluginManifest["permissions"];
  provides: string[];
  inject: PluginManifest["inject"];
  contributes?: PluginManifest["contributes"];
  configJsonSchema?: Record<string, unknown>;
  hasWebEntry: boolean;
  webEntryUrl?: string;
  instanceId: string;
  activationEpoch: number;
  error?: string;
  startedAt?: number;
  stoppedAt?: number;
}

export interface PluginConfigResponse {
  pluginId: string;
  scopeType: PluginConfigScopeType;
  scopeId: string;
  config: Record<string, unknown>;
  effectiveConfig: Record<string, unknown>;
  configJsonSchema?: Record<string, unknown>;
}

export class PluginNotFoundError extends Error {
  constructor(pluginId: string) {
    super(`Plugin "${pluginId}" is not registered`);
    this.name = "PluginNotFoundError";
  }
}

export class PluginConfigValidationError extends Error {
  readonly issues: ConfigValidationIssue[];
  constructor(issues: ConfigValidationIssue[]) {
    super(issues.map((i) => `${i.path}: ${i.message}`).join("; "));
    this.name = "PluginConfigValidationError";
    this.issues = issues;
  }
}

export class PluginActivationFailedError extends Error {
  readonly plugin: ManagedPluginInfo;
  constructor(plugin: ManagedPluginInfo) {
    super(plugin.error ?? `Plugin "${plugin.id}" failed to activate (state: ${plugin.state})`);
    this.name = "PluginActivationFailedError";
    this.plugin = plugin;
  }
}

/**
 * Resolves an external plugin's web entry strictly inside `pluginDir` (post-realpath).
 * Returns undefined if not declared/missing or if path traversal / symlink escape is detected.
 */
export function resolveSafeWebEntryPath(
  pluginDir: string | undefined,
  declaredEntry: string | undefined,
): string | undefined {
  if (!pluginDir || !declaredEntry) return undefined;
  const trimmed = declaredEntry.trim();
  if (!trimmed || isAbsolute(trimmed)) return undefined;
  if (!existsSync(pluginDir)) return undefined;

  let rootReal: string;
  try {
    rootReal = realpathSync(pluginDir);
  } catch {
    return undefined;
  }

  const candidate = resolve(rootReal, trimmed);
  const preRel = relative(rootReal, candidate);
  if (!preRel || preRel.startsWith("..") || isAbsolute(preRel)) return undefined;
  if (!existsSync(candidate)) return undefined;

  let realTarget: string;
  try {
    realTarget = realpathSync(candidate);
  } catch {
    return undefined;
  }

  const rel = relative(rootReal, realTarget);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) return undefined;
  if (!ALLOWED_WEB_EXTS.has(extname(realTarget).toLowerCase())) return undefined;
  try {
    const st = statSync(realTarget);
    if (!st.isFile() || st.size > MAX_WEB_ENTRY_BYTES) return undefined;
  } catch {
    return undefined;
  }
  return realTarget;
}

export function snapshotToFallbackManifest(snap: PluginSnapshot): PluginManifest {
  return {
    id: snap.id,
    name: snap.name,
    version: snap.version,
    engineVersion: "^2.0.0",
    mode: "in-process",
    provides: snap.provides,
    inject: { required: snap.requiredServices, optional: snap.optionalServices },
    permissions: snap.permissions,
  };
}

export function sanitizeManifestForStorage(manifest: PluginManifest): PluginManifest {
  if (!manifest.process?.env) return manifest;
  return {
    ...manifest,
    process: {
      ...manifest.process,
      env: Object.fromEntries(Object.keys(manifest.process.env).map((k) => [k, "[REDACTED]"])),
    },
  };
}

export function upsertInstalledPluginRow(
  dbPath: string,
  row: {
    id: string;
    version: string;
    source: PluginSource;
    mode: PluginMode;
    manifest: PluginManifest;
    now: number;
  },
): boolean {
  mkdirSync(resolve(dbPath, ".."), { recursive: true });
  const kdb = openKernelDatabase(dbPath);
  try {
    const existing = kdb.db
      .select({ enabled: pluginsTable.enabled })
      .from(pluginsTable)
      .where(eq(pluginsTable.id, row.id))
      .get();
    const enabled = existing?.enabled ?? true;
    const manifestJson = JSON.stringify(sanitizeManifestForStorage(row.manifest));
    kdb.db
      .insert(pluginsTable)
      .values({
        id: row.id,
        version: row.version,
        source: row.source,
        mode: row.mode,
        enabled,
        manifestJson,
        installedAt: row.now,
        updatedAt: row.now,
      })
      .onConflictDoUpdate({
        target: pluginsTable.id,
        set: {
          version: row.version,
          source: row.source,
          mode: row.mode,
          manifestJson,
          updatedAt: row.now,
        },
      })
      .run();
    return enabled;
  } finally {
    kdb.close();
  }
}

export function deleteInstalledPluginRow(dbPath: string, pluginId: string): void {
  if (!existsSync(dbPath)) return;
  const kdb = openKernelDatabase(dbPath);
  try {
    kdb.db.delete(pluginsTable).where(eq(pluginsTable.id, pluginId)).run();
  } finally {
    kdb.close();
  }
}

export function setInstalledPluginEnabled(
  dbPath: string,
  pluginId: string,
  enabled: boolean,
): void {
  mkdirSync(resolve(dbPath, ".."), { recursive: true });
  const kdb = openKernelDatabase(dbPath);
  try {
    const now = Date.now();
    const existing = kdb.db
      .select({ id: pluginsTable.id })
      .from(pluginsTable)
      .where(eq(pluginsTable.id, pluginId))
      .get();
    if (existing) {
      kdb.db
        .update(pluginsTable)
        .set({ enabled, updatedAt: now })
        .where(eq(pluginsTable.id, pluginId))
        .run();
    } else {
      kdb.db
        .insert(pluginsTable)
        .values({
          id: pluginId,
          version: "0.0.0",
          source: "local",
          mode: "in-process",
          enabled,
          manifestJson: "{}",
          installedAt: now,
          updatedAt: now,
        })
        .run();
    }
  } finally {
    kdb.close();
  }
}

export function readPersistedProvidesMap(kdb: KernelDatabase): Map<string, string[]> {
  const map = new Map<string, string[]>();
  const rows = kdb.db
    .select({ id: pluginsTable.id, manifestJson: pluginsTable.manifestJson })
    .from(pluginsTable)
    .all();
  for (const row of rows) {
    if (!row.manifestJson) continue;
    try {
      const parsed = JSON.parse(row.manifestJson) as { provides?: unknown };
      if (Array.isArray(parsed?.provides)) {
        const provides = parsed.provides.filter(
          (s): s is string => typeof s === "string" && s.trim().length > 0,
        );
        if (provides.length > 0) map.set(row.id, provides);
      }
    } catch {
      // ignore invalid persisted JSON
    }
  }
  return map;
}

export function readPersistedConfigSchema(
  kdb: KernelDatabase,
  pluginId: string,
): Record<string, unknown> | undefined {
  const row = kdb.db
    .select({ manifestJson: pluginsTable.manifestJson })
    .from(pluginsTable)
    .where(eq(pluginsTable.id, pluginId))
    .get();
  if (!row?.manifestJson) return undefined;
  try {
    const parsed = JSON.parse(row.manifestJson) as { configJsonSchema?: unknown };
    if (
      parsed &&
      typeof parsed.configJsonSchema === "object" &&
      parsed.configJsonSchema !== null &&
      !Array.isArray(parsed.configJsonSchema)
    ) {
      return parsed.configJsonSchema as Record<string, unknown>;
    }
  } catch {
    // ignore invalid persisted JSON
  }
  return undefined;
}

export function persistManagedPluginRow(
  kdb: KernelDatabase,
  meta: StoredPluginMeta | undefined,
  snap: PluginSnapshot,
  enabled: boolean | undefined,
  now: number,
): void {
  const pluginId = snap.id;
  if (!meta || meta.isPlaceholderManifest) {
    const existing = kdb.db
      .select({ id: pluginsTable.id })
      .from(pluginsTable)
      .where(eq(pluginsTable.id, pluginId))
      .get();
    if (existing) {
      const updateSet = meta?.isPlaceholderManifest
        ? enabled === undefined
          ? undefined
          : { enabled, updatedAt: now }
        : enabled === undefined
          ? { version: snap.version, updatedAt: now }
          : { version: snap.version, enabled, updatedAt: now };
      if (updateSet) {
        kdb.db.update(pluginsTable).set(updateSet).where(eq(pluginsTable.id, pluginId)).run();
      }
      return;
    }
  }
  const manifest = meta?.manifest ?? snapshotToFallbackManifest(snap);
  const source = meta?.source ?? "builtin";
  const manifestJson = JSON.stringify(sanitizeManifestForStorage(manifest));
  const updateFields = {
    version: snap.version,
    source,
    mode: manifest.mode,
    manifestJson,
    updatedAt: now,
    ...(enabled === undefined ? {} : { enabled }),
  };
  kdb.db
    .insert(pluginsTable)
    .values({
      id: pluginId,
      version: snap.version,
      source,
      mode: manifest.mode,
      enabled: enabled ?? true,
      manifestJson,
      installedAt: now,
      updatedAt: now,
    })
    .onConflictDoUpdate({ target: pluginsTable.id, set: updateFields })
    .run();
}

export function readPluginEnabledMap(dbPath: string): Map<string, boolean> {
  const map = new Map<string, boolean>();
  if (!existsSync(dbPath)) return map;
  const kdb = openKernelDatabase(dbPath);
  try {
    for (const row of kdb.db
      .select({ id: pluginsTable.id, enabled: pluginsTable.enabled })
      .from(pluginsTable)
      .all()) {
      map.set(row.id, row.enabled);
    }
  } finally {
    kdb.close();
  }
  return map;
}
