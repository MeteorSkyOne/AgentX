import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { relative } from "node:path";
import {
  type PluginDefinition,
  type PluginEngine,
  PluginLifecycleError,
  type PluginSnapshot,
  type StopPluginOptions,
} from "@agentx/core";
import type {
  PluginConfigScope,
  PluginConfigScopeType,
  PluginManifest,
  PluginSource,
} from "@agentx/protocol";
import { eq } from "drizzle-orm";
import type { KernelDatabase } from "../db/database.ts";
import { plugins } from "../db/schema.ts";
import { validatePluginConfig } from "./plugin-config-schema.ts";
import {
  MAX_WEB_ENTRY_BYTES,
  type ManagedPluginInfo,
  PluginActivationFailedError,
  type PluginConfigResponse,
  PluginConfigValidationError,
  PluginNotFoundError,
  type PluginRegistrationMeta,
  resolveSafeWebEntryPath,
  sanitizeManifestForStorage,
  snapshotToFallbackManifest,
} from "./plugin-manager-helpers.ts";
import type { PluginStorageService } from "./storage.ts";

export {
  deleteInstalledPluginRow,
  type ManagedPluginInfo,
  PluginActivationFailedError,
  type PluginConfigResponse,
  PluginConfigValidationError,
  PluginNotFoundError,
  type PluginRegistrationMeta,
  readPluginEnabledMap,
  resolveSafeWebEntryPath,
  setInstalledPluginEnabled,
  upsertInstalledPluginRow,
} from "./plugin-manager-helpers.ts";

export interface PluginManagerDeps {
  db: KernelDatabase;
  engine: PluginEngine;
  storage: PluginStorageService;
}

export class PluginManagerService {
  private readonly kdb: KernelDatabase;
  private readonly engine: PluginEngine;
  private readonly storage: PluginStorageService;
  private readonly metaById = new Map<
    string,
    {
      manifest: PluginManifest;
      source: PluginSource;
      origin?: string;
      pluginDir?: string;
      webEntryPath?: string;
    }
  >();
  private readonly locks = new Map<string, Promise<unknown>>();

  constructor(deps: PluginManagerDeps) {
    this.kdb = deps.db;
    this.engine = deps.engine;
    this.storage = deps.storage;
  }

  registerPlugin<TConfig = Record<string, unknown>>(
    plugin: PluginDefinition<TConfig>,
    meta: PluginRegistrationMeta = {},
  ): void {
    this.engine.register(plugin);
    const id = plugin.manifest.id;
    const resolvedWebEntry =
      meta.webEntryPath && meta.pluginDir
        ? resolveSafeWebEntryPath(meta.pluginDir, relative(meta.pluginDir, meta.webEntryPath))
        : resolveSafeWebEntryPath(meta.pluginDir, plugin.manifest.entry?.web);
    this.metaById.set(id, {
      manifest: plugin.manifest,
      source: meta.source ?? "builtin",
      origin: meta.origin,
      pluginDir: meta.pluginDir,
      webEntryPath: resolvedWebEntry,
    });
  }

  /**
   * Synchronizes every registered plugin into SQLite `plugins` table while preserving
   * any existing `enabled` flag persisted across restarts.
   */
  syncWithDatabase(): void {
    const now = Date.now();
    for (const snap of this.engine.listPlugins()) {
      const id = snap.id;
      const meta = this.metaById.get(id);
      const manifest = meta?.manifest ?? snapshotToFallbackManifest(snap);
      const source = meta?.source ?? "builtin";
      const manifestJson = JSON.stringify(sanitizeManifestForStorage(manifest));
      this.kdb.db
        .insert(plugins)
        .values({
          id,
          version: snap.version,
          source,
          mode: manifest.mode,
          enabled: true,
          manifestJson,
          installedAt: now,
          updatedAt: now,
        })
        .onConflictDoUpdate({
          target: plugins.id,
          set: {
            version: snap.version,
            source,
            mode: manifest.mode,
            manifestJson,
            updatedAt: now,
          },
        })
        .run();
    }
  }

  getDisabledPluginIds(): Set<string> {
    const rows = this.kdb.db
      .select({ id: plugins.id })
      .from(plugins)
      .where(eq(plugins.enabled, false))
      .all();
    return new Set(rows.map((r) => r.id));
  }

