import type { PluginSqlMigration } from "@agentx/plugin-sdk";

export const METRICS_MIGRATIONS: readonly PluginSqlMigration[] = [
  {
    version: 1,
    name: "create_p_metrics_runs",
    upSql: `
CREATE TABLE IF NOT EXISTS p_metrics_runs (
  run_id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  project_id TEXT NOT NULL DEFAULT '',
  channel_id TEXT NOT NULL DEFAULT '',
  thread_id TEXT NOT NULL DEFAULT '',
  conversation_type TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  message_id TEXT NOT NULL DEFAULT '',
  response_message_id TEXT NOT NULL DEFAULT '',
  agent_id TEXT NOT NULL,
  agent_name TEXT NOT NULL DEFAULT '',
  provider TEXT NOT NULL,
  model TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  first_token_at INTEGER,
  completed_at INTEGER,
  ttft_ms INTEGER,
  duration_ms INTEGER,
  tps REAL,
  input_tokens INTEGER,
  cached_input_tokens INTEGER,
  cache_creation_input_tokens INTEGER,
  cache_read_input_tokens INTEGER,
  output_tokens INTEGER,
  reasoning_output_tokens INTEGER,
  total_tokens INTEGER,
  cache_hit_rate REAL,
  total_cost_usd REAL,
  raw_usage_json TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS p_metrics_runs_org_project_idx
  ON p_metrics_runs(org_id, project_id, started_at DESC);

CREATE INDEX IF NOT EXISTS p_metrics_runs_org_channel_idx
  ON p_metrics_runs(org_id, channel_id, started_at DESC);

CREATE INDEX IF NOT EXISTS p_metrics_runs_org_conv_idx
  ON p_metrics_runs(org_id, conversation_type, conversation_id, started_at DESC);

CREATE INDEX IF NOT EXISTS p_metrics_runs_provider_idx
  ON p_metrics_runs(provider, started_at DESC);
`,
  },
];
