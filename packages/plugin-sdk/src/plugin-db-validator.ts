const VALID_IDENT_RE = /^p_[a-z][a-z0-9_]*$/;
const TX_CONTROL_RE = /^(?:BEGIN|COMMIT|END|ROLLBACK|SAVEPOINT|RELEASE)\b/i;
const DISALLOWED_CONTROL_RE = /^(?:PRAGMA|ATTACH|DETACH|VACUUM|REINDEX)\b/i;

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

/**
 * Replaces SQL comments and single-quoted string literals with harmless placeholders
 * while preserving quoted identifiers (`"..."`, `` `...` ``, `[...]`) and structure.
 */
export function stripSqlCommentsAndStrings(sql: string): string {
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
    if (ch === '"' || ch === "`") {
      const quote = ch;
      out += quote;
      i += 1;
      while (i < sql.length) {
        const cur = sql[i] ?? "";
        out += cur;
        i += 1;
        if (cur === quote) {
          if (sql[i] === quote) {
            out += quote;
            i += 1;
            continue;
          }
          break;
        }
      }
      continue;
    }
    if (ch === "[") {
      out += ch;
      i += 1;
      while (i < sql.length) {
        const cur = sql[i] ?? "";
        out += cur;
        i += 1;
        if (cur === "]") break;
      }
      continue;
    }
    out += ch ?? "";
    i += 1;
  }
  return out;
}

function readWordAt(text: string, idx: number): { word: string; nextIdx: number } {
  let j = idx;
  while (j < text.length && /[A-Za-z0-9_]/.test(text[j] ?? "")) j += 1;
  return { word: text.slice(idx, j).toUpperCase(), nextIdx: j };
}

/**
 * Splits stripped SQL into top-level SQLite statements while keeping
 * `CREATE [TEMP] TRIGGER ... BEGIN ... END;` bodies intact.
 */
export function splitSqliteStatements(strippedSql: string): string[] {
  const statements: string[] = [];
  let start = 0;
  let i = 0;
  let inTriggerStmt = false;
  let triggerBodyDepth = 0;
  let caseDepth = 0;

  while (i < strippedSql.length) {
    const ch = strippedSql[i];
    if (ch === '"' || ch === "`") {
      const quote = ch;
      i += 1;
      while (i < strippedSql.length) {
        if (strippedSql[i] === quote) {
          i += 1;
          if (strippedSql[i] === quote) {
            i += 1;
            continue;
          }
          break;
        }
        i += 1;
      }
      continue;
    }
    if (ch === "[") {
      i += 1;
      while (i < strippedSql.length && strippedSql[i] !== "]") i += 1;
      i += 1;
      continue;
    }
    if (ch === ";") {
      if (triggerBodyDepth === 0) {
        const stmt = strippedSql.slice(start, i).trim();
        if (stmt.length > 0) statements.push(stmt);
        start = i + 1;
        inTriggerStmt = false;
        caseDepth = 0;
      }
      i += 1;
      continue;
    }

    if (/[A-Za-z_]/.test(ch ?? "")) {
      const { word, nextIdx } = readWordAt(strippedSql, i);
      const currentPrefix = strippedSql.slice(start, nextIdx).trim();
      if (!inTriggerStmt && /^CREATE\s+(?:(?:TEMP|TEMPORARY)\s+)?TRIGGER\b/i.test(currentPrefix)) {
        inTriggerStmt = true;
      } else if (inTriggerStmt) {
        if (word === "BEGIN" && triggerBodyDepth === 0) {
          triggerBodyDepth = 1;
        } else if (triggerBodyDepth > 0 && word === "CASE") {
          caseDepth += 1;
        } else if (triggerBodyDepth > 0 && word === "END") {
          if (caseDepth > 0) caseDepth -= 1;
          else triggerBodyDepth -= 1;
        }
      }
      i = nextIdx;
      continue;
    }

    i += 1;
  }

  const tail = strippedSql.slice(start).trim();
  if (tail.length > 0) statements.push(tail);
  return statements;
}

