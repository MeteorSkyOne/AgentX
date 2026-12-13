import type { PluginConfigScope, PluginConfigScopeType } from "@agentx/protocol";
import { and, eq, like } from "drizzle-orm";
import type { KernelDatabase } from "../db/database.ts";
import { pluginConfigs, pluginKv } from "../db/schema.ts";

export class PluginStorageService {
  private readonly kdb: KernelDatabase;
  private closed = false;

  constructor(kdb: KernelDatabase) {
    this.kdb = kdb;
  }

  markClosed(): void {
    this.closed = true;
  }

  isClosed(): boolean {
    return this.closed;
  }

  private assertOpen(): void {
    if (this.closed) {
      throw new Error("Plugin storage is closed: kernel shutdown has completed");
    }
  }

  setKv(
    pluginId: string,
    scopeKey: string,
    key: string,
    value: unknown,
    options: { ttlMs?: number } = {},
  ): void {
    this.assertOpen();
    const now = Date.now();
    const expiresAt = options.ttlMs !== undefined ? now + options.ttlMs : null;
    const valueJson = JSON.stringify(value);

    this.kdb.db
      .insert(pluginKv)
      .values({ pluginId, scopeKey, key, valueJson, expiresAt, updatedAt: now })
      .onConflictDoUpdate({
        target: [pluginKv.pluginId, pluginKv.scopeKey, pluginKv.key],
        set: { valueJson, expiresAt, updatedAt: now },
      })
      .run();
  }

  getKv<T = unknown>(pluginId: string, scopeKey: string, key: string): T | undefined {
    this.assertOpen();
    const row = this.kdb.db
      .select()
      .from(pluginKv)
      .where(
        and(
          eq(pluginKv.pluginId, pluginId),
          eq(pluginKv.scopeKey, scopeKey),
          eq(pluginKv.key, key),
        ),
      )
      .get();

    if (!row) return undefined;
    if (row.expiresAt !== null && row.expiresAt <= Date.now()) {
      this.deleteKv(pluginId, scopeKey, key);
      return undefined;
    }
    return JSON.parse(row.valueJson) as T;
  }

  /**
   * Atomically increments a numeric KV entry inside an IMMEDIATE SQLite transaction,
   * guaranteeing lost-update freedom across concurrent threads and processes.
   */
  incrementKv(
    pluginId: string,
    scopeKey: string,
    key: string,
    delta = 1,
    options: { ttlMs?: number } = {},
  ): number {
    this.assertOpen();
    const tx = this.kdb.sqlite.transaction(() => {
      const now = Date.now();
      const row = this.kdb.db
        .select()
        .from(pluginKv)
        .where(
          and(
            eq(pluginKv.pluginId, pluginId),
            eq(pluginKv.scopeKey, scopeKey),
            eq(pluginKv.key, key),
          ),
        )
        .get();
      let current = 0;
      if (row && (row.expiresAt === null || row.expiresAt > now)) {
        const parsed: unknown = JSON.parse(row.valueJson);
        if (typeof parsed === "number" && Number.isFinite(parsed)) {
          current = parsed;
        }
      }
      const next = current + delta;
      const expiresAt = options.ttlMs !== undefined ? now + options.ttlMs : null;
      const valueJson = JSON.stringify(next);
      this.kdb.db
        .insert(pluginKv)
        .values({ pluginId, scopeKey, key, valueJson, expiresAt, updatedAt: now })
        .onConflictDoUpdate({
          target: [pluginKv.pluginId, pluginKv.scopeKey, pluginKv.key],
          set: { valueJson, expiresAt, updatedAt: now },
        })
        .run();
      return next;
    });
    return tx.immediate();
  }

  deleteKv(pluginId: string, scopeKey: string, key: string): void {
    this.assertOpen();
    this.kdb.db
      .delete(pluginKv)
      .where(
        and(
          eq(pluginKv.pluginId, pluginId),
          eq(pluginKv.scopeKey, scopeKey),
          eq(pluginKv.key, key),
        ),
      )
      .run();
  }

  listKv<T = unknown>(
    pluginId: string,
    scopeKey: string,
    prefix = "",
  ): Array<{ key: string; value: T }> {
    this.assertOpen();
    const now = Date.now();
    const rows = this.kdb.db
      .select()
      .from(pluginKv)
      .where(
        and(
          eq(pluginKv.pluginId, pluginId),
          eq(pluginKv.scopeKey, scopeKey),
          prefix ? like(pluginKv.key, `${prefix}%`) : eq(pluginKv.scopeKey, scopeKey),
        ),
      )
      .all();

    const results: Array<{ key: string; value: T }> = [];
    for (const row of rows) {
      if (row.expiresAt !== null && row.expiresAt <= now) {
        this.deleteKv(pluginId, scopeKey, row.key);
        continue;
      }
      results.push({ key: row.key, value: JSON.parse(row.valueJson) as T });
    }
    return results;
  }

  setConfig(
    pluginId: string,
    scopeType: PluginConfigScopeType,
    scopeId: string,
    config: Record<string, unknown>,
  ): void {
    this.assertOpen();
    const now = Date.now();
    const configJson = JSON.stringify(config);
    this.kdb.db
      .insert(pluginConfigs)
      .values({ pluginId, scopeType, scopeId, configJson, secretsJson: "{}", updatedAt: now })
      .onConflictDoUpdate({
        target: [pluginConfigs.pluginId, pluginConfigs.scopeType, pluginConfigs.scopeId],
        set: { configJson, updatedAt: now },
      })
      .run();
  }

  getScopeConfig(
    pluginId: string,
    scopeType: PluginConfigScopeType,
    scopeId: string,
  ): Record<string, unknown> {
    this.assertOpen();
    const row = this.kdb.db
      .select({ configJson: pluginConfigs.configJson })
      .from(pluginConfigs)
      .where(
        and(
          eq(pluginConfigs.pluginId, pluginId),
          eq(pluginConfigs.scopeType, scopeType),
          eq(pluginConfigs.scopeId, scopeId),
        ),
      )
      .get();
    if (!row) return {};
    try {
      const parsed: unknown = JSON.parse(row.configJson);
      return isPlainObject(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }

  getMergedConfig(pluginId: string, scope?: PluginConfigScope): Record<string, unknown> {
    this.assertOpen();
    const layers: Array<[PluginConfigScopeType, string]> = [["global", ""]];
    if (scope?.orgId) layers.push(["org", scope.orgId]);
    if (scope?.projectId) layers.push(["project", scope.projectId]);
    if (scope?.channelId) layers.push(["channel", scope.channelId]);

    let merged: Record<string, unknown> = {};
    for (const [scopeType, scopeId] of layers) {
      const row = this.kdb.db
        .select()
        .from(pluginConfigs)
        .where(
          and(
            eq(pluginConfigs.pluginId, pluginId),
            eq(pluginConfigs.scopeType, scopeType),
            eq(pluginConfigs.scopeId, scopeId),
          ),
        )
        .get();
      if (row) {
        merged = { ...merged, ...(JSON.parse(row.configJson) as Record<string, unknown>) };
      }
    }
    return merged;
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