  listPlugins(): ManagedPluginInfo[] {
    const enabledById = new Map<string, boolean>();
    const dbRows = this.kdb.db
      .select({ id: plugins.id, enabled: plugins.enabled })
      .from(plugins)
      .all();
    for (const row of dbRows) {
      enabledById.set(row.id, row.enabled);
    }

    return this.engine
      .listPlugins()
      .map((snap) => this.buildManagedInfo(snap, enabledById.get(snap.id) ?? true))
      .sort((a, b) => a.id.localeCompare(b.id));
  }

  getPlugin(pluginId: string): ManagedPluginInfo | null {
    const snap = this.findSnapshot(pluginId);
    if (!snap) return null;
    const row = this.kdb.db
      .select({ enabled: plugins.enabled })
      .from(plugins)
      .where(eq(plugins.id, pluginId))
      .get();
    return this.buildManagedInfo(snap, row?.enabled ?? true);
  }

  enablePlugin(pluginId: string): Promise<ManagedPluginInfo> {
    return this.withPluginLock(pluginId, async () => {
      if (!this.findSnapshot(pluginId)) throw new PluginNotFoundError(pluginId);
      await this.runActivationOp(pluginId, () => this.engine.startPlugin(pluginId));
      const snapAfter = this.engine.getSnapshot(pluginId);
      this.setPersistedEnabled(pluginId, snapAfter, true);
      return this.buildManagedInfo(snapAfter, true);
    });
  }

  disablePlugin(pluginId: string, options: StopPluginOptions = {}): Promise<ManagedPluginInfo> {
    return this.withPluginLock(pluginId, async () => {
      if (!this.findSnapshot(pluginId)) throw new PluginNotFoundError(pluginId);
      await this.engine.stopPlugin(pluginId, options);
      const snapAfter = this.engine.getSnapshot(pluginId);
      this.setPersistedEnabled(pluginId, snapAfter, false);
      return this.buildManagedInfo(snapAfter, false);
    });
  }

  reloadPlugin(pluginId: string, options: StopPluginOptions = {}): Promise<ManagedPluginInfo> {
    return this.withPluginLock(pluginId, async () => {
      if (!this.findSnapshot(pluginId)) throw new PluginNotFoundError(pluginId);
      await this.runActivationOp(pluginId, () =>
        this.engine.reloadPlugin(pluginId, undefined, options),
      );
      const snapAfter = this.engine.getSnapshot(pluginId);
      this.setPersistedEnabled(pluginId, snapAfter, true);
      return this.buildManagedInfo(snapAfter, true);
    });
  }

  getConfig(
    pluginId: string,
    scopeType: PluginConfigScopeType,
    scopeId: string,
    effectiveScope?: PluginConfigScope,
  ): PluginConfigResponse {
    if (!this.findSnapshot(pluginId)) throw new PluginNotFoundError(pluginId);
    const configJsonSchema = this.metaById.get(pluginId)?.manifest.configJsonSchema;
    const normalizedScopeId = scopeType === "global" ? "" : scopeId;
    return {
      pluginId,
      scopeType,
      scopeId: normalizedScopeId,
      config: this.storage.getScopeConfig(pluginId, scopeType, normalizedScopeId),
      effectiveConfig: this.storage.getMergedConfig(pluginId, effectiveScope),
      configJsonSchema,
    };
  }

  setConfig(
    pluginId: string,
    scopeType: PluginConfigScopeType,
    scopeId: string,
    rawConfig: unknown,
    effectiveScope?: PluginConfigScope,
  ): PluginConfigResponse {
    if (!this.findSnapshot(pluginId)) throw new PluginNotFoundError(pluginId);
    const configJsonSchema = this.metaById.get(pluginId)?.manifest.configJsonSchema;
    const normalizedScopeId = scopeType === "global" ? "" : scopeId;
    const validation = validatePluginConfig(rawConfig, configJsonSchema, {
      enforceRequired: scopeType === "global",
    });
    if (!validation.ok) throw new PluginConfigValidationError(validation.issues);

    if (scopeType !== "global" && configJsonSchema) {
      const parentScope: PluginConfigScope | undefined =
        scopeType === "org"
          ? undefined
          : scopeType === "project"
            ? { orgId: effectiveScope?.orgId }
            : { orgId: effectiveScope?.orgId, projectId: effectiveScope?.projectId };
      const parentMerged = this.storage.getMergedConfig(pluginId, parentScope);
      const mergedCheck = validatePluginConfig(
        { ...parentMerged, ...validation.value },
        configJsonSchema,
        { enforceRequired: true },
      );
      if (!mergedCheck.ok) throw new PluginConfigValidationError(mergedCheck.issues);
    }

    this.storage.setConfig(pluginId, scopeType, normalizedScopeId, validation.value);
    return {
      pluginId,
      scopeType,
      scopeId: normalizedScopeId,
      config: validation.value,
      effectiveConfig: this.storage.getMergedConfig(pluginId, effectiveScope),
      configJsonSchema,
    };
  }

