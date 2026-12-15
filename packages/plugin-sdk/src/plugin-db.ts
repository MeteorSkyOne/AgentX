import type { Database, SQLQueryBindings } from "bun:sqlite";
import { types } from "node:util";
import {
  assertSafeQuerySql,
  stripSqlCommentsAndStrings,
  validatePluginMigrationSql,
} from "./plugin-db-validator.ts";

export { validatePluginMigrationSql } from "./plugin-db-validator.ts";

export type PluginSqlParam = SQLQueryBindings;
export type SyncTransactionResult<T> = T extends PromiseLike<unknown> ? never : T;

export interface PluginSqlMigration {
  version: number;
  name: string;
  upSql: string;
}

export interface PluginSqlTxHandle {
  readonly pluginId: string;
  readonly tablePrefix: string;
  readonly isActive: boolean;
  run(
    sql: string,
    ...params: PluginSqlParam[]
  ): { changes: number; lastInsertRowid: number | bigint };
  get<T = Record<string, unknown>>(sql: string, ...params: PluginSqlParam[]): T | null;
  all<T = Record<string, unknown>>(sql: string, ...params: PluginSqlParam[]): T[];
  transaction<T>(fn: (tx: PluginSqlTxHandle) => SyncTransactionResult<T>): T;
}

export interface PluginSqlHandle {
  readonly pluginId: string;
  readonly tablePrefix: string;
  readonly isClosed: boolean;
  readonly isReadonly?: boolean;
  migrate(migrations: readonly PluginSqlMigration[]): void;
  run(
    sql: string,
    ...params: PluginSqlParam[]
  ): { changes: number; lastInsertRowid: number | bigint };
  get<T = Record<string, unknown>>(sql: string, ...params: PluginSqlParam[]): T | null;
  all<T = Record<string, unknown>>(sql: string, ...params: PluginSqlParam[]): T[];
  transaction<T>(fn: (tx: PluginSqlTxHandle) => SyncTransactionResult<T>): T;
}

export interface PluginDatabaseContract {
  readonly isClosed: boolean;
  readonly isReadonly?: boolean;
  forPlugin(pluginId: string, options?: { tablePrefix?: string }): PluginSqlHandle;
}

export interface SqlitePluginDatabaseOptions {
  readonly?: boolean;
}

const VALID_PREFIX_RE = /^p_[a-z][a-z0-9_]*_$/;
const READONLY_QUERY_RE = /^(?:SELECT|WITH|EXPLAIN|VALUES)\b/i;

export const PLUGIN_MIGRATIONS_DDL = `
CREATE TABLE IF NOT EXISTS plugin_migrations (
  plugin_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  name TEXT NOT NULL,
  applied_at INTEGER NOT NULL,
  PRIMARY KEY (plugin_id, version)
);

CREATE TABLE IF NOT EXISTS plugin_sql_namespaces (
  plugin_id TEXT PRIMARY KEY,
  table_prefix TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL
);
`;

export function normalizePluginTablePrefix(pluginId: string): string {
  const cleaned = pluginId
    .toLowerCase()
    .replace(/^@/, "")
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
  if (!cleaned || !/^[a-z]/.test(cleaned)) {
    throw new Error(`Invalid plugin ID for SQL table prefix: "${pluginId}"`);
  }
  return `p_${cleaned}_`;
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return (
    value !== null &&
    (typeof value === "object" || typeof value === "function") &&
    typeof (value as { then?: unknown }).then === "function"
  );
}

export class SqlitePluginDatabase implements PluginDatabaseContract {
  private readonly sqlite: Database;
  private readonly readonlyMode: boolean;
  private closed = false;
  private savepointSeq = 0;
  private savepointDepth = 0;

  constructor(sqlite: Database, options: SqlitePluginDatabaseOptions = {}) {
    this.sqlite = sqlite;
    this.readonlyMode = Boolean(options.readonly);
    if (!this.readonlyMode) {
      this.sqlite.exec(PLUGIN_MIGRATIONS_DDL);
    }
  }

  get isClosed(): boolean {
    return this.closed;
  }

  get isReadonly(): boolean {
    return this.readonlyMode;
  }

  markClosed(): void {
    this.closed = true;
  }

  private assertOpen(): void {
    if (this.closed) {
      throw new Error("Plugin database is closed: host shutdown has completed");
    }
  }

  private assertWritable(operation: string): void {
    if (this.readonlyMode) {
      throw new Error(`Plugin database is read-only: ${operation} is not allowed in readonly mode`);
    }
  }

  private assertReadQuery(sql: string, operation: string): void {
    assertSafeQuerySql(sql);
    if (this.readonlyMode) {
      const stripped = stripSqlCommentsAndStrings(sql).trim();
      if (!READONLY_QUERY_RE.test(stripped)) {
        throw new Error(
          `Plugin database is read-only: ${operation} only allows read queries in readonly mode`,
        );
      }
    }
  }

  private assertOperational(): void {
    this.assertOpen();
    if (this.savepointDepth > 0 && !this.sqlite.inTransaction) {
      throw new Error("SQLite rolled back the enclosing plugin transaction");
    }
  }

