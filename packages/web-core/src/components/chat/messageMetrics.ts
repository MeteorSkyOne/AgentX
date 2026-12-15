import type { ContextUsage, MessageMetrics, UserPreferences } from "@agentx/protocol";

export function messageMetricsParts(
  metrics: MessageMetrics | undefined,
  preferences: Pick<UserPreferences, "showTtft" | "showTps">,
): string[] {
  if (!metrics) return [];
  const parts: string[] = [];
  if (preferences.showTtft && isFiniteNumber(metrics.ttftMs)) {
    parts.push(`TTFT ${formatMilliseconds(metrics.ttftMs)}`);
  }
  if (preferences.showTps && isFiniteNumber(metrics.tps)) {
    parts.push(`TPS ${formatTPS(metrics.tps)}`);
  }
  return parts;
}

export function contextUsageLabel(usage: ContextUsage | undefined): string | null {
  if (!usage) return null;
  const used = isFiniteNumber(usage.totalTokens) ? usage.totalTokens : null;
  const windowTokens =
    isFiniteNumber(usage.contextWindowTokens) && usage.contextWindowTokens > 0
      ? usage.contextWindowTokens
      : null;
  let percent = isFiniteNumber(usage.usedPercent) ? usage.usedPercent : null;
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

export function messageWorkingLabel(metrics: MessageMetrics | undefined): string | null {
  if (!metrics || !isFiniteNumber(metrics.durationMs)) {
    return null;
  }
  return workingDurationLabel(metrics.durationMs);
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

function formatTrimmedNumber(value: number): string {
  return Number.isInteger(value) ? String(value) : value.toFixed(1);
}
