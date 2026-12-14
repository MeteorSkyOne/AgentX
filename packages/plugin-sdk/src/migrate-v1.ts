import type { PluginDatabaseContract } from "./plugin-db.ts";

/**
 * Context passed to a plugin's v1 -> v2 SQLite migrator.
 * Runs synchronously inside the single atomic target migration transaction.
 */
export interface V1PluginMigratorContext {
  /** Returns true if the given table exists in the read-only v1 SQLite source database. */
  tableExists(name: string): boolean;
  /** Reads all rows from a table in the read-only v1 SQLite source database (empty array if absent). */
  readTable(name: string): Record<string, unknown>[];
  /** Scoped SQLite database handle for plugin tables (`p_<plugin>_*`) on the target v2 DB. */
  readonly pluginDb: PluginDatabaseContract;
  /** Parses a v1 RFC3339/ISO-8601 string or numeric timestamp into UTC milliseconds. */
  parseTimestamp(raw: unknown, label: string): number;
  /** Parses an optional v1 timestamp (null/undefined/empty -> null). */
  parseOptionalTimestamp(raw: unknown, label: string): number | null;
  /** Records a non-fatal migration warning in the migration report. */
  warn(message: string): void;
}

/**
 * Plugin-owned v1 -> v2 migrator contract (North Star #1: kernel never hardcodes plugin tables).
 */
export interface V1PluginMigrator {
  /** Plugin ID matching the plugin manifest (e.g. "roadmap", "scheduled-tasks"). */
  readonly pluginId: string;
  /** v1 table names consumed by this migrator (suppresses deferred-table warnings). */
  readonly sourceTables: readonly string[];
  /** Runs plugin DDL migrations and imports rows into target plugin tables. Returns per-entity row counts. */
  migrate(ctx: V1PluginMigratorContext): Record<string, number>;
}
