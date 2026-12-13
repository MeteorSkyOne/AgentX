import type { AgentRunMetric, MetricsOverview, MetricsRunStatus } from "../schema.ts";

export interface OverviewRowDb {
  total_runs: number;
  completed_runs: number;
  failed_runs: number;
  canceled_runs: number;
  total_tokens: number | null;
  total_cost_usd: number | null;
  ttft_sum_ms: number | null;
  ttft_sample_count: number;
}

export interface MetricRowDb {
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
  ttft_sum_ms?: number | null;
  ttft_sample_count?: number;
}

export const OVERVIEW_SELECT = `
SELECT
  COUNT(*) AS total_runs,
  COALESCE(SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END), 0) AS completed_runs,
  COALESCE(SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END), 0) AS failed_runs,
  COALESCE(SUM(CASE WHEN status = 'canceled' THEN 1 ELSE 0 END), 0) AS canceled_runs,
  SUM(total_tokens) AS total_tokens,
  SUM(total_cost_usd) AS total_cost_usd,
  SUM(ttft_ms) AS ttft_sum_ms,
  COUNT(ttft_ms) AS ttft_sample_count
FROM p_metrics_runs
`;

export const RAW_SELECT = `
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

export function buildSummarySql(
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
  SUM(input_tokens) AS input_tokens,
  SUM(CASE
    WHEN cached_input_tokens IS NULL AND cache_read_input_tokens IS NULL THEN NULL
    WHEN COALESCE(cache_read_input_tokens, 0) > COALESCE(cached_input_tokens, 0)
      THEN COALESCE(cache_read_input_tokens, 0)
    ELSE COALESCE(cached_input_tokens, 0)
  END) AS cached_input_tokens,
  SUM(cache_creation_input_tokens) AS cache_creation_input_tokens,
  SUM(cache_read_input_tokens) AS cache_read_input_tokens,
  SUM(output_tokens) AS output_tokens,
  SUM(reasoning_output_tokens) AS reasoning_output_tokens,
  SUM(total_tokens) AS total_tokens,
  NULL AS cache_hit_rate,
  SUM(total_cost_usd) AS total_cost_usd,
  '' AS raw_usage_json,
  MAX(created_at) AS created_at,
  COUNT(*) AS run_count,
  SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) AS completed_runs,
  SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed_runs,
  SUM(CASE WHEN status = 'canceled' THEN 1 ELSE 0 END) AS canceled_runs,
  SUM(ttft_ms) AS ttft_sum_ms,
  COUNT(ttft_ms) AS ttft_sample_count
FROM p_metrics_runs
${whereAndGroup}
`;
}

export function mapMetricRow(row: MetricRowDb, group: "" | "agent"): AgentRunMetric {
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
    base.ttftSumMs = row.ttft_sum_ms ?? null;
    base.ttftSampleCount = row.ttft_sample_count ?? 0;
  }

  return base;
}

export function mapOverviewRow(row: OverviewRowDb | null): MetricsOverview {
  if (!row) {
    return {
      totalRuns: 0,
      completedRuns: 0,
      failedRuns: 0,
      canceledRuns: 0,
      totalTokens: null,
      totalCostUsd: null,
      ttftSumMs: null,
      ttftSampleCount: 0,
      avgTtftMs: null,
    };
  }
  const ttftSampleCount = row.ttft_sample_count ?? 0;
  const ttftSumMs = row.ttft_sum_ms ?? null;
  const avgTtftMs =
    ttftSampleCount > 0 && ttftSumMs !== null ? Math.round(ttftSumMs / ttftSampleCount) : null;
  return {
    totalRuns: row.total_runs ?? 0,
    completedRuns: row.completed_runs ?? 0,
    failedRuns: row.failed_runs ?? 0,
    canceledRuns: row.canceled_runs ?? 0,
    totalTokens: row.total_tokens ?? null,
    totalCostUsd: row.total_cost_usd ?? null,
    ttftSumMs,
    ttftSampleCount,
    avgTtftMs,
  };
}

function parseStatus(raw: string): MetricsRunStatus {
  if (raw === "completed" || raw === "failed" || raw === "canceled" || raw === "mixed") {
    return raw;
  }
  return "mixed";
}
