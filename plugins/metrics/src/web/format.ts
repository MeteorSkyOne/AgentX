import type { AgentRunMetric } from "../schema.ts";

export function formatMilliseconds(value: number | null | undefined): string {
  if (typeof value !== "number" || !Number.isFinite(value)) return "—";
  if (value >= 1000) {
    return `${(value / 1000).toFixed(value >= 10_000 ? 0 : 1)}s`;
  }
  return `${Math.round(value)}ms`;
}

export function formatTPS(value: number | null | undefined): string {
  if (typeof value !== "number" || !Number.isFinite(value)) return "—";
  if (value >= 100) return `${value.toFixed(0)} tok/s`;
  if (value >= 10) return `${value.toFixed(1)} tok/s`;
  return `${value.toFixed(2)} tok/s`;
}

export function formatInteger(value: number | null | undefined): string {
  if (typeof value !== "number" || !Number.isFinite(value)) return "—";
  return Math.round(value).toLocaleString("en-US");
}

export function formatPercent(value: number | null | undefined): string {
  if (typeof value !== "number" || !Number.isFinite(value)) return "—";
  return `${(value * 100).toFixed(1)}%`;
}

export function formatCost(value: number | null | undefined): string {
  if (typeof value !== "number" || !Number.isFinite(value)) return "—";
  if (value > 0 && value < 0.0001) return "<$0.0001";
  return `$${value.toFixed(4)}`;
}

export function formatTimestamp(ms: number | null | undefined): string {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms <= 0) return "—";
  try {
    return new Date(ms).toLocaleString();
  } catch {
    return "—";
  }
}

export function providerLabel(provider: string): string {
  switch (provider) {
    case "claude":
      return "Claude Code";
    case "codex":
      return "Codex";
    case "pi":
      return "Pi";
    case "agy":
      return "Antigravity";
    case "fake":
      return "Fake";
    default:
      return provider || "Unknown";
  }
}

export function scopeLabel(row: AgentRunMetric): string {
  if (row.threadId) {
    return row.threadTitle ? `Thread: ${row.threadTitle}` : `Thread ${shortId(row.threadId)}`;
  }
  if (row.channelId) {
    return row.channelName ? `#${row.channelName}` : `Channel ${shortId(row.channelId)}`;
  }
  if (row.projectId) {
    return row.projectName || `Project ${shortId(row.projectId)}`;
  }
  return "—";
}

export function shortId(id: string): string {
  return id.length <= 12 ? id : `${id.slice(0, 10)}…`;
}

export interface MetricsOverviewStats {
  totalRuns: number;
  totalTokens: number | null;
  totalCostUsd: number | null;
  avgTtftMs: number | null;
}

export function computeOverviewStats(
  rows: readonly AgentRunMetric[],
  grouped: boolean,
): MetricsOverviewStats {
  let totalRuns = 0;
  let totalTokens = 0;
  let hasTokens = false;
  let totalCostUsd = 0;
  let hasCost = false;
  let ttftSum = 0;
  let ttftCount = 0;

  for (const row of rows) {
    totalRuns += grouped ? (row.runCount ?? 1) : 1;
    if (typeof row.totalTokens === "number" && Number.isFinite(row.totalTokens)) {
      totalTokens += row.totalTokens;
      hasTokens = true;
    }
    if (typeof row.totalCostUsd === "number" && Number.isFinite(row.totalCostUsd)) {
      totalCostUsd += row.totalCostUsd;
      hasCost = true;
    }
    if (grouped && typeof row.ttftSampleCount === "number") {
      if (
        row.ttftSampleCount > 0 &&
        typeof row.ttftSumMs === "number" &&
        Number.isFinite(row.ttftSumMs)
      ) {
        ttftSum += row.ttftSumMs;
        ttftCount += row.ttftSampleCount;
      }
    } else if (typeof row.ttftMs === "number" && Number.isFinite(row.ttftMs)) {
      ttftSum += row.ttftMs;
      ttftCount += 1;
    }
  }

  return {
    totalRuns,
    totalTokens: hasTokens ? totalTokens : null,
    totalCostUsd: hasCost ? totalCostUsd : null,
    avgTtftMs: ttftCount > 0 ? Math.round(ttftSum / ttftCount) : null,
  };
}
