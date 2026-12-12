import type { PluginSqlMigration } from "@agentx/plugin-sdk";

export const SCHEDULED_TASKS_TABLE_PREFIX = "p_scheduler_";

export const SCHEDULED_TASKS_MIGRATIONS: readonly PluginSqlMigration[] = [
  {
    version: 1,
    name: "create_scheduler_tasks_and_runs",
    upSql: `
      CREATE TABLE IF NOT EXISTS p_scheduler_tasks (
        id TEXT PRIMARY KEY,
        org_id TEXT NOT NULL,
        project_id TEXT NOT NULL,
        name TEXT NOT NULL,
        kind TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        schedule TEXT NOT NULL,
        timezone TEXT NOT NULL DEFAULT 'UTC',
        conversation_type TEXT,
        conversation_id TEXT,
        agent_id TEXT,
        workspace_id TEXT,
        prompt TEXT NOT NULL DEFAULT '',
        command TEXT NOT NULL DEFAULT '',
        post_title TEXT NOT NULL DEFAULT '',
        fresh_context INTEGER NOT NULL DEFAULT 0,
        notify INTEGER NOT NULL DEFAULT 1,
        timeout_seconds INTEGER NOT NULL DEFAULT 600,
        created_by TEXT NOT NULL,
        last_run_id TEXT,
        last_run_status TEXT,
        last_run_at INTEGER,
        last_finished_at INTEGER,
        next_run_at INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS p_scheduler_tasks_project_idx
        ON p_scheduler_tasks(project_id, created_at);

      CREATE INDEX IF NOT EXISTS p_scheduler_tasks_enabled_idx
        ON p_scheduler_tasks(enabled, next_run_at);

      CREATE TABLE IF NOT EXISTS p_scheduler_runs (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL REFERENCES p_scheduler_tasks(id) ON DELETE CASCADE,
        org_id TEXT NOT NULL,
        project_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        trigger TEXT NOT NULL,
        scheduled_for INTEGER,
        started_at INTEGER NOT NULL,
        finished_at INTEGER,
        status TEXT NOT NULL,
        error TEXT NOT NULL DEFAULT '',
        exit_code INTEGER,
        stdout TEXT NOT NULL DEFAULT '',
        stderr TEXT NOT NULL DEFAULT '',
        output_truncated INTEGER NOT NULL DEFAULT 0,
        message_id TEXT,
        thread_id TEXT
      );

      CREATE INDEX IF NOT EXISTS p_scheduler_runs_task_started_idx
        ON p_scheduler_runs(task_id, started_at DESC);
    `,
  },
];