  private runInSavepoint<T>(
    pluginId: string,
    tablePrefix: string,
    fn: (tx: PluginSqlTxHandle) => SyncTransactionResult<T>,
  ): T {
    this.assertOperational();
    if (types.isAsyncFunction(fn)) {
      throw new TypeError(
        "Plugin database transaction() only supports synchronous callbacks; async functions are not allowed",
      );
    }

    const sp = `ax_sp_${++this.savepointSeq}`;
    this.sqlite.exec(`SAVEPOINT ${sp}`);
    this.savepointDepth += 1;
    let txActive = true;
    let rolledBack = false;

    const assertTxActive = () => {
      this.assertOperational();
      if (!txActive) {
        throw new Error("Plugin database transaction handle is no longer active");
      }
    };

    const txHandle: PluginSqlTxHandle = {
      pluginId,
      tablePrefix,
      get isActive() {
        return txActive && !db.isClosed && db.sqlite.inTransaction;
      },
      run: (sql, ...params) => {
        assertTxActive();
        this.assertWritable("run()");
        assertSafeQuerySql(sql);
        return this.sqlite.query(sql).run(...params);
      },
      get: <R = Record<string, unknown>>(sql: string, ...params: PluginSqlParam[]) => {
        assertTxActive();
        this.assertReadQuery(sql, "get()");
        const row = this.sqlite.query(sql).get(...params);
        return (row ?? null) as R | null;
      },
      all: <R = Record<string, unknown>>(sql: string, ...params: PluginSqlParam[]) => {
        assertTxActive();
        this.assertReadQuery(sql, "all()");
        return this.sqlite.query(sql).all(...params) as R[];
      },
      transaction: <R>(nestedFn: (nestedTx: PluginSqlTxHandle) => SyncTransactionResult<R>) => {
        assertTxActive();
        return this.runInSavepoint(pluginId, tablePrefix, nestedFn);
      },
    };
    const db = this;

    const rollback = () => {
      txActive = false;
      if (rolledBack) return;
      rolledBack = true;
      if (!this.sqlite.inTransaction) {
        return;
      }
      try {
        this.sqlite.exec(`ROLLBACK TO SAVEPOINT ${sp}`);
        this.sqlite.exec(`RELEASE SAVEPOINT ${sp}`);
      } catch {
        // Ignore rollback errors if connection is already closing or aborted.
      }
    };

    try {
      const value = fn(txHandle);
      if (isThenable(value)) {
        // Absorb rejection from the illicit thenable to prevent unhandledRejection noise.
        void Promise.resolve(value).catch(() => {});
        rollback();
        throw new TypeError(
          "Plugin database transaction() only supports synchronous callbacks; Promises are not allowed",
        );
      }
      if (!this.sqlite.inTransaction) {
        throw new Error("SQLite rolled back the enclosing plugin transaction");
      }
      txActive = false;
      this.sqlite.exec(`RELEASE SAVEPOINT ${sp}`);
      return value as T;
    } catch (err) {
      rollback();
      throw err;
    } finally {
      txActive = false;
      this.savepointDepth -= 1;
    }
  }

  private verifyNamespaceReadonly(pluginId: string, tablePrefix: string): void {
    const hasNamespaceTable = Boolean(
      this.sqlite
        .query<{ name: string }, []>(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'plugin_sql_namespaces'",
        )
        .get(),
    );
    if (!hasNamespaceTable) {
      return;
    }

    const byPlugin = this.sqlite
      .query<{ table_prefix: string }, [string]>(
        "SELECT table_prefix FROM plugin_sql_namespaces WHERE plugin_id = ?",
      )
      .get(pluginId);
    if (byPlugin && byPlugin.table_prefix !== tablePrefix) {
      throw new Error(
        `Plugin "${pluginId}" is already bound to SQL table prefix "${byPlugin.table_prefix}" and cannot rebind to "${tablePrefix}"`,
      );
    }

    const conflict = this.sqlite
      .query<{ plugin_id: string; table_prefix: string }, [string, string, string]>(
        `SELECT plugin_id, table_prefix
         FROM plugin_sql_namespaces
         WHERE plugin_id != ?
           AND (instr(table_prefix, ?) = 1 OR instr(?, table_prefix) = 1)
         LIMIT 1`,
      )
      .get(pluginId, tablePrefix, tablePrefix);
    if (conflict) {
      if (conflict.table_prefix === tablePrefix) {
        throw new Error(
          `SQL table prefix "${tablePrefix}" is already owned by plugin "${conflict.plugin_id}" and cannot be claimed by "${pluginId}"`,
        );
      }
      throw new Error(
        `SQL table prefix "${tablePrefix}" for plugin "${pluginId}" overlaps with prefix "${conflict.table_prefix}" owned by plugin "${conflict.plugin_id}"`,
      );
    }
  }

