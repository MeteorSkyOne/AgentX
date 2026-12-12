import { z } from "zod";
import { NonEmptyIdSchema, TimestampMsSchema } from "./ids.ts";

export const RoleSchema = z.enum(["owner", "admin", "member"]);
export type Role = z.infer<typeof RoleSchema>;

export const ConversationTypeSchema = z.enum(["channel", "thread", "dm"]);
export type ConversationType = z.infer<typeof ConversationTypeSchema>;

export const ChannelTypeSchema = z.enum(["text", "forum"]);
export type ChannelType = z.infer<typeof ChannelTypeSchema>;

export const SenderTypeSchema = z.enum(["user", "agent", "system"]);
export type SenderType = z.infer<typeof SenderTypeSchema>;

export const SystemPromptModeSchema = z.enum(["append", "replace"]);
export type SystemPromptMode = z.infer<typeof SystemPromptModeSchema>;

export const UserSchema = z.object({
  id: NonEmptyIdSchema,
  username: z.string().min(1),
  displayName: z.string(),
  createdAt: TimestampMsSchema,
  updatedAt: TimestampMsSchema,
});
export type User = z.infer<typeof UserSchema>;

export const OrganizationSchema = z.object({
  id: NonEmptyIdSchema,
  name: z.string().min(1),
  role: RoleSchema.optional(),
  createdAt: TimestampMsSchema,
  updatedAt: TimestampMsSchema,
});
export type Organization = z.infer<typeof OrganizationSchema>;

export const WorkspaceSchema = z.object({
  id: NonEmptyIdSchema,
  orgId: NonEmptyIdSchema,
  type: z.string().min(1).default("local"),
  name: z.string().min(1),
  path: z.string().min(1),
  config: z.record(z.unknown()).default({}),
  createdBy: NonEmptyIdSchema,
  createdAt: TimestampMsSchema,
  updatedAt: TimestampMsSchema,
});
export type Workspace = z.infer<typeof WorkspaceSchema>;

export const ProjectSchema = z.object({
  id: NonEmptyIdSchema,
  orgId: NonEmptyIdSchema,
  name: z.string().min(1),
  workspaceId: NonEmptyIdSchema,
  createdBy: NonEmptyIdSchema,
  createdAt: TimestampMsSchema,
  updatedAt: TimestampMsSchema,
});
export type Project = z.infer<typeof ProjectSchema>;

export const ChannelSettingsSchema = z.object({
  teamMaxBatches: z.number().int().nonnegative().default(3),
  teamMaxRuns: z.number().int().nonnegative().default(8),
});
export type ChannelSettings = z.infer<typeof ChannelSettingsSchema>;

export const ChannelSchema = z.object({
  id: NonEmptyIdSchema,
  orgId: NonEmptyIdSchema,
  projectId: NonEmptyIdSchema,
  type: ChannelTypeSchema,
  name: z.string().min(1),
  settings: ChannelSettingsSchema.default({}),
  archivedAt: TimestampMsSchema.nullable().default(null),
  createdAt: TimestampMsSchema,
  updatedAt: TimestampMsSchema,
});
export type Channel = z.infer<typeof ChannelSchema>;

export const ThreadSchema = z.object({
  id: NonEmptyIdSchema,
  orgId: NonEmptyIdSchema,
  projectId: NonEmptyIdSchema,
  channelId: NonEmptyIdSchema,
  title: z.string().min(1),
  createdBy: NonEmptyIdSchema,
  archivedAt: TimestampMsSchema.nullable().default(null),
  createdAt: TimestampMsSchema,
  updatedAt: TimestampMsSchema,
});
export type Thread = z.infer<typeof ThreadSchema>;

export const ConversationMemberSchema = z.object({
  conversationType: ConversationTypeSchema,
  conversationId: NonEmptyIdSchema,
  agentId: NonEmptyIdSchema,
  runWorkspaceId: NonEmptyIdSchema.nullable().default(null),
  createdAt: TimestampMsSchema,
  updatedAt: TimestampMsSchema,
});
export type ConversationMember = z.infer<typeof ConversationMemberSchema>;

export const AttachmentKindSchema = z.enum(["image", "text", "file"]);
export type AttachmentKind = z.infer<typeof AttachmentKindSchema>;

export const AttachmentSchema = z.object({
  id: NonEmptyIdSchema,
  messageId: NonEmptyIdSchema,
  filename: z.string().min(1),
  contentType: z.string().min(1),
  kind: AttachmentKindSchema,
  sizeBytes: z.number().int().nonnegative(),
  createdAt: TimestampMsSchema,
});
export type Attachment = z.infer<typeof AttachmentSchema>;

export const MessageSchema = z.object({
  id: NonEmptyIdSchema,
  orgId: NonEmptyIdSchema,
  conversationType: ConversationTypeSchema,
  conversationId: NonEmptyIdSchema,
  senderType: SenderTypeSchema,
  senderId: NonEmptyIdSchema,
  kind: z.string().min(1).default("text"),
  body: z.string(),
  content: z.record(z.unknown()).optional(),
  metadata: z.record(z.unknown()).default({}),
  replyToId: NonEmptyIdSchema.nullable().default(null),
  attachments: z.array(AttachmentSchema).default([]),
  createdAt: TimestampMsSchema,
  updatedAt: TimestampMsSchema,
});
export type Message = z.infer<typeof MessageSchema>;

