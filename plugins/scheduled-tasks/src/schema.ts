import { z } from "zod";

export const SCHEDULED_TASKS_PLUGIN_ID = "scheduled-tasks";
export const DEFAULT_SCHEDULE_TIMEZONE = "UTC";
export const DEFAULT_TASK_TIMEOUT_SECONDS = 600;
export const MAX_TASK_TIMEOUT_SECONDS = 86_400;
export const MAX_TASKS_PER_PROJECT = 200;
export const MAX_TASK_OUTPUT_BYTES = 64 * 1024;
// biome-ignore lint/suspicious/noTemplateCurlyInString: literal placeholder template rendered at runtime
export const DEFAULT_POST_TITLE_TEMPLATE = "${task} · ${datetime}";
export const MAX_POST_TITLE_LENGTH = 200;

export const ScheduledTaskKindSchema = z.enum(["agent_prompt", "forum_post", "shell_command"]);
export type ScheduledTaskKind = z.infer<typeof ScheduledTaskKindSchema>;

export const ScheduledTaskTriggerSchema = z.enum(["scheduled", "manual"]);
export type ScheduledTaskTrigger = z.infer<typeof ScheduledTaskTriggerSchema>;

export const ScheduledTaskRunStatusSchema = z.enum(["running", "completed", "failed", "skipped"]);
export type ScheduledTaskRunStatus = z.infer<typeof ScheduledTaskRunStatusSchema>;

export const ScheduledTaskConversationTypeSchema = z.enum(["channel", "thread"]);
export type ScheduledTaskConversationType = z.infer<typeof ScheduledTaskConversationTypeSchema>;

export const ScheduledTaskSchema = z.object({
  id: z.string(),
  orgId: z.string(),
  projectId: z.string(),
  name: z.string(),
  kind: ScheduledTaskKindSchema,
  enabled: z.boolean(),
  schedule: z.string(),
  timezone: z.string(),
  conversationType: ScheduledTaskConversationTypeSchema.nullable(),
  conversationId: z.string().nullable(),
  agentId: z.string().nullable(),
  workspaceId: z.string().nullable(),
  prompt: z.string(),
  command: z.string(),
  postTitle: z.string(),
  freshContext: z.boolean(),
  notify: z.boolean(),
  timeoutSeconds: z.number().int(),
  createdBy: z.string(),
  lastRunId: z.string().nullable(),
  lastRunStatus: ScheduledTaskRunStatusSchema.nullable(),
  lastRunAt: z.number().int().nullable(),
  lastFinishedAt: z.number().int().nullable(),
  nextRunAt: z.number().int().nullable(),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
});
export type ScheduledTask = z.infer<typeof ScheduledTaskSchema>;

export const ScheduledTaskRunSchema = z.object({
  id: z.string(),
  taskId: z.string(),
  orgId: z.string(),
  projectId: z.string(),
  kind: ScheduledTaskKindSchema,
  trigger: ScheduledTaskTriggerSchema,
  scheduledFor: z.number().int().nullable(),
  startedAt: z.number().int(),
  finishedAt: z.number().int().nullable(),
  status: ScheduledTaskRunStatusSchema,
  error: z.string(),
  exitCode: z.number().int().nullable(),
  stdout: z.string(),
  stderr: z.string(),
  outputTruncated: z.boolean(),
  messageId: z.string().nullable(),
  threadId: z.string().nullable(),
});
export type ScheduledTaskRun = z.infer<typeof ScheduledTaskRunSchema>;

export const CreateScheduledTaskInputSchema = z.object({
  name: z.string().trim().min(1).max(200),
  kind: ScheduledTaskKindSchema,
  enabled: z.boolean().optional(),
  schedule: z.string().trim().min(1).max(120),
  timezone: z.string().trim().max(100).optional(),
  conversationType: ScheduledTaskConversationTypeSchema.nullable().optional(),
  conversationId: z.string().trim().max(128).nullable().optional(),
  agentId: z.string().trim().max(128).nullable().optional(),
  workspaceId: z.string().trim().max(128).nullable().optional(),
  prompt: z.string().max(16_000).optional(),
  command: z.string().max(16_000).optional(),
  postTitle: z.string().max(MAX_POST_TITLE_LENGTH).optional(),
  freshContext: z.boolean().optional(),
  notify: z.boolean().optional(),
  timeoutSeconds: z.number().int().min(1).max(MAX_TASK_TIMEOUT_SECONDS).optional(),
});
export type CreateScheduledTaskInput = z.infer<typeof CreateScheduledTaskInputSchema>;

export const UpdateScheduledTaskInputSchema = z.object({
  name: z.string().trim().min(1).max(200).optional(),
  kind: ScheduledTaskKindSchema.optional(),
  enabled: z.boolean().optional(),
  schedule: z.string().trim().min(1).max(120).optional(),
  timezone: z.string().trim().max(100).optional(),
  conversationType: ScheduledTaskConversationTypeSchema.nullable().optional(),
  conversationId: z.string().trim().max(128).nullable().optional(),
  agentId: z.string().trim().max(128).nullable().optional(),
  workspaceId: z.string().trim().max(128).nullable().optional(),
  prompt: z.string().max(16_000).optional(),
  command: z.string().max(16_000).optional(),
  postTitle: z.string().max(MAX_POST_TITLE_LENGTH).optional(),
  freshContext: z.boolean().optional(),
  notify: z.boolean().optional(),
  timeoutSeconds: z.number().int().min(1).max(MAX_TASK_TIMEOUT_SECONDS).optional(),
});
export type UpdateScheduledTaskInput = z.infer<typeof UpdateScheduledTaskInputSchema>;

export interface ProjectScheduleTargets {
  channels: Array<{ id: string; name: string; type: "text" | "forum" }>;
  workspaces: Array<{ id: string; name: string; path: string }>;
  agents: Array<{ id: string; name: string; handle: string; kind: string }>;
  canManageShellTasks: boolean;
  shellEnabled: boolean;
}
