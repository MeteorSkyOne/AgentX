import type {
  Channel,
  ChatServiceContract,
  ConversationType,
  PluginSqlHandle,
  Project,
  Thread,
} from "@agentx/plugin-sdk";
import type { AgentRunMetric, MetricsFilter, MetricsOverview } from "../schema.ts";
import { normalizeMetricRow } from "./calculator.ts";
import {
  buildSummarySql,
  type MetricRowDb,
  mapMetricRow,
  mapOverviewRow,
  OVERVIEW_SELECT,
  type OverviewRowDb,
  RAW_SELECT,
} from "./store-sql.ts";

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
    return row ? normalizeMetricRow(mapMetricRow(row, "")) : null;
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
    return this.hydrateScopes(
      rows.map((row) => normalizeMetricRow(mapMetricRow(row, filter.group))),
    );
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
    return this.hydrateScopes(
      rows.map((row) => normalizeMetricRow(mapMetricRow(row, filter.group))),
    );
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
    return this.hydrateScopes(
      rows.map((row) => normalizeMetricRow(mapMetricRow(row, filter.group))),
    );
  }

  overviewByProject(orgId: string, projectId: string, provider: string): MetricsOverview {
    const row = this.sql.get<OverviewRowDb>(
      `${OVERVIEW_SELECT} WHERE org_id = ? AND project_id = ? AND (? = '' OR provider = ?)`,
      orgId,
      projectId,
      provider,
      provider,
    );
    return mapOverviewRow(row);
  }

  overviewByChannel(orgId: string, channelId: string, provider: string): MetricsOverview {
    const row = this.sql.get<OverviewRowDb>(
      `${OVERVIEW_SELECT} WHERE org_id = ? AND channel_id = ? AND (? = '' OR provider = ?)`,
      orgId,
      channelId,
      provider,
      provider,
    );
    return mapOverviewRow(row);
  }

  overviewByConversation(
    orgId: string,
    conversationType: ConversationType,
    conversationId: string,
    provider: string,
  ): MetricsOverview {
    const row = this.sql.get<OverviewRowDb>(
      `${OVERVIEW_SELECT} WHERE org_id = ? AND conversation_type = ? AND conversation_id = ? AND (? = '' OR provider = ?)`,
      orgId,
      conversationType,
      conversationId,
      provider,
      provider,
    );
    return mapOverviewRow(row);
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
