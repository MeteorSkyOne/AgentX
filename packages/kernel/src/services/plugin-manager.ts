import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { relative } from "node:path";
import {
  type DefinitionResolvedReason,
  getLazyPluginMetadata,
  type LazyPluginMetadata,
  type PluginDefinition,
  type PluginEngine,
  PluginLifecycleError,
  type PluginSnapshot,
  type StopPluginOptions,
} from "@agentx/core";
import type { PluginConfigScope, PluginConfigScopeType, PluginManifest } from "@agentx/protocol";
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
  persistManagedPluginRow,
  readPersistedConfigSchema,
  readPersistedProvidesMap,
  resolveSafeWebEntryPath,
  type StoredPluginMeta,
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
  private readonly metaById = new Map<string, StoredPluginMeta>();
  private readonly instanceId = randomUUID().slice(0, 12);
  private readonly mgmtSeqById = new Map<string, number>();
  private readonly latestDisableSeqById = new Map<string, number>();
  private readonly committedSeqById = new Map<string, number>();
  private readonly activationEpochById = new Map<string, number>();

  constructor(deps: PluginManagerDeps) {
    this.kdb = deps.db;
    this.engine = deps.engine;
    this.storage = deps.storage;
    this.engine.events.subscribe("plugin.state_changed", "__plugin_manager__", (payload) => {
      const p = payload as { pluginId?: unknown; state?: unknown } | null;
      if (p && typeof p.pluginId === "string" && p.state === "active") {
        this.activationEpochById.set(
          p.pluginId,
          (this.activationEpochById.get(p.pluginId) ?? 0) + 1,
        );
      }
    });
  }

  registerPlugin<TConfig = Record<string, unknown>>(
    plugin: PluginDefinition<TConfig>,
    meta: PluginRegistrationMeta = {},
  ): void {
    const id = plugin.manifest.id;
    const attached = getLazyPluginMetadata(plugin as PluginDefinition<unknown>);
    const pluginDir = meta.pluginDir ?? attached?.pluginDir;
    const rawWebEntry = meta.webEntryPath ?? attached?.webEntryPath;
    const resolvedWebEntry =
      rawWebEntry && pluginDir
        ? resolveSafeWebEntryPath(pluginDir, relative(pluginDir, rawWebEntry))
        : resolveSafeWebEntryPath(pluginDir, plugin.manifest.entry?.web);
    const stored: StoredPluginMeta = {
      manifest: plugin.manifest,
      source: meta.source ?? "builtin",
      origin: meta.origin,
      pluginDir,
      webEntryPath: resolvedWebEntry,
      isPlaceholderManifest: Boolean(meta.isPlaceholderManifest ?? attached?.isPlaceholderManifest),
    };
    const lazyResolver = meta.resolveDefinition ?? attached?.resolveDefinition;
    this.engine.register(plugin, {
      resolveDefinition: lazyResolver,
      onDefinitionResolved: (
        resolvedManifest: PluginManifest,
        reason: DefinitionResolvedReason,
        replacementMeta?: LazyPluginMetadata,
      ) => {
        const dirChanged =
          replacementMeta?.pluginDir !== undefined &&
          replacementMeta.pluginDir !== stored.pluginDir;
        if (replacementMeta?.pluginDir !== undefined) {
          stored.pluginDir = replacementMeta.pluginDir;
        }
        stored.manifest = resolvedManifest;
        stored.isPlaceholderManifest = Boolean(replacementMeta?.isPlaceholderManifest);
        const nextWeb = replacementMeta?.webEntryPath;
        if (reason === "replace") {
          stored.webEntryPath =
            nextWeb && stored.pluginDir
              ? resolveSafeWebEntryPath(stored.pluginDir, relative(stored.pluginDir, nextWeb))
              : resolveSafeWebEntryPath(stored.pluginDir, resolvedManifest.entry?.web);
        } else if (nextWeb && stored.pluginDir) {
          stored.webEntryPath = resolveSafeWebEntryPath(
            stored.pluginDir,
            relative(stored.pluginDir, nextWeb),
          );
        } else if (resolvedManifest.entry?.web) {
          stored.webEntryPath = resolveSafeWebEntryPath(
            stored.pluginDir,
            resolvedManifest.entry.web,
          );
        } else if (dirChanged) {
          stored.webEntryPath = undefined;
        }
        const snap = this.findSnapshot(id);
        if (snap) this.persistPluginRow(snap, undefined, Date.now());
      },
    });
    this.metaById.set(id, stored);
  }

  /**
   * Synchronizes every registered plugin into SQLite `plugins` table while preserving
   * any existing `enabled` flag persisted across restarts and never overwriting existing
   * installation metadata when registration metadata was omitted.
   */
  syncWithDatabase(): void {
    const now = Date.now();
    for (const snap of this.engine.listPlugins()) {
      this.persistPluginRow(snap, undefined, now);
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

  getPersistedProvidesMap(): Map<string, string[]> {
    return readPersistedProvidesMap(this.kdb);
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

  async enablePlugin(pluginId: string): Promise<ManagedPluginInfo> {
    if (!this.findSnapshot(pluginId)) throw new PluginNotFoundError(pluginId);
    const seq = this.nextMgmtSeq(pluginId);
    return this.runActivationOp(pluginId, seq, () => this.engine.startPlugin(pluginId));
  }

  async disablePlugin(
    pluginId: string,
    options: StopPluginOptions = {},
  ): Promise<ManagedPluginInfo> {
    if (!this.findSnapshot(pluginId)) throw new PluginNotFoundError(pluginId);
    const seq = this.nextMgmtSeq(pluginId);
    const prevDisableSeq = this.latestDisableSeqById.get(pluginId);
    this.latestDisableSeqById.set(pluginId, seq);
    try {
      await this.engine.stopPlugin(pluginId, options);
    } catch (err) {
      if (this.latestDisableSeqById.get(pluginId) === seq) {
        if (prevDisableSeq === undefined) this.latestDisableSeqById.delete(pluginId);
        else this.latestDisableSeqById.set(pluginId, prevDisableSeq);
      }
      throw err;
    }
    const snapAfter = this.engine.getSnapshot(pluginId);
    if (seq > (this.committedSeqById.get(pluginId) ?? 0)) {
      this.committedSeqById.set(pluginId, seq);
      this.setPersistedEnabled(pluginId, snapAfter, false);
      this.emitManagementUpdated(pluginId, snapAfter.state, false);
      return this.buildManagedInfo(snapAfter, false);
    }
    return this.buildManagedInfo(snapAfter, this.getPersistedEnabled(pluginId));
  }

  async reloadPlugin(
    pluginId: string,
    options: StopPluginOptions = {},
  ): Promise<ManagedPluginInfo> {
    if (!this.findSnapshot(pluginId)) throw new PluginNotFoundError(pluginId);
    const seq = this.nextMgmtSeq(pluginId);
    return this.runActivationOp(pluginId, seq, () =>
      this.engine.reloadPlugin(pluginId, undefined, options),
    );
  }

  getConfig(
    pluginId: string,
    scopeType: PluginConfigScopeType,
    scopeId: string,
    effectiveScope?: PluginConfigScope,
  ): PluginConfigResponse {
    if (!this.findSnapshot(pluginId)) throw new PluginNotFoundError(pluginId);
    const configJsonSchema = this.resolveConfigJsonSchema(pluginId);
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
    const configJsonSchema = this.resolveConfigJsonSchema(pluginId);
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

  private emitManagementUpdated(pluginId: string, state: string, enabled: boolean): void {
    void this.engine.events.emit("plugin.management_updated", {
      pluginId,
      state,
      enabled,
    });
  }

  private async runActivationOp(
    pluginId: string,
    seq: number,
    op: () => Promise<void>,
  ): Promise<ManagedPluginInfo> {
    try {
      await op();
    } catch (err) {
      if (err instanceof PluginLifecycleError) throw err;
      if (this.hasNewerDisable(pluginId, seq)) {
        return this.buildManagedInfo(
          this.engine.getSnapshot(pluginId),
          this.getPersistedEnabled(pluginId),
        );
      }
      const snapFailed = this.engine.getSnapshot(pluginId);
      const current = this.buildManagedInfo(snapFailed, this.getPersistedEnabled(pluginId));
      throw new PluginActivationFailedError({
        ...current,
        error: current.error ?? (err instanceof Error ? err.message : String(err)),
      });
    }
    const snapAfter = this.engine.getSnapshot(pluginId);
    if (snapAfter.state !== "active") {
      if (this.hasNewerDisable(pluginId, seq)) {
        return this.buildManagedInfo(snapAfter, this.getPersistedEnabled(pluginId));
      }
      throw new PluginActivationFailedError(
        this.buildManagedInfo(snapAfter, this.getPersistedEnabled(pluginId)),
      );
    }
    if (seq > (this.committedSeqById.get(pluginId) ?? 0)) {
      this.committedSeqById.set(pluginId, seq);
      this.setPersistedEnabled(pluginId, snapAfter, true);
      this.emitManagementUpdated(pluginId, snapAfter.state, true);
      return this.buildManagedInfo(snapAfter, true);
    }
    return this.buildManagedInfo(snapAfter, this.getPersistedEnabled(pluginId));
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

  private setPersistedEnabled(_pluginId: string, snap: PluginSnapshot, enabled: boolean): void {
    this.persistPluginRow(snap, enabled, Date.now());
  }

  private resolveConfigJsonSchema(pluginId: string): Record<string, unknown> | undefined {
    const meta = this.metaById.get(pluginId);
    if (meta?.manifest.configJsonSchema) return meta.manifest.configJsonSchema;
    if (meta?.isPlaceholderManifest) return readPersistedConfigSchema(this.kdb, pluginId);
    return undefined;
  }

  private persistPluginRow(snap: PluginSnapshot, enabled: boolean | undefined, now: number): void {
    persistManagedPluginRow(this.kdb, this.metaById.get(snap.id), snap, enabled, now);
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
      instanceId: this.instanceId,
      activationEpoch: this.activationEpochById.get(id) ?? 0,
      error: snap.error,
    };
  }

  private nextMgmtSeq(pluginId: string): number {
    const next = (this.mgmtSeqById.get(pluginId) ?? 0) + 1;
    this.mgmtSeqById.set(pluginId, next);
    return next;
  }

  private hasNewerDisable(pluginId: string, seq: number): boolean {
    return (this.latestDisableSeqById.get(pluginId) ?? 0) > seq;
  }
}