export const AgentFlagsSchema = z.object({
  enabled: z.boolean().default(true),
  fastMode: z.boolean().default(false),
  yoloMode: z.boolean().default(false),
});
export type AgentFlags = z.infer<typeof AgentFlagsSchema>;

export const AgentMcpConfigSchema = z.object({
  /** When set, only these tool names are exposed; otherwise all tools except disabledTools. */
  allowlist: z.array(z.string()).optional(),
  disabledTools: z.array(z.string()).default([]),
  disabledPlugins: z.array(z.string()).default([]),
});
export type AgentMcpConfig = z.infer<typeof AgentMcpConfigSchema>;

export const AgentSchema = z.object({
  id: NonEmptyIdSchema,
  orgId: NonEmptyIdSchema,
  kind: z.string().min(1),
  name: z.string().min(1),
  handle: z.string().regex(/^[a-z0-9][a-z0-9_-]*$/i),
  description: z.string().default(""),
  systemPrompt: z.string().default(""),
  systemPromptMode: SystemPromptModeSchema.default("append"),
  model: z.string().default(""),
  effort: z.string().default(""),
  configWorkspaceId: NonEmptyIdSchema,
  defaultWorkspaceId: NonEmptyIdSchema.nullable().default(null),
  flags: AgentFlagsSchema.default({}),
  env: z.record(z.string()).default({}),
  mcpConfig: AgentMcpConfigSchema.default({}),
  runtimeConfig: z.record(z.unknown()).default({}),
  createdAt: TimestampMsSchema,
  updatedAt: TimestampMsSchema,
});
export type Agent = z.infer<typeof AgentSchema>;

export const ContextUsageSchema = z.object({
  totalTokens: z.number().int().nonnegative().optional(),
  inputTokens: z.number().int().nonnegative().optional(),
  cachedInputTokens: z.number().int().nonnegative().optional(),
  outputTokens: z.number().int().nonnegative().optional(),
  reasoningOutputTokens: z.number().int().nonnegative().optional(),
  contextWindowTokens: z.number().int().nonnegative().optional(),
  usedPercent: z.number().min(0).max(100).optional(),
  model: z.string().optional(),
  source: z.string().optional(),
});
export type ContextUsage = z.infer<typeof ContextUsageSchema>;

export const ProcessItemSchema = z.object({
  type: z.string().min(1),
  text: z.string().optional(),
  toolName: z.string().optional(),
  toolCallId: z.string().optional(),
  status: z.string().optional(),
  input: z.unknown().optional(),
  output: z.unknown().optional(),
  raw: z.unknown().optional(),
  createdAt: TimestampMsSchema.optional(),
  parentToolCallId: z.string().optional(),
});
export type ProcessItem = z.infer<typeof ProcessItemSchema>;

export const AgentGoalSchema = z.object({
  objective: z.string(),
  status: z.enum([
    "active",
    "paused",
    "blocked",
    "usage_limited",
    "budget_limited",
    "complete",
    "cleared",
  ]),
  tokensUsed: z.number().int().nonnegative().optional(),
  tokenBudget: z.number().int().nonnegative().optional(),
  timeUsedSeconds: z.number().nonnegative().optional(),
  iterations: z.number().int().nonnegative().optional(),
  lastReason: z.string().optional(),
});
export type AgentGoal = z.infer<typeof AgentGoalSchema>;

export const AgentPlanStepSchema = z.object({
  step: z.string(),
  status: z.enum(["pending", "in_progress", "completed"]),
});
export type AgentPlanStep = z.infer<typeof AgentPlanStepSchema>;

export const AgentPlanSchema = z.object({
  explanation: z.string().optional(),
  steps: z.array(AgentPlanStepSchema),
});
export type AgentPlan = z.infer<typeof AgentPlanSchema>;

export const BackgroundTaskSchema = z.object({
  id: NonEmptyIdSchema,
  agentId: NonEmptyIdSchema,
  kind: z.enum(["shell", "monitor", "agent"]),
  description: z.string().optional(),
  command: z.string().optional(),
  toolCallId: z.string().optional(),
  status: z.enum(["running", "completed", "failed", "stopped"]),
  summary: z.string().optional(),
  hasOutput: z.boolean().default(false),
  startedAt: TimestampMsSchema,
  endedAt: TimestampMsSchema.nullable().default(null),
});
export type BackgroundTask = z.infer<typeof BackgroundTaskSchema>;

export const BackgroundTaskOutputSchema = z.object({
  output: z.string(),
  truncated: z.boolean(),
});
export type BackgroundTaskOutput = z.infer<typeof BackgroundTaskOutputSchema>;

export const TeamMetadataSchema = z.object({
  sessionId: NonEmptyIdSchema,
  rootMessageId: NonEmptyIdSchema,
  leaderAgentId: NonEmptyIdSchema,
  phase: z.string(),
  turn: z.number().int().positive(),
  sourceMessageId: NonEmptyIdSchema.optional(),
});
export type TeamMetadata = z.infer<typeof TeamMetadataSchema>;
