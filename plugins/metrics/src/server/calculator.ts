import type { ConversationType, RuntimeUsage } from "@agentx/protocol";
import type { AgentRunMetric } from "../schema.ts";

const MAX_RAW_USAGE_BYTES = 65_536;

export function normalizeProvider(kind: string): string {
  const trimmed = kind.trim();
  switch (trimmed) {
    case "":
    case "fake":
      return "fake";
    case "claude":
    case "claude-persistent":
      return "claude";
    case "codex":
    case "codex-persistent":
      return "codex";
    default:
      return trimmed;
  }
}

export function computeMetricCacheHitRate(input: {
  inputTokens: number | null;
  cachedInputTokens: number | null;
  cacheCreationInputTokens: number | null;
  cacheReadInputTokens: number | null;
}): number | null {
  const inputTok = Math.max(0, input.inputTokens ?? 0);
  const cacheCreation = Math.max(0, input.cacheCreationInputTokens ?? 0);
  const cacheRead = Math.max(0, input.cacheReadInputTokens ?? 0);
  const cached = Math.max(Math.max(0, input.cachedInputTokens ?? 0), cacheRead);
  if (cached <= 0) return null;

  let denominator = inputTok;
  if (cacheRead > 0 || cacheCreation > 0) {
    denominator = inputTok + cacheCreation + cacheRead;
  } else if (cached > inputTok) {
    denominator = inputTok + cached;
  }
  if (denominator <= 0) return null;

  return clampUnit(cached / denominator);
}

export function computeMetricTpsSeconds(
  startedAt: number,
  completedAt: number,
  firstTokenAt: number | null,
): number {
  const totalSeconds = Math.max(0, (completedAt - startedAt) / 1000);
  if (firstTokenAt === null) {
    return totalSeconds;
  }
  const observedSeconds = Math.max(0, (completedAt - firstTokenAt) / 1000);
  if (observedSeconds < 0.25 && totalSeconds > observedSeconds) {
    return totalSeconds;
  }
  return observedSeconds;
}

export function computeMetricGenerationSeconds(params: {
  startedAt: number;
  completedAt: number;
  firstTokenAt: number | null;
  observedGenerationMs?: number;
  usage?: RuntimeUsage;
  missedStart?: boolean;
}): number {
  const { startedAt, completedAt, firstTokenAt, observedGenerationMs, usage, missedStart } = params;
  if (
    usage?.generationDurationMs !== undefined &&
    Number.isFinite(usage.generationDurationMs) &&
    usage.generationDurationMs > 0
  ) {
    return usage.generationDurationMs / 1000;
  }
  if (
    usage?.durationApiMs !== undefined &&
    Number.isFinite(usage.durationApiMs) &&
    usage.durationApiMs > 0
  ) {
    return usage.durationApiMs / 1000;
  }
  if (
    !missedStart &&
    observedGenerationMs !== undefined &&
    Number.isFinite(observedGenerationMs) &&
    observedGenerationMs > 0
  ) {
    return observedGenerationMs / 1000;
  }
  if (missedStart) {
    if (
      usage?.durationMs !== undefined &&
      Number.isFinite(usage.durationMs) &&
      usage.durationMs > 0
    ) {
      return usage.durationMs / 1000;
    }
    return 0;
  }
  return computeMetricTpsSeconds(startedAt, completedAt, firstTokenAt);
}

export function serializeRawUsage(raw: unknown): string {
  if (raw === undefined || raw === null) return "";
  try {
    const encoded = JSON.stringify(raw);
    if (!encoded) return "";
    const byteLength = Buffer.byteLength(encoded, "utf8");
    if (byteLength > MAX_RAW_USAGE_BYTES) {
      return JSON.stringify({ truncated: true, bytes: byteLength });
    }
    return encoded;
  } catch {
    return "";
  }
}

export function extractRuntimeUsage(raw: unknown): RuntimeUsage | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return undefined;
  }
  const rec = raw as Record<string, unknown>;
  const out: RuntimeUsage = {};
  let hasField = false;

  const model = typeof rec.model === "string" ? rec.model.trim() : "";
  if (model) {
    out.model = model;
    hasField = true;
  }

  const readNonNegInt = (value: unknown): number | undefined => {
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return undefined;
    return Math.round(value);
  };
  const readNonNegNum = (value: unknown): number | undefined => {
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return undefined;
    return value;
  };

  const intFields = [
    "inputTokens",
    "cachedInputTokens",
    "cacheCreationInputTokens",
    "cacheReadInputTokens",
    "outputTokens",
    "reasoningOutputTokens",
    "totalTokens",
    "firstTokenAt",
  ] as const;

  for (const key of intFields) {
    const val = readNonNegInt(rec[key]);
    if (val !== undefined) {
      out[key] = val;
      hasField = true;
    }
  }

  const numFields = [
    "totalCostUsd",
    "durationMs",
    "durationApiMs",
    "generationDurationMs",
  ] as const;
  for (const key of numFields) {
    const val = readNonNegNum(rec[key]);
    if (val !== undefined) {
      out[key] = val;
      hasField = true;
    }
  }

  if (rec.raw !== undefined && rec.raw !== null) {
    out.raw = rec.raw;
    hasField = true;
  }

  return hasField ? out : undefined;
}

