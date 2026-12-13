import type {
  Channel,
  ChatServiceContract,
  ConversationType,
  PluginSqlHandle,
  Project,
  Thread,
} from "@agentx/plugin-sdk";
import type { AgentRunMetric, MetricsFilter, MetricsRunStatus } from "../schema.ts";
import { normalizeMetricRow } from "./calculator.ts";

interface MetricRowDb {
  run_id: string;
  org_id: string;
  project_id: string;
  channel_id: string;
  thread_id: string;
  conversation_type: string;
  conversation_id: string;
  message_id: string;
  response_message_id: string;
  agent_id: string;
  agent_name: string;
  provider: string;
  model: string;
  status: string;
  started_at: number;
  first_token_at: number | null;
  completed_at: number | null;
  ttft_ms: number | null;
  duration_ms: number | null;
  tps: number | null;
  input_tokens: number | null;
  cached_input_tokens: number | null;
  cache_creation_input_tokens: number | null;
  cache_read_input_tokens: number | null;
  output_tokens: number | null;
  reasoning_output_tokens: number | null;
  total_tokens: number | null;
  cache_hit_rate: number | null;
  total_cost_usd: number | null;
  raw_usage_json: string;
  created_at: number;
  run_count?: number;
  completed_runs?: number;
  failed_runs?: number;
  canceled_runs?: number;
}

const RAW_SELECT = `
SELECT run_id, org_id, project_id, channel_id, thread_id, conversation_type, conversation_id,
  message_id, response_message_id, agent_id, agent_name, provider, model, status,
  started_at, first_token_at, completed_at, ttft_ms, duration_ms, tps,
  input_tokens, cached_input_tokens, cache_creation_input_tokens, cache_read_input_tokens,
  output_tokens, reasoning_output_tokens, total_tokens, cache_hit_rate, total_cost_usd,
  raw_usage_json, created_at
FROM p_metrics_runs
`;

const GENERATION_SECONDS_EXPR = `
CASE
  WHEN COALESCE(output_tokens, 0) <= 0 THEN 0
  WHEN tps IS NOT NULL AND tps > 0 THEN CAST(output_tokens AS REAL) / tps
  WHEN duration_ms IS NULL THEN 0
  WHEN ttft_ms IS NOT NULL AND duration_ms - ttft_ms >= 250 THEN (duration_ms - ttft_ms) / 1000.0
  ELSE duration_ms / 1000.0
END
`;

function buildSummarySql(
  projectExpr: string,
  channelExpr: string,
  threadExpr: string,
  conversationTypeExpr: string,
  conversationIdExpr: string,
  whereAndGroup: string,
): string {
  return `
SELECT '' AS run_id, org_id,
  ${projectExpr} AS project_id,
  ${channelExpr} AS channel_id,
  ${threadExpr} AS thread_id,
  ${conversationTypeExpr} AS conversation_type,
  ${conversationIdExpr} AS conversation_id,
  '' AS message_id, '' AS response_message_id, agent_id,
  COALESCE(NULLIF(MAX(agent_name), ''), agent_id) AS agent_name,
  provider,
  CASE
    WHEN COUNT(DISTINCT COALESCE(NULLIF(model, ''), 'default')) <= 1
      THEN COALESCE(NULLIF(MAX(model), ''), 'default')
    ELSE 'mixed'
  END AS model,
  CASE
    WHEN SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) = 0
      AND SUM(CASE WHEN status = 'canceled' THEN 1 ELSE 0 END) = 0 THEN 'completed'
    WHEN SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) = 0
      AND SUM(CASE WHEN status = 'canceled' THEN 1 ELSE 0 END) = 0 THEN 'failed'
    WHEN SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) = 0
      AND SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) = 0 THEN 'canceled'
    ELSE 'mixed'
  END AS status,
  MAX(started_at) AS started_at,
  NULL AS first_token_at,
  MAX(completed_at) AS completed_at,
  CAST(ROUND(AVG(ttft_ms)) AS INTEGER) AS ttft_ms,
  CAST(ROUND(AVG(duration_ms)) AS INTEGER) AS duration_ms,
  CASE
    WHEN SUM(CASE WHEN (${GENERATION_SECONDS_EXPR}) > 0 THEN COALESCE(output_tokens, 0) ELSE 0 END) > 0
      AND SUM(${GENERATION_SECONDS_EXPR}) > 0
      THEN SUM(CASE WHEN (${GENERATION_SECONDS_EXPR}) > 0 THEN COALESCE(output_tokens, 0) ELSE 0 END)
        / SUM(${GENERATION_SECONDS_EXPR})
    ELSE NULL
  END AS tps,
  NULLIF(SUM(COALESCE(input_tokens, 0)), 0) AS input_tokens,
  NULLIF(SUM(CASE
    WHEN COALESCE(cache_read_input_tokens, 0) > COALESCE(cached_input_tokens, 0)
      THEN COALESCE(cache_read_input_tokens, 0)
    ELSE COALESCE(cached_input_tokens, 0)
  END), 0) AS cached_input_tokens,
  NULLIF(SUM(COALESCE(cache_creation_input_tokens, 0)), 0) AS cache_creation_input_tokens,
  NULLIF(SUM(COALESCE(cache_read_input_tokens, 0)), 0) AS cache_read_input_tokens,
  NULLIF(SUM(COALESCE(output_tokens, 0)), 0) AS output_tokens,
  NULLIF(SUM(COALESCE(reasoning_output_tokens, 0)), 0) AS reasoning_output_tokens,
  NULLIF(SUM(COALESCE(total_tokens, 0)), 0) AS total_tokens,
  NULL AS cache_hit_rate,
  NULLIF(SUM(COALESCE(total_cost_usd, 0)), 0) AS total_cost_usd,
  '' AS raw_usage_json,
  MAX(created_at) AS created_at,
  COUNT(*) AS run_count,
  SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) AS completed_runs,
  SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed_runs,
  SUM(CASE WHEN status = 'canceled' THEN 1 ELSE 0 END) AS canceled_runs
FROM p_metrics_runs
${whereAndGroup}
`;
}

