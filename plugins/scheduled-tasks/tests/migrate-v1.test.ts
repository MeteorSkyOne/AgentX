import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { SqlitePluginDatabase, type V1PluginMigratorContext } from "@agentx/plugin-sdk";
import {
  SCHEDULED_TASKS_MIGRATIONS,
  SCHEDULED_TASKS_TABLE_PREFIX,
  ScheduledTaskStore,
  scheduledTasksV1Migrator,
} from "../src/server/index.ts";

function makeCtx(
  tables: Record<string, Record<string, unknown>[]>,
  pluginDb: SqlitePluginDatabase,
  warnings: string[],
): V1PluginMigratorContext {
  return {
    tableExists: (name) => name in tables,
    readTable: (name) => tables[name] ?? [],
    pluginDb,
    parseTimestamp: (raw) => Date.parse(String(raw)),
    parseOptionalTimestamp: (raw) => (raw ? Date.parse(String(raw)) : null),
    warn: (msg) => warnings.push(msg),
  };
}

describe("scheduledTasksV1Migrator (RFC-002 TDD)", () => {
  test("migrates tasks as disabled (enabled=false, nextRunAt=null) and preserves runs and store compatibility", () => {
    const sqlite = new Database(":memory:");
    sqlite.exec("PRAGMA foreign_keys = ON;");
    const pluginDb = new SqlitePluginDatabase(sqlite);
    const warnings: string[] = [];

    try {
      const counts = scheduledTasksV1Migrator.migrate(
        makeCtx(
          {
            scheduled_tasks: [
              {
                id: "st_1",
                org_id: "org_1",
                project_id: "prj_1",
                name: "Daily Digest",
                kind: "forum_post",
                enabled: 1,
                schedule: "0 9 * * *",
                timezone: "Asia/Shanghai",
                conversation_type: "channel",
                conversation_id: "chn_1",
                agent_id: "agt_1",
                workspace_id: "wks_1",
                prompt: "Summarize updates",
                command: "",
                post_title: "Daily summary",
                fresh_context: 1,
                notify: 0,
                timeout_seconds: 300,
                created_by: "usr_1",
                last_run_id: "run_1",
                last_run_status: "completed",
                last_run_at: "2026-01-01T01:00:00Z",
                last_finished_at: "2026-01-01T01:00:30Z",
                next_run_at: "2026-01-02T01:00:00Z",
                created_at: "2026-01-01T00:00:00Z",
                updated_at: "2026-01-01T01:00:30Z",
              },
            ],
            scheduled_task_runs: [
              {
                id: "run_1",
                task_id: "st_1",
                org_id: "org_1",
                project_id: "prj_1",
                kind: "forum_post",
                trigger: "scheduled",
                scheduled_for: "2026-01-01T01:00:00Z",
                started_at: "2026-01-01T01:00:01Z",
                finished_at: "2026-01-01T01:00:30Z",
                status: "completed",
                error: "",
                exit_code: 0,
                stdout: "done",
                stderr: "",
                output_truncated: 0,
                message_id: "msg_1",
                thread_id: "thr_1",
              },
            ],
          },
          pluginDb,
          warnings,
        ),
      );

      expect(counts).toEqual({ tasks: 1, runs: 1 });
      expect(warnings.some((w) => w.includes("enabled=false"))).toBe(true);

      const sql = pluginDb.forPlugin("scheduled-tasks", {
        tablePrefix: SCHEDULED_TASKS_TABLE_PREFIX,
      });
      sql.migrate(SCHEDULED_TASKS_MIGRATIONS);
      const store = new ScheduledTaskStore(sql);

      const tasks = store.listByProject("prj_1", "org_1");
      expect(tasks).toHaveLength(1);
      expect(tasks[0]?.enabled).toBe(false);
      expect(tasks[0]?.nextRunAt).toBeNull();
      expect(tasks[0]?.freshContext).toBe(true);
      expect(tasks[0]?.notify).toBe(false);
      expect(tasks[0]?.postTitle).toBe("Daily summary");

      const runs = store.listRunsByTask("st_1", 10);
      expect(runs).toHaveLength(1);
      expect(runs[0]?.threadId).toBe("thr_1");
      expect(runs[0]?.messageId).toBe("msg_1");
      expect(runs[0]?.exitCode).toBe(0);
    } finally {
      sqlite.close();
    }
  });
});
