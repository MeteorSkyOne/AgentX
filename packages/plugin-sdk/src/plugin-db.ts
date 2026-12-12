import type { Database, SQLQueryBindings } from "bun:sqlite";

export type PluginSqlParam = SQLQueryBindings;

export interface PluginSqlMigration {
  version: number;
  name: string;
  upSql: string;
}

export interface PluginSqlHandle {
  readonly pluginId: string;
  readonly tablePrefix: string;
  readonly isClosed: boolean;
  migrate(migrations: readonly PluginSqlMigration[]): void;
  run(
    sql: string,
    ...params: PluginSqlParam[]
  ): { changes: number; lastInsertRowid: number | bigint };
  get<T = Record<string, unknown>>(sql: string, ...params: PluginSqlParam[]): T | null;
  all<T = Record<string, unknown>>(sql: string, ...params: PluginSqlParam[]): T[];
  transaction<T>(fn: () => T): T;
}

export interface PluginDatabaseContract {
  readonly isClosed: boolean;
  forPlugin(pluginId: string, options?: { tablePrefix?: string }): PluginSqlHandle;
}

const VALID_PREFIX_RE = /^p_[a-z][a-z0-9_]*_$/;
const VALID_IDENT_RE = /^p_[a-z][a-z0-9_]*$/;

