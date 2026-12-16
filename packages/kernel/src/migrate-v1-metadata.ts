type Metadata = Record<string, unknown>;

function asObject(value: unknown): Metadata | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Metadata)
    : undefined;
}

// Keep the original payload, including provider-specific keys. Never rewrite arbitrary tool input.
function addAliases(obj: Metadata, keys: string[]): void {
  for (const key of keys) {
    const value = obj[key];
    if (value == null) continue;
    const alias = key.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase());
    if (obj[alias] !== undefined) continue;
    if (key.endsWith("_at") && typeof value === "string") {
      const time = Date.parse(value);
      if (Number.isFinite(time)) obj[alias] = time;
    } else {
      obj[alias] = value;
    }
  }
}

/** Called only on freshly decoded message JSON, including previous imports. */
export function normalizeV1MessageMetadata(meta: Metadata): Metadata {
  const metrics = asObject(meta.metrics);
  if (metrics) {
    addAliases(metrics, [
      "ttft_ms",
      "duration_ms",
      "input_tokens",
      "output_tokens",
      "total_tokens",
      "cost_usd",
      "cache_hit_rate",
      "started_at",
      "completed_at",
      "run_id",
    ]);
    if (meta.runId === undefined && typeof metrics.runId === "string") meta.runId = metrics.runId;
  }
  const usage = asObject(meta.contextUsage ?? meta.context_usage);
  if (usage) {
    addAliases(usage, [
      "total_tokens",
      "context_window_tokens",
      "used_percent",
      "input_tokens",
      "cached_input_tokens",
      "output_tokens",
    ]);
    meta.contextUsage = usage;
  }
  const team = asObject(meta.team);
  if (team)
    addAliases(team, ["session_id", "root_message_id", "leader_agent_id", "source_message_id"]);
  const goal = asObject(meta.goal);
  if (goal) addAliases(goal, ["tokens_used", "token_budget", "time_used_seconds", "last_reason"]);
  if (Array.isArray(meta.process)) {
    for (const raw of meta.process) {
      const item = asObject(raw);
      if (item)
        addAliases(item, ["tool_name", "tool_call_id", "parent_tool_call_id", "created_at"]);
    }
  }
  return meta;
}