function validateTriggerStatement(stmt: string, tablePrefix: string): void {
  const headerMatch = stmt.match(
    /^CREATE\s+(?:(?:TEMP|TEMPORARY)\s+)?TRIGGER\s+(?:IF\s+NOT\s+EXISTS\s+)?([^\s(]+)/i,
  );
  if (!headerMatch?.[1]) {
    throw new Error(`Invalid CREATE TRIGGER statement in plugin migration: "${stmt.slice(0, 64)}"`);
  }
  assertPluginIdent(headerMatch[1], tablePrefix, "CREATE TRIGGER");

  const beginIdx = stmt.search(/\bBEGIN\b/i);
  const endMatch = stmt.match(/\bEND\s*$/i);
  if (beginIdx < 0 || !endMatch) {
    throw new Error(
      "CREATE TRIGGER statement in plugin migration must have balanced BEGIN ... END",
    );
  }

  const header = stmt.slice(0, beginIdx);
  const onMatch = header.match(/\bON\s+([^\s(]+)/i);
  if (!onMatch?.[1]) {
    throw new Error("CREATE TRIGGER statement in plugin migration must specify ON <table>");
  }
  assertPluginIdent(onMatch[1], tablePrefix, "CREATE TRIGGER ON");

  const body = stmt.slice(beginIdx + 5, stmt.length - endMatch[0].length);
  const innerStmts = body
    .split(";")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  for (const inner of innerStmts) {
    if (TX_CONTROL_RE.test(inner)) {
      throw new Error(
        `Disallowed transaction control statement inside trigger body: "${inner.slice(0, 48)}"`,
      );
    }
    if (DISALLOWED_CONTROL_RE.test(inner) || /^(?:CREATE|ALTER|DROP)\b/i.test(inner)) {
      throw new Error(`Disallowed statement inside trigger body: "${inner.slice(0, 48)}"`);
    }
  }
}

export function assertSafeQuerySql(sql: string): void {
  const stripped = stripSqlCommentsAndStrings(sql).trim();
  if (!stripped) {
    throw new Error("SQL query cannot be empty");
  }
  if (TX_CONTROL_RE.test(stripped)) {
    throw new Error(
      `Disallowed transaction control statement in plugin query: "${stripped.slice(0, 48)}"`,
    );
  }
  if (DISALLOWED_CONTROL_RE.test(stripped)) {
    throw new Error(`Disallowed SQL control statement in plugin query: "${stripped.slice(0, 48)}"`);
  }
}

export function validatePluginMigrationSql(sql: string, tablePrefix: string): void {
  const stripped = stripSqlCommentsAndStrings(sql);
  const statements = splitSqliteStatements(stripped);

  if (statements.length === 0) {
    throw new Error("Plugin migration SQL must contain at least one statement");
  }

  for (const stmt of statements) {
    if (TX_CONTROL_RE.test(stmt)) {
      throw new Error(
        `Disallowed transaction control statement in plugin migration: "${stmt.slice(0, 48)}"`,
      );
    }
    if (DISALLOWED_CONTROL_RE.test(stmt)) {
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

    const createView = stmt.match(
      /^CREATE\s+(?:(?:TEMP|TEMPORARY)\s+)?VIEW\s+(?:IF\s+NOT\s+EXISTS\s+)?([^\s(]+)/i,
    );
    if (createView?.[1]) {
      assertPluginIdent(createView[1], tablePrefix, "CREATE VIEW");
      continue;
    }

    if (/^CREATE\s+(?:(?:TEMP|TEMPORARY)\s+)?TRIGGER\b/i.test(stmt)) {
      validateTriggerStatement(stmt, tablePrefix);
      continue;
    }

    const alterTable = stmt.match(/^ALTER\s+TABLE\s+([^\s]+)/i);
    if (alterTable?.[1]) {
      assertPluginIdent(alterTable[1], tablePrefix, "ALTER TABLE");
      const renameMatch = stmt.match(/\bRENAME\s+TO\s+([^\s;]+)/i);
      if (renameMatch?.[1]) {
        assertPluginIdent(renameMatch[1], tablePrefix, "ALTER TABLE RENAME TO");
      }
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
