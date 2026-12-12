import { randomBytes } from "node:crypto";
import type { PluginSqlHandle } from "@agentx/plugin-sdk";
import {
  MAX_TASKS_PER_PROJECT,
  type ScheduledTask,
  type ScheduledTaskConversationType,
  type ScheduledTaskKind,
  type ScheduledTaskRun,
  type ScheduledTaskRunStatus,
  type ScheduledTaskTrigger,
} from "../schema.ts";
import { ScheduledTaskError } from "./errors.ts";
import {
  mapRun,
  mapTask,
  RUN_COLS,
  type RunRow,
  TASK_COLS,
  type TaskRow,
} from "./store-mappers.ts";

export interface NewScheduledTaskRecord {
  orgId: string;
  projectId: string;
  name: string;
  kind: ScheduledTaskKind;
  enabled: boolean;
  schedule: string;
  timezone: string;
  conversationType: ScheduledTaskConversationType | null;
  conversationId: string | null;
  agentId: string | null;
  workspaceId: string | null;
  prompt: string;
  command: string;
  postTitle: string;
  freshContext: boolean;
  notify: boolean;
  timeoutSeconds: number;
  createdBy: string;
  nextRunAt: number | null;
}

export interface NewScheduledTaskRunRecord {
  taskId: string;
  orgId: string;
  projectId: string;
  kind: ScheduledTaskKind;
  trigger: ScheduledTaskTrigger;
  scheduledFor: number | null;
  startedAt: number;
  finishedAt: number | null;
  status: ScheduledTaskRunStatus;
  error: string;
}

export class ScheduledTaskStore {
  private readonly sql: PluginSqlHandle;

  constructor(sql: PluginSqlHandle) {
    this.sql = sql;
  }

  get isClosed(): boolean {
    return this.sql.isClosed;
  }

  recoverStaleRunningRuns(nowMs: number): number {
    return this.sql.transaction((tx) => {
      const stale = tx.all<{ id: string; task_id: string }>(
        "SELECT id, task_id FROM p_scheduler_runs WHERE status = 'running'",
      );
      if (stale.length === 0) return 0;
      tx.run(
        `UPDATE p_scheduler_runs
         SET status = 'failed', error = 'interrupted by server restart', finished_at = ?
         WHERE status = 'running'`,
        nowMs,
      );
      for (const row of stale) {
        tx.run(
          `UPDATE p_scheduler_tasks
           SET last_run_status = 'failed', last_finished_at = ?, updated_at = ?
           WHERE id = ? AND last_run_id = ?`,
          nowMs,
          nowMs,
          row.task_id,
          row.id,
        );
      }
      return stale.length;
    });
  }

  listByProject(projectId: string, orgId: string): ScheduledTask[] {
    return this.sql
      .all<TaskRow>(
        `SELECT ${TASK_COLS} FROM p_scheduler_tasks
         WHERE project_id = ? AND org_id = ?
         ORDER BY created_at ASC, id ASC`,
        projectId,
        orgId,
      )
      .map(mapTask);
  }

  listEnabled(): ScheduledTask[] {
    return this.sql
      .all<TaskRow>(
        `SELECT ${TASK_COLS} FROM p_scheduler_tasks
         WHERE enabled = 1
         ORDER BY next_run_at ASC, created_at ASC`,
      )
      .map(mapTask);
  }

  getTask(taskId: string): ScheduledTask | null {
    const row = this.sql.get<TaskRow>(
      `SELECT ${TASK_COLS} FROM p_scheduler_tasks WHERE id = ?`,
      taskId,
    );
    return row ? mapTask(row) : null;
  }