export class MetricsStore {
  private readonly sql: PluginSqlHandle;
  private readonly chat: ChatServiceContract;

  constructor(sql: PluginSqlHandle, chat: ChatServiceContract) {
    this.sql = sql;
    this.chat = chat;
  }

  get isClosed(): boolean {
    return this.sql.isClosed;
  }

  getByRunId(runId: string): AgentRunMetric | null {
    if (this.sql.isClosed) return null;
    const row = this.sql.get<MetricRowDb>(`${RAW_SELECT} WHERE run_id = ?`, runId);
    return row ? normalizeMetricRow(mapRow(row, "")) : null;
  }

  recordRun(metric: AgentRunMetric): void {
    if (this.sql.isClosed) return;
    this.sql.run(
      `INSERT INTO p_metrics_runs (
        run_id, org_id, project_id, channel_id, thread_id, conversation_type, conversation_id,
        message_id, response_message_id, agent_id, agent_name, provider, model, status,
        started_at, first_token_at, completed_at, ttft_ms, duration_ms, tps,
        input_tokens, cached_input_tokens, cache_creation_input_tokens, cache_read_input_tokens,
        output_tokens, reasoning_output_tokens, total_tokens, cache_hit_rate, total_cost_usd,
        raw_usage_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(run_id) DO UPDATE SET
        project_id = CASE WHEN excluded.project_id != '' THEN excluded.project_id ELSE p_metrics_runs.project_id END,
        channel_id = CASE WHEN excluded.channel_id != '' THEN excluded.channel_id ELSE p_metrics_runs.channel_id END,
        thread_id = CASE WHEN excluded.thread_id != '' THEN excluded.thread_id ELSE p_metrics_runs.thread_id END,
        message_id = CASE WHEN excluded.message_id != '' THEN excluded.message_id ELSE p_metrics_runs.message_id END,
        response_message_id = CASE WHEN excluded.response_message_id != '' THEN excluded.response_message_id ELSE p_metrics_runs.response_message_id END,
        agent_name = CASE WHEN excluded.agent_name != '' THEN excluded.agent_name ELSE p_metrics_runs.agent_name END,
        model = CASE WHEN excluded.model != '' THEN excluded.model ELSE p_metrics_runs.model END,
        status = excluded.status,
        started_at = CASE WHEN p_metrics_runs.duration_ms IS NOT NULL AND excluded.duration_ms IS NULL THEN p_metrics_runs.started_at ELSE excluded.started_at END,
        first_token_at = COALESCE(excluded.first_token_at, p_metrics_runs.first_token_at),
        completed_at = CASE WHEN p_metrics_runs.duration_ms IS NOT NULL AND excluded.duration_ms IS NULL THEN p_metrics_runs.completed_at ELSE COALESCE(excluded.completed_at, p_metrics_runs.completed_at) END,
        ttft_ms = COALESCE(excluded.ttft_ms, p_metrics_runs.ttft_ms),
        duration_ms = COALESCE(excluded.duration_ms, p_metrics_runs.duration_ms),
        tps = COALESCE(excluded.tps, p_metrics_runs.tps),
        input_tokens = COALESCE(excluded.input_tokens, p_metrics_runs.input_tokens),
        cached_input_tokens = COALESCE(excluded.cached_input_tokens, p_metrics_runs.cached_input_tokens),
        cache_creation_input_tokens = COALESCE(excluded.cache_creation_input_tokens, p_metrics_runs.cache_creation_input_tokens),
        cache_read_input_tokens = COALESCE(excluded.cache_read_input_tokens, p_metrics_runs.cache_read_input_tokens),
        output_tokens = COALESCE(excluded.output_tokens, p_metrics_runs.output_tokens),
        reasoning_output_tokens = COALESCE(excluded.reasoning_output_tokens, p_metrics_runs.reasoning_output_tokens),
        total_tokens = COALESCE(excluded.total_tokens, p_metrics_runs.total_tokens),
        cache_hit_rate = COALESCE(excluded.cache_hit_rate, p_metrics_runs.cache_hit_rate),
        total_cost_usd = COALESCE(excluded.total_cost_usd, p_metrics_runs.total_cost_usd),
        raw_usage_json = CASE WHEN excluded.raw_usage_json != '' THEN excluded.raw_usage_json ELSE p_metrics_runs.raw_usage_json END,
        created_at = p_metrics_runs.created_at`,
      metric.runId,
      metric.orgId,
      metric.projectId,
      metric.channelId,
      metric.threadId,
      metric.conversationType,
      metric.conversationId,
      metric.messageId,
      metric.responseMessageId,
      metric.agentId,
      metric.agentName,
      metric.provider,
      metric.model,
      metric.status,
      metric.startedAt,
      metric.firstTokenAt,
      metric.completedAt,
      metric.ttftMs,
      metric.durationMs,
      metric.tps,
      metric.inputTokens,
      metric.cachedInputTokens,
      metric.cacheCreationInputTokens,
      metric.cacheReadInputTokens,
      metric.outputTokens,
      metric.reasoningOutputTokens,
      metric.totalTokens,
      metric.cacheHitRate,
      metric.totalCostUsd,
      metric.rawUsageJson,
      metric.createdAt,
    );
  }

