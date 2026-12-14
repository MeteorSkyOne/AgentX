import type { V1PluginMigrator } from "@agentx/plugin-sdk";
import { METRICS_PLUGIN_ID } from "../schema.ts";
import { normalizeProvider } from "./calculator.ts";
import { METRICS_MIGRATIONS } from "./migrations.ts";

function optInt(raw: unknown): number | null {
  if (raw === null || raw === undefined || raw === "") return null;
  const n = Number(raw);
  return Number.isFinite(n) ? Math.trunc(n) : null;
}

function optNum(raw: unknown): number | null {
  if (raw === null || raw === undefined || raw === "") return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

export const metricsV1Migrator: V1PluginMigrator = {
  pluginId: METRICS_PLUGIN_ID,
  sourceTables: ["agent_run_metrics"],
  migrate(ctx) {
    const sql = ctx.pluginDb.forPlugin(METRICS_PLUGIN_ID);
    sql.migrate(METRICS_MIGRATIONS);

    const rows = ctx.readTable("agent_run_metrics");
    for (const r of rows) {
      const runId = String(r.run_id);
      const startedAt = ctx.parseTimestamp(r.started_at, `agent_run_metrics:${runId}.started_at`);
      const createdAt = ctx.parseTimestamp(
        r.created_at ?? r.started_at,
        `agent_run_metrics:${runId}.created_at`,
      );
      sql.run(
        `INSERT INTO p_metrics_runs (
          run_id, org_id, project_id, channel_id, thread_id,
          conversation_type, conversation_id, message_id, response_message_id,
          agent_id, agent_name, provider, model, status,
          started_at, first_token_at, completed_at, ttft_ms, duration_ms, tps,
          input_tokens, cached_input_tokens, cache_creation_input_tokens, cache_read_input_tokens,
          output_tokens, reasoning_output_tokens, total_tokens,
          cache_hit_rate, total_cost_usd, raw_usage_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        runId,
        String(r.org_id),
        String(r.project_id ?? ""),
        String(r.channel_id ?? ""),
        String(r.thread_id ?? ""),
        String(r.conversation_type ?? ""),
        String(r.conversation_id ?? ""),
        String(r.message_id ?? ""),
        String(r.response_message_id ?? ""),
        String(r.agent_id),
        String(r.agent_name ?? ""),
        normalizeProvider(String(r.provider ?? "")),
        String(r.model ?? ""),
        String(r.status ?? "completed"),
        startedAt,
        ctx.parseOptionalTimestamp(r.first_token_at, `agent_run_metrics:${runId}.first_token_at`),
        ctx.parseOptionalTimestamp(r.completed_at, `agent_run_metrics:${runId}.completed_at`),
        optInt(r.ttft_ms),
        optInt(r.duration_ms),
        optNum(r.tps),
        optInt(r.input_tokens),
        optInt(r.cached_input_tokens),
        optInt(r.cache_creation_input_tokens),
        optInt(r.cache_read_input_tokens),
        optInt(r.output_tokens),
        optInt(r.reasoning_output_tokens),
        optInt(r.total_tokens),
        optNum(r.cache_hit_rate),
        optNum(r.total_cost_usd),
        String(r.raw_usage_json ?? ""),
        createdAt,
      );
    }

    return { runs: rows.length };
  },
};