  createTask(input: NewScheduledTaskRecord): ScheduledTask {
    return this.sql.transaction((tx) => {
      const countRow = tx.get<{ count: number }>(
        "SELECT COUNT(*) AS count FROM p_scheduler_tasks WHERE project_id = ? AND org_id = ?",
        input.projectId,
        input.orgId,
      );
      if ((countRow?.count ?? 0) >= MAX_TASKS_PER_PROJECT) {
        throw new ScheduledTaskError(
          409,
          "task_limit_reached",
          `Project reached maximum scheduled task limit (${MAX_TASKS_PER_PROJECT})`,
        );
      }
      const now = Date.now();
      const id = `tsk_${randomBytes(10).toString("hex")}`;
      tx.run(
        `INSERT INTO p_scheduler_tasks (
          id, org_id, project_id, name, kind, enabled, schedule, timezone,
          conversation_type, conversation_id, agent_id, workspace_id, prompt, command, post_title,
          fresh_context, notify, timeout_seconds, created_by, next_run_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        id,
        input.orgId,
        input.projectId,
        input.name,
        input.kind,
        input.enabled ? 1 : 0,
        input.schedule,
        input.timezone,
        input.conversationType,
        input.conversationId,
        input.agentId,
        input.workspaceId,
        input.prompt,
        input.command,
        input.postTitle,
        input.freshContext ? 1 : 0,
        input.notify ? 1 : 0,
        input.timeoutSeconds,
        input.createdBy,
        input.nextRunAt,
        now,
        now,
      );
      const created = tx.get<TaskRow>(
        `SELECT ${TASK_COLS} FROM p_scheduler_tasks WHERE id = ?`,
        id,
      );
      if (!created) {
        throw new ScheduledTaskError(404, "task_not_found", "Scheduled task not found");
      }
      return mapTask(created);
    });
  }

  updateTask(taskId: string, updated: NewScheduledTaskRecord): ScheduledTask {
    return this.sql.transaction((tx) => {
      const now = Date.now();
      const res = tx.run(
        `UPDATE p_scheduler_tasks
         SET name = ?, kind = ?, enabled = ?, schedule = ?, timezone = ?,
             conversation_type = ?, conversation_id = ?, agent_id = ?, workspace_id = ?,
             prompt = ?, command = ?, post_title = ?, fresh_context = ?, notify = ?,
             timeout_seconds = ?, next_run_at = ?, updated_at = ?
         WHERE id = ?`,
        updated.name,
        updated.kind,
        updated.enabled ? 1 : 0,
        updated.schedule,
        updated.timezone,
        updated.conversationType,
        updated.conversationId,
        updated.agentId,
        updated.workspaceId,
        updated.prompt,
        updated.command,
        updated.postTitle,
        updated.freshContext ? 1 : 0,
        updated.notify ? 1 : 0,
        updated.timeoutSeconds,
        updated.nextRunAt,
        now,
        taskId,
      );
      if (res.changes === 0) {
        throw new ScheduledTaskError(404, "task_not_found", "Scheduled task not found");
      }
      const row = tx.get<TaskRow>(
        `SELECT ${TASK_COLS} FROM p_scheduler_tasks WHERE id = ?`,
        taskId,
      );
      if (!row) {
        throw new ScheduledTaskError(404, "task_not_found", "Scheduled task not found");
      }
      return mapTask(row);
    });
  }

  deleteTask(taskId: string): boolean {
    const res = this.sql.run("DELETE FROM p_scheduler_tasks WHERE id = ?", taskId);
    return res.changes > 0;
  }

  createRunAndUpdateTask(
    input: NewScheduledTaskRunRecord,
    nextRunAt: number | null,
  ): ScheduledTaskRun {
    return this.sql.transaction((tx) => {
      const id = `trn_${randomBytes(10).toString("hex")}`;
      tx.run(
        `INSERT INTO p_scheduler_runs (
          id, task_id, org_id, project_id, kind, trigger, scheduled_for,
          started_at, finished_at, status, error
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        id,
        input.taskId,
        input.orgId,
        input.projectId,
        input.kind,
        input.trigger,
        input.scheduledFor,
        input.startedAt,
        input.finishedAt,
        input.status,
        input.error,
      );
      tx.run(
        `UPDATE p_scheduler_tasks
         SET last_run_id = ?, last_run_status = ?, last_run_at = ?, last_finished_at = ?,
             next_run_at = ?, updated_at = ?
         WHERE id = ?`,
        id,
        input.status,
        input.startedAt,
        input.finishedAt,
        nextRunAt,
        Date.now(),
        input.taskId,
      );
      const row = tx.get<RunRow>(`SELECT ${RUN_COLS} FROM p_scheduler_runs WHERE id = ?`, id);
      if (!row) {
        throw new ScheduledTaskError(404, "run_not_found", "Scheduled task run not found");
      }
      return mapRun(row);
    });
  }

  recordRunArtifacts(
    runId: string,
    patch: { messageId?: string | null; threadId?: string | null },
  ): boolean {
    if (this.sql.isClosed) return false;
    const res = this.sql.run(
      `UPDATE p_scheduler_runs
       SET message_id = COALESCE(?, message_id),
           thread_id = COALESCE(?, thread_id)
       WHERE id = ? AND status = 'running'`,
      patch.messageId ?? null,
      patch.threadId ?? null,
      runId,
    );
    return res.changes > 0;
  }

  finishRunAndUpdateTask(
    run: {
      id: string;
      taskId: string;
      status: ScheduledTaskRunStatus;
      error: string;
      exitCode: number | null;
      stdout: string;
      stderr: string;
      outputTruncated: boolean;
      messageId: string | null;
      threadId: string | null;
      finishedAt: number;
    },
    nextRunAt: number | null,
  ): boolean {
    return this.sql.transaction((tx) => {
      const updated = tx.run(
        `UPDATE p_scheduler_runs
         SET status = ?, error = ?, exit_code = ?, stdout = ?, stderr = ?,
             output_truncated = ?, message_id = ?, thread_id = ?, finished_at = ?
         WHERE id = ? AND status = 'running'`,
        run.status,
        run.error,
        run.exitCode,
        run.stdout,
        run.stderr,
        run.outputTruncated ? 1 : 0,
        run.messageId,
        run.threadId,
        run.finishedAt,
        run.id,
      );
      if (updated.changes === 0) {
        return false;
      }
      tx.run(
        `UPDATE p_scheduler_tasks
         SET last_run_status = CASE WHEN last_run_id = ? THEN ? ELSE last_run_status END,
             last_finished_at = CASE WHEN last_run_id = ? THEN ? ELSE last_finished_at END,
             next_run_at = ?,
             updated_at = ?
         WHERE id = ?`,
        run.id,
        run.status,
        run.id,
        run.finishedAt,
        nextRunAt,
        Date.now(),
        run.taskId,
      );
      return true;
    });
  }

  updateNextRunAt(taskId: string, nextRunAt: number | null): void {
    this.sql.run(
      "UPDATE p_scheduler_tasks SET next_run_at = ?, updated_at = ? WHERE id = ?",
      nextRunAt,
      Date.now(),
      taskId,
    );
  }

  listRunsByTask(taskId: string, limit = 50): ScheduledTaskRun[] {
    const safeLimit = Math.max(1, Math.min(200, Math.floor(limit)));
    return this.sql
      .all<RunRow>(
        `SELECT ${RUN_COLS} FROM p_scheduler_runs
         WHERE task_id = ?
         ORDER BY started_at DESC, id DESC
         LIMIT ?`,
        taskId,
        safeLimit,
      )
      .map(mapRun);
  }
}