  listByProject(orgId: string, projectId: string, filter: MetricsFilter): AgentRunMetric[] {
    const rows =
      filter.group === "agent"
        ? this.sql.all<MetricRowDb>(
            buildSummarySql(
              "project_id",
              "''",
              "''",
              "''",
              "project_id",
              `WHERE org_id = ? AND project_id = ? AND (? = '' OR provider = ?)
               GROUP BY org_id, project_id, agent_id, provider
               ORDER BY MAX(started_at) DESC, agent_id ASC
               LIMIT ?`,
            ),
            orgId,
            projectId,
            filter.provider,
            filter.provider,
            filter.limit,
          )
        : this.sql.all<MetricRowDb>(
            `${RAW_SELECT}
             WHERE org_id = ? AND project_id = ? AND (? = '' OR provider = ?)
             ORDER BY started_at DESC, created_at DESC, run_id DESC
             LIMIT ?`,
            orgId,
            projectId,
            filter.provider,
            filter.provider,
            filter.limit,
          );
    return this.hydrateScopes(rows.map((row) => normalizeMetricRow(mapRow(row, filter.group))));
  }

  listByChannel(orgId: string, channelId: string, filter: MetricsFilter): AgentRunMetric[] {
    const rows =
      filter.group === "agent"
        ? this.sql.all<MetricRowDb>(
            buildSummarySql(
              "project_id",
              "channel_id",
              "''",
              "''",
              "channel_id",
              `WHERE org_id = ? AND channel_id = ? AND (? = '' OR provider = ?)
               GROUP BY org_id, project_id, channel_id, agent_id, provider
               ORDER BY MAX(started_at) DESC, agent_id ASC
               LIMIT ?`,
            ),
            orgId,
            channelId,
            filter.provider,
            filter.provider,
            filter.limit,
          )
        : this.sql.all<MetricRowDb>(
            `${RAW_SELECT}
             WHERE org_id = ? AND channel_id = ? AND (? = '' OR provider = ?)
             ORDER BY started_at DESC, created_at DESC, run_id DESC
             LIMIT ?`,
            orgId,
            channelId,
            filter.provider,
            filter.provider,
            filter.limit,
          );
    return this.hydrateScopes(rows.map((row) => normalizeMetricRow(mapRow(row, filter.group))));
  }

