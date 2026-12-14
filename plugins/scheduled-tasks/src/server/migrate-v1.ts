import type { V1PluginMigrator } from "@agentx/plugin-sdk";
import {
  DEFAULT_SCHEDULE_TIMEZONE,
  DEFAULT_TASK_TIMEOUT_SECONDS,
  SCHEDULED_TASKS_PLUGIN_ID,
} from "../schema.ts";
import { SCHEDULED_TASKS_MIGRATIONS, SCHEDULED_TASKS_TABLE_PREFIX } from "./migrations.ts";

const KNOWN_KINDS = new Set(["agent_prompt", "forum_post", "shell_command"]);

function optString(raw: unknown): string | null {
  if (raw === null || raw === undefined) return null;
  const s = String(raw);
  return s.length > 0 ? s : null;
}

function optInt(raw: unknown): number | null {
  if (raw === null || raw === undefined || raw === "") return null;
  const n = Number(raw);
  return Number.isFinite(n) ? Math.trunc(n) : null;
}

export const scheduledTasksV1Migrator: V1PluginMigrator = {
  pluginId: SCHEDULED_TASKS_PLUGIN_ID,
  sourceTables: ["scheduled_tasks", "scheduled_task_runs"],
  migrate(ctx) {
    const sql = ctx.pluginDb.forPlugin(SCHEDULED_TASKS_PLUGIN_ID, {
      tablePrefix: SCHEDULED_TASKS_TABLE_PREFIX,
    });
    sql.migrate(SCHEDULED_TASKS_MIGRATIONS);

    const tasks = ctx.readTable("scheduled_tasks");
    let disabledCount = 0;

    for (const t of tasks) {
      const id = String(t.id);
      const kind = String(t.kind ?? "");
      if (!KNOWN_KINDS.has(kind)) {
        ctx.warn(`Scheduled task "${id}": unknown kind "${kind}" preserved as-is`);
      }
      if (t.enabled) {
        disabledCount += 1;
      }
      const timeoutNum = Number(t.timeout_seconds ?? DEFAULT_TASK_TIMEOUT_SECONDS);
      const timeoutSeconds =
        Number.isFinite(timeoutNum) && timeoutNum > 0
          ? Math.trunc(timeoutNum)
          : DEFAULT_TASK_TIMEOUT_SECONDS;
      const createdAt = ctx.parseTimestamp(t.created_at, `scheduled_tasks:${id}`);
      const updatedAt = ctx.parseTimestamp(t.updated_at ?? t.created_at, `scheduled_tasks:${id}`);
      const notify = t.notify === undefined || t.notify === null ? 1 : t.notify ? 1 : 0;

      // RFC-002: always import scheduled tasks with enabled = 0 and next_run_at = NULL to avoid accidental execution.
      sql.run(
        `INSERT INTO p_scheduler_tasks (
          id, org_id, project_id, name, kind, enabled, schedule, timezone,
          conversation_type, conversation_id, agent_id, workspace_id,
          prompt, command, post_title, fresh_context, notify, timeout_seconds,
          created_by, last_run_id, last_run_status, last_run_at, last_finished_at,
          next_run_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
        id,
        String(t.org_id),
        String(t.project_id),
        String(t.name ?? ""),
        kind,
        String(t.schedule ?? ""),
        String(t.timezone || DEFAULT_SCHEDULE_TIMEZONE),
        optString(t.conversation_type),
        optString(t.conversation_id),
        optString(t.agent_id),
        optString(t.workspace_id),
        String(t.prompt ?? ""),
        String(t.command ?? ""),
        String(t.post_title ?? ""),
        t.fresh_context ? 1 : 0,
        notify,
        timeoutSeconds,
        String(t.created_by ?? ""),
        optString(t.last_run_id),
        optString(t.last_run_status),
        ctx.parseOptionalTimestamp(t.last_run_at, `scheduled_tasks:${id}.last_run_at`),
        ctx.parseOptionalTimestamp(t.last_finished_at, `scheduled_tasks:${id}.last_finished_at`),
        createdAt,
        updatedAt,
      );
    }

    if (disabledCount > 0) {
      ctx.warn(
        `Scheduled tasks: imported ${disabledCount} previously enabled task(s) with enabled=false per RFC-002 safety policy`,
      );
    }

    const runs = ctx.readTable("scheduled_task_runs");
    for (const r of runs) {
      const id = String(r.id);
      sql.run(
        `INSERT INTO p_scheduler_runs (
          id, task_id, org_id, project_id, kind, trigger, scheduled_for,
          started_at, finished_at, status, error, exit_code,
          stdout, stderr, output_truncated, message_id, thread_id
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        id,
        String(r.task_id),
        String(r.org_id),
        String(r.project_id),
        String(r.kind ?? ""),
        String(r.trigger ?? "scheduled"),
        ctx.parseOptionalTimestamp(r.scheduled_for, `scheduled_task_runs:${id}.scheduled_for`),
        ctx.parseTimestamp(r.started_at, `scheduled_task_runs:${id}.started_at`),
        ctx.parseOptionalTimestamp(r.finished_at, `scheduled_task_runs:${id}.finished_at`),
        String(r.status ?? "failed"),
        String(r.error ?? ""),
        optInt(r.exit_code),
        String(r.stdout ?? ""),
        String(r.stderr ?? ""),
        r.output_truncated ? 1 : 0,
        optString(r.message_id),
        optString(r.thread_id),
      );
    }

    return { tasks: tasks.length, runs: runs.length };
  },
};