export interface BuildRunMetricInput {
  runId: string;
  orgId: string;
  projectId: string;
  channelId: string;
  threadId: string;
  conversationType: ConversationType;
  conversationId: string;
  messageId: string;
  responseMessageId: string;
  agentId: string;
  agentName: string;
  provider: string;
  agentModel: string;
  status: "completed" | "failed" | "canceled";
  startedAt: number;
  firstTokenAt: number | null;
  completedAt: number;
  createdAt: number;
  observedGenerationMs?: number;
  usage?: RuntimeUsage;
  missedStart?: boolean;
}

export function buildRunMetricRecord(input: BuildRunMetricInput): AgentRunMetric {
  const usage = input.usage;
  const effectiveFirstTokenAt =
    usage?.firstTokenAt !== undefined ? usage.firstTokenAt : input.firstTokenAt;
  const model = usage?.model?.trim() || input.agentModel.trim();

  const inputTokens = usage?.inputTokens ?? null;
  const cachedInputTokens = usage?.cachedInputTokens ?? null;
  const cacheCreationInputTokens = usage?.cacheCreationInputTokens ?? null;
  const cacheReadInputTokens = usage?.cacheReadInputTokens ?? null;
  const outputTokens = usage?.outputTokens ?? null;
  const reasoningOutputTokens = usage?.reasoningOutputTokens ?? null;
  const totalTokens =
    usage?.totalTokens ??
    (inputTokens !== null && outputTokens !== null ? inputTokens + outputTokens : null);
  const totalCostUsd = usage?.totalCostUsd ?? null;

  const durationMs = input.missedStart
    ? usage?.durationMs !== undefined
      ? Math.max(0, Math.round(usage.durationMs))
      : null
    : Math.max(0, Math.round(input.completedAt - input.startedAt));

  const ttftMs =
    !input.missedStart && effectiveFirstTokenAt !== null
      ? Math.max(0, Math.round(effectiveFirstTokenAt - input.startedAt))
      : null;

  let tps: number | null = null;
  if (outputTokens !== null) {
    const seconds = computeMetricGenerationSeconds({
      startedAt: input.startedAt,
      completedAt: input.completedAt,
      firstTokenAt: effectiveFirstTokenAt,
      observedGenerationMs: input.observedGenerationMs,
      usage,
      missedStart: input.missedStart,
    });
    if (seconds > 0) {
      tps = outputTokens / seconds;
    }
  }

  const cacheHitRate = computeMetricCacheHitRate({
    inputTokens,
    cachedInputTokens,
    cacheCreationInputTokens,
    cacheReadInputTokens,
  });

  return {
    runId: input.runId,
    orgId: input.orgId,
    projectId: input.projectId,
    channelId: input.channelId,
    threadId: input.threadId,
    conversationType: input.conversationType,
    conversationId: input.conversationId,
    messageId: input.messageId,
    responseMessageId: input.responseMessageId,
    agentId: input.agentId,
    agentName: input.agentName,
    provider: normalizeProvider(input.provider),
    model,
    status: input.status,
    startedAt: Math.round(input.startedAt),
    firstTokenAt: effectiveFirstTokenAt !== null ? Math.round(effectiveFirstTokenAt) : null,
    completedAt: Math.round(input.completedAt),
    ttftMs,
    durationMs,
    tps,
    inputTokens,
    cachedInputTokens,
    cacheCreationInputTokens,
    cacheReadInputTokens,
    outputTokens,
    reasoningOutputTokens,
    totalTokens,
    cacheHitRate,
    totalCostUsd,
    rawUsageJson: serializeRawUsage(usage?.raw),
    createdAt: Math.round(input.createdAt),
  };
}

export function normalizeMetricRow(metric: AgentRunMetric): AgentRunMetric {
  const computed = computeMetricCacheHitRate(metric);
  if (computed !== null) {
    return { ...metric, cacheHitRate: computed };
  }
  if (metric.cacheHitRate !== null) {
    return { ...metric, cacheHitRate: clampUnit(metric.cacheHitRate) };
  }
  return metric;
}

function clampUnit(value: number): number {
  if (!Number.isFinite(value)) return 0;
  if (value < 0) return 0;
  if (value > 1) return 1;
  return value;
}