  private claimOrVerifyNamespace(pluginId: string, tablePrefix: string): void {
    if (this.readonlyMode) {
      this.verifyNamespaceReadonly(pluginId, tablePrefix);
      return;
    }
    this.runInSavepoint(pluginId, tablePrefix, () => {
      const byPlugin = this.sqlite
        .query<{ table_prefix: string }, [string]>(
          "SELECT table_prefix FROM plugin_sql_namespaces WHERE plugin_id = ?",
        )
        .get(pluginId);
      if (byPlugin && byPlugin.table_prefix !== tablePrefix) {
        throw new Error(
          `Plugin "${pluginId}" is already bound to SQL table prefix "${byPlugin.table_prefix}" and cannot rebind to "${tablePrefix}"`,
        );
      }

      const conflict = this.sqlite
        .query<{ plugin_id: string; table_prefix: string }, [string, string, string]>(
          `SELECT plugin_id, table_prefix
           FROM plugin_sql_namespaces
           WHERE plugin_id != ?
             AND (instr(table_prefix, ?) = 1 OR instr(?, table_prefix) = 1)
           LIMIT 1`,
        )
        .get(pluginId, tablePrefix, tablePrefix);
      if (conflict) {
        if (conflict.table_prefix === tablePrefix) {
          throw new Error(
            `SQL table prefix "${tablePrefix}" is already owned by plugin "${conflict.plugin_id}" and cannot be claimed by "${pluginId}"`,
          );
        }
        throw new Error(
          `SQL table prefix "${tablePrefix}" for plugin "${pluginId}" overlaps with prefix "${conflict.table_prefix}" owned by plugin "${conflict.plugin_id}"`,
        );
      }

      if (byPlugin) {
        return;
      }

      this.sqlite
        .query(
          "INSERT INTO plugin_sql_namespaces (plugin_id, table_prefix, created_at) VALUES (?, ?, ?)",
        )
        .run(pluginId, tablePrefix, Date.now());
    });
  }

  forPlugin(pluginId: string, options: { tablePrefix?: string } = {}): PluginSqlHandle {
    this.assertOperational();
    if (!pluginId.trim()) {
      throw new Error("Plugin ID cannot be empty");
    }
    const tablePrefix = options.tablePrefix ?? normalizePluginTablePrefix(pluginId);
    if (!VALID_PREFIX_RE.test(tablePrefix)) {
      throw new Error(
        `Invalid plugin SQL tablePrefix "${tablePrefix}" (expected pattern /^p_[a-z][a-z0-9_]*_$/)`,
      );
    }

    this.claimOrVerifyNamespace(pluginId, tablePrefix);

    const db = this;
    return {
      pluginId,
      tablePrefix,
      get isClosed() {
        return db.isClosed;
      },
      get isReadonly() {
        return db.isReadonly;
      },
      migrate(migrations: readonly PluginSqlMigration[]): void {
        db.assertOperational();
        db.assertWritable("migrate()");
        const seen = new Set<number>();
        for (const m of migrations) {
          if (!Number.isInteger(m.version) || m.version <= 0) {
            throw new Error(`Invalid migration version ${m.version} for plugin "${pluginId}"`);
          }
          if (!m.name.trim()) {
            throw new Error(`Migration v${m.version} for plugin "${pluginId}" must have a name`);
          }
          if (seen.has(m.version)) {
            throw new Error(`Duplicate migration version ${m.version} for plugin "${pluginId}"`);
          }
          seen.add(m.version);
          validatePluginMigrationSql(m.upSql, tablePrefix);
        }

        const sorted = [...migrations].sort((a, b) => a.version - b.version);
        const appliedRows = db.sqlite
          .query<{ version: number }, [string]>(
            "SELECT version FROM plugin_migrations WHERE plugin_id = ?",
          )
          .all(pluginId);
        const applied = new Set(appliedRows.map((r) => r.version));

        for (const m of sorted) {
          if (applied.has(m.version)) continue;
          db.runInSavepoint(pluginId, tablePrefix, () => {
            db.sqlite.exec(m.upSql);
            db.sqlite
              .query(
                "INSERT INTO plugin_migrations (plugin_id, version, name, applied_at) VALUES (?, ?, ?, ?)",
              )
              .run(pluginId, m.version, m.name.trim(), Date.now());
          });
        }
      },
      run(sql: string, ...params: PluginSqlParam[]) {
        db.assertOperational();
        db.assertWritable("run()");
        assertSafeQuerySql(sql);
        return db.sqlite.query(sql).run(...params);
      },
      get<T = Record<string, unknown>>(sql: string, ...params: PluginSqlParam[]): T | null {
        db.assertOperational();
        db.assertReadQuery(sql, "get()");
        const row = db.sqlite.query(sql).get(...params);
        return (row ?? null) as T | null;
      },
      all<T = Record<string, unknown>>(sql: string, ...params: PluginSqlParam[]): T[] {
        db.assertOperational();
        db.assertReadQuery(sql, "all()");
        return db.sqlite.query(sql).all(...params) as T[];
      },
      transaction<T>(fn: (tx: PluginSqlTxHandle) => SyncTransactionResult<T>): T {
        return db.runInSavepoint(pluginId, tablePrefix, fn);
      },
    };
  }
}
