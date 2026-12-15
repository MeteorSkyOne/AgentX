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
  teamMaxBatches: z.number().int().nonnegative().default(6),
  teamMaxRuns: z.number().int().nonnegative().default(12),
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

export const MessageReplyPreviewSchema = z.object({
  id: NonEmptyIdSchema,
  senderType: SenderTypeSchema,
  senderId: z.string(),
  senderName: z.string().optional(),
  body: z.string(),
  deleted: z.boolean().optional(),
});
export type MessageReplyPreview = z.infer<typeof MessageReplyPreviewSchema>;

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
  replyTo: MessageReplyPreviewSchema.nullable().optional(),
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

export const UserPreferencesSchema = z.object({
  showTtft: z.boolean().default(true),
  showTps: z.boolean().default(true),
  hideAvatars: z.boolean().default(false),
  theme: z.enum(["light", "dark", "system"]).default("dark"),
  density: z.enum(["comfortable", "compact"]).default("comfortable"),
});
export type UserPreferences = z.infer<typeof UserPreferencesSchema>;

export const AgentEnvPatchSchema = z.object({
  set: z.record(z.string()).default({}),
  unset: z.array(z.string()).default([]),
});
export type AgentEnvPatch = z.infer<typeof AgentEnvPatchSchema>;

export const MessageMetricsSchema = z.object({
  ttftMs: z.number().nonnegative().optional(),
  tps: z.number().nonnegative().optional(),
  inputTokens: z.number().int().nonnegative().optional(),
  outputTokens: z.number().int().nonnegative().optional(),
  costUsd: z.number().nonnegative().optional(),
  durationMs: z.number().nonnegative().optional(),
});
export type MessageMetrics = z.infer<typeof MessageMetricsSchema>;

export const AgentProviderLimitWindowSchema = z.object({
  label: z.string(),
  usedPercent: z.number().min(0).max(100).optional(),
  remainingPercent: z.number().min(0).max(100).optional(),
  resetAt: z.number().int().nullable().optional(),
  detail: z.string().optional(),
});
export type AgentProviderLimitWindow = z.infer<typeof AgentProviderLimitWindowSchema>;

export const AgentProviderAuthSchema = z.object({
  loggedIn: z.boolean(),
  method: z.string().optional(),
  provider: z.string().optional(),
  plan: z.string().optional(),
});
export type AgentProviderAuth = z.infer<typeof AgentProviderAuthSchema>;

export const AgentProviderLimitsSchema = z.object({
  agentId: z.string(),
  kind: z.string(),
  available: z.boolean(),
  plan: z.string().optional(),
  auth: AgentProviderAuthSchema.optional(),
  windows: z.array(AgentProviderLimitWindowSchema).default([]),
  error: z.string().optional(),
  fetchedAt: z.number().int(),
});
export type AgentProviderLimits = z.infer<typeof AgentProviderLimitsSchema>;

export const ConversationSkillSchema = z.object({
  name: z.string(),
  displayName: z.string().optional(),
  description: z.string().default(""),
  prompt: z.string().optional(),
  filePath: z.string().optional(),
  source: z.string().optional(),
  conflictsWithBuiltin: z.boolean().optional(),
  agentId: z.string().optional(),
  agentHandle: z.string().optional(),
  agentName: z.string().optional(),
});
export type ConversationSkill = z.infer<typeof ConversationSkillSchema>;

export const ConversationContextSessionSchema = z.object({
  agentId: z.string(),
  agentName: z.string(),
  kind: z.string(),
  sessionId: z.string(),
  model: z.string().nullable().optional(),
  contextTokens: z.number().int().nonnegative().optional(),
  contextWindow: z.number().int().positive().optional(),
  totalCostUsd: z.number().nonnegative().optional(),
  updatedAt: z.number().int(),
});
export type ConversationContextSession = z.infer<typeof ConversationContextSessionSchema>;

export const ConversationContextSchema = z.object({
  conversationType: ConversationTypeSchema,
  conversationId: z.string(),
  sessions: z.array(ConversationContextSessionSchema),
});
export type ConversationContext = z.infer<typeof ConversationContextSchema>;

export const ProjectSearchHitSchema = z.object({
  kind: z.enum(["thread", "message"]),
  threadId: NonEmptyIdSchema,
  channelId: NonEmptyIdSchema,
  channelName: z.string(),
  threadTitle: z.string(),
  messageId: NonEmptyIdSchema.optional(),
  snippet: z.string(),
  createdAt: TimestampMsSchema,
});
export type ProjectSearchHit = z.infer<typeof ProjectSearchHitSchema>;
