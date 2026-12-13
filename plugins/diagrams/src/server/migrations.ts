import type { PluginSqlMigration } from "@agentx/plugin-sdk";

export const DIAGRAMS_MIGRATIONS: readonly PluginSqlMigration[] = [
  {
    version: 1,
    name: "create_diagrams_items",
    upSql: `
      CREATE TABLE IF NOT EXISTS p_diagrams_items (
        id TEXT PRIMARY KEY,
        org_id TEXT NOT NULL,
        project_id TEXT NOT NULL,
        title TEXT NOT NULL,
        format TEXT NOT NULL,
        source TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        version INTEGER NOT NULL DEFAULT 1,
        created_by TEXT NOT NULL,
        updated_by TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS p_diagrams_items_project_idx
        ON p_diagrams_items(project_id, org_id, updated_at DESC, id ASC);

      CREATE INDEX IF NOT EXISTS p_diagrams_items_org_idx
        ON p_diagrams_items(org_id, id);
    `,
  },
];
