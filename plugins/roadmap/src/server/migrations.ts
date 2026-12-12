import type { PluginSqlMigration } from "@agentx/plugin-sdk";

export const ROADMAP_MIGRATIONS: readonly PluginSqlMigration[] = [
  {
    version: 1,
    name: "create_p_roadmap_stages_and_tasks",
    upSql: `
      CREATE TABLE IF NOT EXISTS p_roadmap_stages (
        id TEXT PRIMARY KEY,
        org_id TEXT NOT NULL,
        project_id TEXT NOT NULL,
        name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'active',
        position INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS p_roadmap_stages_project_idx
        ON p_roadmap_stages(project_id, position, created_at);

      CREATE TABLE IF NOT EXISTS p_roadmap_tasks (
        id TEXT PRIMARY KEY,
        org_id TEXT NOT NULL,
        stage_id TEXT NOT NULL REFERENCES p_roadmap_stages(id) ON DELETE CASCADE,
        title TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        completed INTEGER NOT NULL DEFAULT 0,
        position INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS p_roadmap_tasks_stage_idx
        ON p_roadmap_tasks(stage_id, position, created_at);
    `,
  },
];