  /**
   * Reads an active external plugin's ESM web entry from its strictly confined directory.
   * Returns null if the plugin is unknown, disabled/inactive, or has no safe web entry.
   */
  readWebEntry(pluginId: string): { code: string; etag: string } | null {
    const meta = this.metaById.get(pluginId);
    if (!meta?.pluginDir || !meta.webEntryPath) return null;
    if (!this.engine.isAcceptingWork(pluginId)) return null;
    if (!this.getPersistedEnabled(pluginId)) return null;

    const verifiedPath = resolveSafeWebEntryPath(
      meta.pluginDir,
      relative(meta.pluginDir, meta.webEntryPath),
    );
    if (!verifiedPath) return null;

    const buf = readFileSync(verifiedPath);
    if (buf.byteLength > MAX_WEB_ENTRY_BYTES) return null;
    return {
      code: buf.toString("utf8"),
      etag: `"${createHash("sha256").update(buf).digest("hex").slice(0, 16)}"`,
    };
  }

  private async runActivationOp(pluginId: string, op: () => Promise<void>): Promise<void> {
    try {
      await op();
    } catch (err) {
      if (err instanceof PluginLifecycleError) throw err;
      const snapFailed = this.engine.getSnapshot(pluginId);
      const current = this.buildManagedInfo(snapFailed, this.getPersistedEnabled(pluginId));
      throw new PluginActivationFailedError({
        ...current,
        error: current.error ?? (err instanceof Error ? err.message : String(err)),
      });
    }
    const snapAfter = this.engine.getSnapshot(pluginId);
    if (snapAfter.state !== "active") {
      throw new PluginActivationFailedError(
        this.buildManagedInfo(snapAfter, this.getPersistedEnabled(pluginId)),
      );
    }
  }

  private findSnapshot(pluginId: string): PluginSnapshot | null {
    try {
      return this.engine.getSnapshot(pluginId);
    } catch {
      return null;
    }
  }

  private getPersistedEnabled(pluginId: string): boolean {
    const row = this.kdb.db
      .select({ enabled: plugins.enabled })
      .from(plugins)
      .where(eq(plugins.id, pluginId))
      .get();
    return row?.enabled ?? true;
  }

  private setPersistedEnabled(pluginId: string, snap: PluginSnapshot, enabled: boolean): void {
    const now = Date.now();
    const meta = this.metaById.get(pluginId);
    const manifest = meta?.manifest ?? snapshotToFallbackManifest(snap);
    const source = meta?.source ?? "builtin";
    const manifestJson = JSON.stringify(sanitizeManifestForStorage(manifest));
    this.kdb.db
      .insert(plugins)
      .values({
        id: pluginId,
        version: snap.version,
        source,
        mode: manifest.mode,
        enabled,
        manifestJson,
        installedAt: now,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: plugins.id,
        set: {
          version: snap.version,
          source,
          mode: manifest.mode,
          enabled,
          manifestJson,
          updatedAt: now,
        },
      })
      .run();
  }

  private buildManagedInfo(snap: PluginSnapshot, enabled: boolean): ManagedPluginInfo {
    const id = snap.id;
    const meta = this.metaById.get(id);
    const manifest = meta?.manifest ?? snapshotToFallbackManifest(snap);
    const hasWebEntry = Boolean(meta?.webEntryPath);
    return {
      id,
      name: snap.name,
      version: snap.version,
      description: manifest.description,
      source: meta?.source ?? "builtin",
      mode: manifest.mode,
      state: snap.state,
      enabled,
      permissions: snap.permissions,
      provides: snap.provides,
      inject: { required: snap.requiredServices, optional: snap.optionalServices },
      contributes: manifest.contributes,
      configJsonSchema: manifest.configJsonSchema,
      hasWebEntry,
      webEntryUrl: hasWebEntry ? `/api/plugins/${encodeURIComponent(id)}/web/entry.js` : undefined,
      error: snap.error,
    };
  }

  private withPluginLock<T>(pluginId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.locks.get(pluginId) ?? Promise.resolve();
    const run = prev.catch(() => undefined).then(fn);
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    this.locks.set(pluginId, tail);
    void tail.finally(() => {
      if (this.locks.get(pluginId) === tail) {
        this.locks.delete(pluginId);
      }
    });
    return run;
  }
}
