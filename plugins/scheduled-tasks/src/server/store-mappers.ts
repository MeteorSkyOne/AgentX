import type {
  ScheduledTask,
  ScheduledTaskConversationType,
  ScheduledTaskKind,
  ScheduledTaskRun,
  ScheduledTaskRunStatus,
  ScheduledTaskTrigger,
} from "../schema.ts";

export interface TaskRow {
  id: string;
  org_id: string;
  project_id: string;
  name: string;
  kind: string;
  enabled: number;
  schedule: string;
  timezone: string;
  conversation_type: string | null;
  conversation_id: string | null;
  agent_id: string | null;
  workspace_id: string | null;
  prompt: string;
  command: string;
  post_title: string;
  fresh_context: number;
  notify: number;
  timeout_seconds: number;
  created_by: string;
  last_run_id: string | null;
  last_run_status: string | null;
  last_run_at: number | null;
  last_finished_at: number | null;
  next_run_at: number | null;
  created_at: number;
  updated_at: number;
}

export interface RunRow {
  id: string;
  task_id: string;
  org_id: string;
  project_id: string;
  kind: string;
  trigger: string;
  scheduled_for: number | null;
  started_at: number;
  finished_at: number | null;
  status: string;
  error: string;
  exit_code: number | null;
  stdout: string;
  stderr: string;
  output_truncated: number;
  message_id: string | null;
  thread_id: string | null;
}

export function mapTask(row: TaskRow): ScheduledTask {
  return {
    id: row.id,
    orgId: row.org_id,
    projectId: row.project_id,
    name: row.name,
    kind: row.kind as ScheduledTaskKind,
    enabled: row.enabled !== 0,
    schedule: row.schedule,
    timezone: row.timezone,
    conversationType: (row.conversation_type as ScheduledTaskConversationType | null) ?? null,
    conversationId: row.conversation_id ?? null,
    agentId: row.agent_id ?? null,
    workspaceId: row.workspace_id ?? null,
    prompt: row.prompt,
    command: row.command,
    postTitle: row.post_title,
    freshContext: row.fresh_context !== 0,
    notify: row.notify !== 0,
    timeoutSeconds: row.timeout_seconds,
    createdBy: row.created_by,
    lastRunId: row.last_run_id ?? null,
    lastRunStatus: (row.last_run_status as ScheduledTaskRunStatus | null) ?? null,
    lastRunAt: row.last_run_at ?? null,
    lastFinishedAt: row.last_finished_at ?? null,
    nextRunAt: row.next_run_at ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function mapRun(row: RunRow): ScheduledTaskRun {
  return {
    id: row.id,
    taskId: row.task_id,
    orgId: row.org_id,
    projectId: row.project_id,
    kind: row.kind as ScheduledTaskKind,
    trigger: row.trigger as ScheduledTaskTrigger,
    scheduledFor: row.scheduled_for ?? null,
    startedAt: row.started_at,
    finishedAt: row.finished_at ?? null,
    status: row.status as ScheduledTaskRunStatus,
    error: row.error,
    exitCode: row.exit_code ?? null,
    stdout: row.stdout,
    stderr: row.stderr,
    outputTruncated: row.output_truncated !== 0,
    messageId: row.message_id ?? null,
    threadId: row.thread_id ?? null,
  };
}

export const TASK_COLS = `id, org_id, project_id, name, kind, enabled, schedule, timezone,
  conversation_type, conversation_id, agent_id, workspace_id, prompt, command, post_title,
  fresh_context, notify, timeout_seconds, created_by, last_run_id, last_run_status,
  last_run_at, last_finished_at, next_run_at, created_at, updated_at`;

export const RUN_COLS = `id, task_id, org_id, project_id, kind, trigger, scheduled_for,
  started_at, finished_at, status, error, exit_code, stdout, stderr,
  output_truncated, message_id, thread_id`;
