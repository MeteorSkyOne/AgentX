import type { ContextUsage, MessageMetrics, UserPreferences } from "@agentx/protocol";

export type MessageMetricsLike = MessageMetrics & {
  ttft_ms?: number;
  duration_ms?: number;
  startedAt?: number | string;
  completedAt?: number | string;
  started_at?: number | string;
  completed_at?: number | string;
};

export type ContextUsageLike = ContextUsage & {
  total_tokens?: number;
  context_window_tokens?: number;
  used_percent?: number;
};

export function messageMetricsParts(
  metrics: MessageMetricsLike | undefined,
  preferences: Pick<UserPreferences, "showTtft" | "showTps">,
): string[] {
  if (!metrics) return [];
  const parts: string[] = [];
  const ttftMs = pickFiniteNumber(metrics.ttftMs, metrics.ttft_ms);
  if (preferences.showTtft && ttftMs !== null) {
    parts.push(`TTFT ${formatMilliseconds(ttftMs)}`);
  }
  if (preferences.showTps && isFiniteNumber(metrics.tps)) {
    parts.push(`TPS ${formatTPS(metrics.tps)}`);
  }
  return parts;
}

export function contextUsageLabel(usage: ContextUsageLike | undefined): string | null {
  if (!usage) return null;
  const used = pickFiniteNumber(usage.totalTokens, usage.total_tokens);
  const rawWindow = pickFiniteNumber(usage.contextWindowTokens, usage.context_window_tokens);
  const windowTokens = rawWindow !== null && rawWindow > 0 ? rawWindow : null;
  let percent = pickFiniteNumber(usage.usedPercent, usage.used_percent);
  if (percent === null && used !== null && windowTokens !== null) {
    percent = (used / windowTokens) * 100;
  }
  if (used === null) {
    return percent === null ? null : `Context ${formatPercent(percent)}`;
  }
  const ratio =
    windowTokens === null
      ? formatTokenCount(used)
      : `${formatTokenCount(used)}/${formatTokenCount(windowTokens)}`;
  return percent === null ? `Context ${ratio}` : `Context ${ratio} (${formatPercent(percent)})`;
}

export function formatTokenCount(value: number): string {
  if (value >= 1_000_000) {
    return `${formatTrimmedNumber(Math.round((value / 1_000_000) * 10) / 10)}m`;
  }
  if (value >= 1000) {
    return `${Math.round(value / 1000)}k`;
  }
  return String(Math.round(value));
}

function formatPercent(value: number): string {
  return `${Math.round(Math.max(0, value))}%`;
}

export function messageWorkingLabel(metrics: MessageMetricsLike | undefined): string | null {
  if (!metrics) {
    return null;
  }
  const durationMs = pickFiniteNumber(metrics.durationMs, metrics.duration_ms);
  if (durationMs !== null) {
    return workingDurationLabel(durationMs);
  }
  const startedAt = metrics.startedAt ?? metrics.started_at;
  const completedAt = metrics.completedAt ?? metrics.completed_at;
  if (startedAt === undefined || completedAt === undefined) {
    return null;
  }
  return workingDurationBetween(startedAt, completedAt);
}

export function workingDurationBetween(
  startedAt: number | string | undefined,
  endedAt?: number | string | Date,
  now: number = Date.now(),
): string | null {
  if (startedAt === undefined) return null;
  const started = typeof startedAt === "number" ? startedAt : Date.parse(startedAt);
  const ended =
    endedAt === undefined
      ? now
      : endedAt instanceof Date
        ? endedAt.getTime()
        : typeof endedAt === "number"
          ? endedAt
          : Date.parse(endedAt);
  if (!Number.isFinite(started) || !Number.isFinite(ended)) return null;
  return workingDurationLabel(Math.max(0, ended - started));
}

export function workingDurationLabel(durationMs: number): string | null {
  if (!Number.isFinite(durationMs) || durationMs < 0) return null;
  return `Working ${formatDuration(durationMs)}`;
}

export function formatDuration(durationMs: number): string {
  const totalSeconds = durationMs / 1000;
  if (totalSeconds < 60) {
    const rounded =
      totalSeconds < 10 ? Math.round(totalSeconds * 10) / 10 : Math.round(totalSeconds);
    return `${formatTrimmedNumber(rounded)}s`;
  }

  const wholeSeconds = Math.floor(totalSeconds);
  const hours = Math.floor(wholeSeconds / 3600);
  const minutes = Math.floor((wholeSeconds % 3600) / 60);
  const seconds = wholeSeconds % 60;
  const parts: string[] = [];
  if (hours > 0) parts.push(`${hours}h`);
  if (minutes > 0 || hours > 0) parts.push(`${minutes}m`);
  parts.push(`${seconds}s`);
  return parts.join(" ");
}

export function formatMilliseconds(value: number): string {
  if (value >= 1000) {
    return `${(value / 1000).toFixed(value >= 10_000 ? 0 : 1)}s`;
  }
  return `${Math.round(value)}ms`;
}

export function formatTPS(value: number): string {
  if (value >= 100) return value.toFixed(0);
  if (value >= 10) return value.toFixed(1);
  return value.toFixed(2);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function pickFiniteNumber(...values: unknown[]): number | null {
  for (const value of values) {
    if (isFiniteNumber(value)) return value;
  }
  return null;
}

function formatTrimmedNumber(value: number): string {
  return Number.isInteger(value) ? String(value) : value.toFixed(1);
}