export const PLUGIN_MIGRATIONS_DDL = `
CREATE TABLE IF NOT EXISTS plugin_migrations (
  plugin_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  name TEXT NOT NULL,
  applied_at INTEGER NOT NULL,
  PRIMARY KEY (plugin_id, version)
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

function stripSqlCommentsAndStrings(sql: string): string {
  let out = "";
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i];
    const next = sql[i + 1];
    if (ch === "-" && next === "-") {
      while (i < sql.length && sql[i] !== "\n") i += 1;
      out += " ";
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < sql.length && !(sql[i] === "*" && sql[i + 1] === "/")) i += 1;
      i += 2;
      out += " ";
      continue;
    }
    if (ch === "'") {
      i += 1;
      while (i < sql.length) {
        if (sql[i] === "'" && sql[i + 1] === "'") {
          i += 2;
          continue;
        }
        if (sql[i] === "'") {
          i += 1;
          break;
        }
        i += 1;
      }
      out += "''";
      continue;
    }
    out += ch ?? "";
    i += 1;
  }
  return out;
}

function unquoteSqlIdent(raw: string): string {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("`") && trimmed.endsWith("`")) ||
    (trimmed.startsWith("[") && trimmed.endsWith("]"))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function assertPluginIdent(rawIdent: string, tablePrefix: string, context: string): void {
  if (rawIdent.includes(".")) {
    throw new Error(
      `Plugin migration cannot use schema-qualified identifier "${rawIdent}" in ${context}`,
    );
  }
  const ident = unquoteSqlIdent(rawIdent);
  if (!VALID_IDENT_RE.test(ident) || !ident.startsWith(tablePrefix)) {
    throw new Error(
      `Plugin migration identifier "${ident}" in ${context} must start with "${tablePrefix}"`,
    );
  }
}

export function validatePluginMigrationSql(sql: string, tablePrefix: string): void {
  const stripped = stripSqlCommentsAndStrings(sql);
  const statements = stripped
    .split(";")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);

  if (statements.length === 0) {
    throw new Error("Plugin migration SQL must contain at least one statement");
  }

  for (const stmt of statements) {
    if (/^(?:PRAGMA|ATTACH|DETACH|VACUUM)\b/i.test(stmt)) {
      throw new Error(
        `Disallowed SQL control statement in plugin migration: "${stmt.slice(0, 48)}"`,
      );
    }

    const createTable = stmt.match(
      /^CREATE\s+(?:(?:TEMP|TEMPORARY)\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?([^\s(]+)/i,
    );
    if (createTable?.[1]) {
      assertPluginIdent(createTable[1], tablePrefix, "CREATE TABLE");
      continue;
    }

    const createIndex = stmt.match(
      /^CREATE\s+(?:UNIQUE\s+)?INDEX\s+(?:IF\s+NOT\s+EXISTS\s+)?([^\s]+)\s+ON\s+([^\s(]+)/i,
    );
    if (createIndex?.[1] && createIndex[2]) {
      assertPluginIdent(createIndex[1], tablePrefix, "CREATE INDEX");
      assertPluginIdent(createIndex[2], tablePrefix, "CREATE INDEX ON");
      continue;
    }

    const createViewOrTrigger = stmt.match(
      /^CREATE\s+(?:(?:TEMP|TEMPORARY)\s+)?(VIEW|TRIGGER)\s+(?:IF\s+NOT\s+EXISTS\s+)?([^\s(]+)/i,
    );
    if (createViewOrTrigger?.[1] && createViewOrTrigger[2]) {
      assertPluginIdent(createViewOrTrigger[2], tablePrefix, `CREATE ${createViewOrTrigger[1]}`);
      continue;
    }

    const alterTable = stmt.match(/^ALTER\s+TABLE\s+([^\s]+)/i);
    if (alterTable?.[1]) {
      assertPluginIdent(alterTable[1], tablePrefix, "ALTER TABLE");
      continue;
    }

    const dropObj = stmt.match(/^DROP\s+(TABLE|INDEX|VIEW|TRIGGER)\s+(?:IF\s+EXISTS\s+)?([^\s]+)/i);
    if (dropObj?.[1] && dropObj[2]) {
      assertPluginIdent(dropObj[2], tablePrefix, `DROP ${dropObj[1]}`);
      continue;
    }

    if (/^(?:CREATE|ALTER|DROP)\b/i.test(stmt)) {
      throw new Error(`Unsupported DDL statement in plugin migration: "${stmt.slice(0, 64)}"`);
    }
  }
}

export class SqlitePluginDatabase implements PluginDatabaseContract {
  private readonly sqlite: Database;
  private closed = false;
  private savepointSeq = 0;

  constructor(sqlite: Database) {
    this.sqlite = sqlite;
    this.sqlite.exec(PLUGIN_MIGRATIONS_DDL);
  }

  get isClosed(): boolean {
    return this.closed;
  }

  markClosed(): void {
    this.closed = true;
  }

  private assertOpen(): void {
    if (this.closed) {
      throw new Error("Plugin database is closed: host shutdown has completed");
    }
  }

  private runInSavepoint<T>(fn: () => T): T {
    this.assertOpen();
    const sp = `ax_sp_${++this.savepointSeq}`;
    this.sqlite.exec(`SAVEPOINT ${sp}`);
    try {
      const value = fn();
      this.sqlite.exec(`RELEASE SAVEPOINT ${sp}`);
      return value;
    } catch (err) {
      try {
        this.sqlite.exec(`ROLLBACK TO SAVEPOINT ${sp}`);
        this.sqlite.exec(`RELEASE SAVEPOINT ${sp}`);
      } catch {
        // Ignore rollback errors if connection is already closing.
      }
      throw err;
    }
  }

  forPlugin(pluginId: string, options: { tablePrefix?: string } = {}): PluginSqlHandle {
    const tablePrefix = options.tablePrefix ?? normalizePluginTablePrefix(pluginId);
    if (!VALID_PREFIX_RE.test(tablePrefix)) {
      throw new Error(
        `Invalid plugin SQL tablePrefix "${tablePrefix}" (expected pattern /^p_[a-z][a-z0-9_]*_$/)`,
      );
    }

    const db = this;
    return {
      pluginId,
      tablePrefix,
      get isClosed() {
        return db.isClosed;
      },
      migrate(migrations: readonly PluginSqlMigration[]): void {
        db.assertOpen();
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
          db.runInSavepoint(() => {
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
        db.assertOpen();
        return db.sqlite.query(sql).run(...params);
      },
      get<T = Record<string, unknown>>(sql: string, ...params: PluginSqlParam[]): T | null {
        db.assertOpen();
        const row = db.sqlite.query(sql).get(...params);
        return (row ?? null) as T | null;
      },
      all<T = Record<string, unknown>>(sql: string, ...params: PluginSqlParam[]): T[] {
        db.assertOpen();
        return db.sqlite.query(sql).all(...params) as T[];
      },
      transaction<T>(fn: () => T): T {
        return db.runInSavepoint(fn);
      },
    };
  }
}
