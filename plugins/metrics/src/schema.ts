import { z } from "zod";

export const METRICS_PLUGIN_ID = "metrics" as const;

export const MetricsConversationTypeSchema = z.enum(["channel", "thread", "dm"]);

export const MetricsScopeKindSchema = z.enum(["project", "channel", "conversation"]);
export type MetricsScopeKind = z.infer<typeof MetricsScopeKindSchema>;

export const MetricsGroupSchema = z.enum(["", "agent"]);
export type MetricsGroup = z.infer<typeof MetricsGroupSchema>;

export const MetricsRunStatusSchema = z.enum(["completed", "failed", "canceled", "mixed"]);
export type MetricsRunStatus = z.infer<typeof MetricsRunStatusSchema>;

export const AgentRunMetricSchema = z.object({
  runId: z.string(),
  orgId: z.string(),
  projectId: z.string(),
  channelId: z.string(),
  threadId: z.string(),
  projectName: z.string().optional(),
  channelName: z.string().optional(),
  threadTitle: z.string().optional(),
  conversationType: z.union([MetricsConversationTypeSchema, z.literal("")]),
  conversationId: z.string(),
  messageId: z.string(),
  responseMessageId: z.string(),
  agentId: z.string(),
  agentName: z.string(),
  provider: z.string(),
  model: z.string(),
  status: MetricsRunStatusSchema,
  startedAt: z.number().int(),
  firstTokenAt: z.number().int().nullable(),
  completedAt: z.number().int().nullable(),
  ttftMs: z.number().int().nullable(),
  durationMs: z.number().int().nullable(),
  tps: z.number().nullable(),
  inputTokens: z.number().int().nullable(),
  cachedInputTokens: z.number().int().nullable(),
  cacheCreationInputTokens: z.number().int().nullable(),
  cacheReadInputTokens: z.number().int().nullable(),
  outputTokens: z.number().int().nullable(),
  reasoningOutputTokens: z.number().int().nullable(),
  totalTokens: z.number().int().nullable(),
  cacheHitRate: z.number().nullable(),
  totalCostUsd: z.number().nullable(),
  rawUsageJson: z.string(),
  createdAt: z.number().int(),
  runCount: z.number().int().nonnegative().optional(),
  completedRuns: z.number().int().nonnegative().optional(),
  failedRuns: z.number().int().nonnegative().optional(),
  canceledRuns: z.number().int().nonnegative().optional(),
  ttftSumMs: z.number().int().nullable().optional(),
  ttftSampleCount: z.number().int().nonnegative().optional(),
});
export type AgentRunMetric = z.infer<typeof AgentRunMetricSchema>;

export const MetricsOverviewSchema = z.object({
  totalRuns: z.number().int().nonnegative(),
  completedRuns: z.number().int().nonnegative(),
  failedRuns: z.number().int().nonnegative(),
  canceledRuns: z.number().int().nonnegative(),
  totalTokens: z.number().int().nullable(),
  totalCostUsd: z.number().nullable(),
  ttftSumMs: z.number().int().nullable(),
  ttftSampleCount: z.number().int().nonnegative(),
  avgTtftMs: z.number().int().nullable(),
});
export type MetricsOverview = z.infer<typeof MetricsOverviewSchema>;

export const MetricsListResponseSchema = z.object({
  metrics: z.array(AgentRunMetricSchema),
  overview: MetricsOverviewSchema,
});
export type MetricsListResponse = z.infer<typeof MetricsListResponseSchema>;

export const MetricsScopeChannelSchema = z.object({
  id: z.string(),
  name: z.string(),
  type: z.enum(["text", "forum"]),
});
export type MetricsScopeChannel = z.infer<typeof MetricsScopeChannelSchema>;

export const MetricsScopeThreadSchema = z.object({
  id: z.string(),
  channelId: z.string(),
  title: z.string(),
});
export type MetricsScopeThread = z.infer<typeof MetricsScopeThreadSchema>;

export const MetricsProjectScopesResponseSchema = z.object({
  projectId: z.string(),
  channels: z.array(MetricsScopeChannelSchema),
  threads: z.array(MetricsScopeThreadSchema),
});
export type MetricsProjectScopesResponse = z.infer<typeof MetricsProjectScopesResponseSchema>;

export const MetricsFilterSchema = z.object({
  limit: z.number().int().min(1).max(500).default(100),
  provider: z.string().default(""),
  group: MetricsGroupSchema.default(""),
});
export type MetricsFilter = z.infer<typeof MetricsFilterSchema>;
