import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { SqlitePluginDatabase, type V1PluginMigratorContext } from "@agentx/plugin-sdk";
import { METRICS_MIGRATIONS, metricsV1Migrator } from "../src/server/index.ts";

function makeCtx(
  tables: Record<string, Record<string, unknown>[]>,
  pluginDb: SqlitePluginDatabase,
  warnings: string[],
): V1PluginMigratorContext {
  return {
    tableExists: (name) => name in tables,
    readTable: (name) => tables[name] ?? [],
    pluginDb,
    parseTimestamp: (raw) => Date.parse(String(raw)),
    parseOptionalTimestamp: (raw) => (raw ? Date.parse(String(raw)) : null),
    warn: (msg) => warnings.push(msg),
  };
}

describe("metricsV1Migrator (RFC-002 TDD)", () => {
  test("migrates agent_run_metrics, normalizes providers, and preserves explicit zero vs NULL", () => {
    const sqlite = new Database(":memory:");
    const pluginDb = new SqlitePluginDatabase(sqlite);
    const warnings: string[] = [];

    try {
      const counts = metricsV1Migrator.migrate(
        makeCtx(
          {
            agent_run_metrics: [
              {
                run_id: "run_1",
                org_id: "org_1",
                project_id: "prj_1",
                channel_id: "chn_1",
                thread_id: "thr_1",
                conversation_type: "thread",
                conversation_id: "thr_1",
                message_id: "msg_1",
                response_message_id: "msg_2",
                agent_id: "agt_1",
                agent_name: "Claude",
                provider: "claude-persistent",
                model: "claude-sonnet-4-6",
                status: "completed",
                started_at: "2026-01-01T00:00:00Z",
                first_token_at: "2026-01-01T00:00:00.500Z",
                completed_at: "2026-01-01T00:00:02.000Z",
                ttft_ms: 500,
                duration_ms: 2000,
                tps: 40.5,
                input_tokens: 100,
                cached_input_tokens: 0,
                cache_creation_input_tokens: null,
                cache_read_input_tokens: 50,
                output_tokens: 80,
                reasoning_output_tokens: null,
                total_tokens: 180,
                cache_hit_rate: 0.5,
                total_cost_usd: 0,
                raw_usage_json: '{"input_tokens":100}',
                created_at: "2026-01-01T00:00:02.000Z",
              },
            ],
          },
          pluginDb,
          warnings,
        ),
      );

      expect(counts).toEqual({ runs: 1 });
      expect(warnings).toEqual([]);

      const sql = pluginDb.forPlugin("metrics");
      sql.migrate(METRICS_MIGRATIONS);

      const row = sql.get<Record<string, unknown>>(
        "SELECT provider, ttft_ms, total_tokens, total_cost_usd, reasoning_output_tokens, cached_input_tokens FROM p_metrics_runs WHERE run_id = ?",
        "run_1",
      );
      expect(row).toEqual({
        provider: "claude",
        ttft_ms: 500,
        total_tokens: 180,
        total_cost_usd: 0,
        reasoning_output_tokens: null,
        cached_input_tokens: 0,
      });
    } finally {
      sqlite.close();
    }
  });
});