  listByConversation(
    orgId: string,
    conversationType: ConversationType,
    conversationId: string,
    filter: MetricsFilter,
  ): AgentRunMetric[] {
    const rows =
      filter.group === "agent"
        ? this.sql.all<MetricRowDb>(
            buildSummarySql(
              "project_id",
              "channel_id",
              "thread_id",
              "conversation_type",
              "conversation_id",
              `WHERE org_id = ? AND conversation_type = ? AND conversation_id = ? AND (? = '' OR provider = ?)
               GROUP BY org_id, project_id, channel_id, thread_id, conversation_type, conversation_id, agent_id, provider
               ORDER BY MAX(started_at) DESC, agent_id ASC
               LIMIT ?`,
            ),
            orgId,
            conversationType,
            conversationId,
            filter.provider,
            filter.provider,
            filter.limit,
          )
        : this.sql.all<MetricRowDb>(
            `${RAW_SELECT}
             WHERE org_id = ? AND conversation_type = ? AND conversation_id = ? AND (? = '' OR provider = ?)
             ORDER BY started_at DESC, created_at DESC, run_id DESC
             LIMIT ?`,
            orgId,
            conversationType,
            conversationId,
            filter.provider,
            filter.provider,
            filter.limit,
          );
    return this.hydrateScopes(rows.map((row) => normalizeMetricRow(mapRow(row, filter.group))));
  }

  private hydrateScopes(metrics: AgentRunMetric[]): AgentRunMetric[] {
    if (metrics.length === 0) return metrics;
    const projectCache = new Map<string, Project | null>();
    const channelCache = new Map<string, Channel | null>();
    const threadCache = new Map<string, Thread | null>();

    return metrics.map((item) => {
      let projectName = item.projectName;
      let channelName = item.channelName;
      let threadTitle = item.threadTitle;

      if (item.projectId) {
        if (!projectCache.has(item.projectId)) {
          projectCache.set(item.projectId, this.chat.getProject(item.projectId));
        }
        const project = projectCache.get(item.projectId);
        if (project) projectName = project.name;
      }

      if (item.channelId) {
        if (!channelCache.has(item.channelId)) {
          channelCache.set(item.channelId, this.chat.getChannel(item.channelId));
        }
        const channel = channelCache.get(item.channelId);
        if (channel) channelName = channel.name;
      }

      if (item.threadId) {
        if (!threadCache.has(item.threadId)) {
          threadCache.set(item.threadId, this.chat.getThread(item.threadId));
        }
        const thread = threadCache.get(item.threadId);
        if (thread) threadTitle = thread.title;
      }

      return {
        ...item,
        ...(projectName !== undefined ? { projectName } : {}),
        ...(channelName !== undefined ? { channelName } : {}),
        ...(threadTitle !== undefined ? { threadTitle } : {}),
      };
    });
  }
}

function mapRow(row: MetricRowDb, group: "" | "agent"): AgentRunMetric {
  const status = parseStatus(row.status);
  const convType =
    row.conversation_type === "channel" || row.conversation_type === "thread"
      ? row.conversation_type
      : "";

  const base: AgentRunMetric = {
    runId: row.run_id,
    orgId: row.org_id,
    projectId: row.project_id,
    channelId: row.channel_id,
    threadId: row.thread_id,
    conversationType: convType,
    conversationId: row.conversation_id,
    messageId: row.message_id,
    responseMessageId: row.response_message_id,
    agentId: row.agent_id,
    agentName: row.agent_name,
    provider: row.provider,
    model: row.model,
    status,
    startedAt: row.started_at,
    firstTokenAt: row.first_token_at,
    completedAt: row.completed_at,
    ttftMs: row.ttft_ms,
    durationMs: row.duration_ms,
    tps: row.tps,
    inputTokens: row.input_tokens,
    cachedInputTokens: row.cached_input_tokens,
    cacheCreationInputTokens: row.cache_creation_input_tokens,
    cacheReadInputTokens: row.cache_read_input_tokens,
    outputTokens: row.output_tokens,
    reasoningOutputTokens: row.reasoning_output_tokens,
    totalTokens: row.total_tokens,
    cacheHitRate: row.cache_hit_rate,
    totalCostUsd: row.total_cost_usd,
    rawUsageJson: row.raw_usage_json,
    createdAt: row.created_at,
  };

  if (group === "agent") {
    base.runCount = row.run_count ?? 0;
    base.completedRuns = row.completed_runs ?? 0;
    base.failedRuns = row.failed_runs ?? 0;
    base.canceledRuns = row.canceled_runs ?? 0;
  }

  return base;
}

function parseStatus(raw: string): MetricsRunStatus {
  if (raw === "completed" || raw === "failed" || raw === "canceled" || raw === "mixed") {
    return raw;
  }
  return "mixed";
}
