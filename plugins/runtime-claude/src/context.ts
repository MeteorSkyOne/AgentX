import type { ContextUsage, ManagedProcess } from "@agentx/plugin-sdk";
import { drainIdleBufferedLines, readNextStreamLine, type SharedLineStream } from "./background.ts";

function asRecord(v: unknown): Record<string, unknown> | undefined {
  return typeof v === "object" && v !== null && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : undefined;
}

function parseFiniteNumber(v: unknown): number | undefined {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string") {
    const trimmed = v.trim();
    if (!trimmed) return undefined;
    const n = Number(trimmed);
    if (Number.isFinite(n)) return n;
  }
  return undefined;
}

function firstInt(obj: Record<string, unknown> | undefined, ...keys: string[]): number | undefined {
  if (!obj) return undefined;
  for (const key of keys) {
    const n = parseFiniteNumber(obj[key]);
    if (n !== undefined && n >= 0) return Math.round(n);
  }
  return undefined;
}

function firstFloat(
  obj: Record<string, unknown> | undefined,
  ...keys: string[]
): number | undefined {
  if (!obj) return undefined;
  for (const key of keys) {
    const n = parseFiniteNumber(obj[key]);
    if (n !== undefined && n >= 0) return n;
  }
  return undefined;
}

function firstString(
  obj: Record<string, unknown> | undefined,
  ...keys: string[]
): string | undefined {
  if (!obj) return undefined;
  for (const key of keys) {
    const v = obj[key];
    if (typeof v === "string" && v.trim()) return v.trim();
  }
  return undefined;
}

export function encodeClaudeGetContextUsageRequest(requestId: string): string {
  return `${JSON.stringify({
    type: "control_request",
    request_id: requestId,
    request: { subtype: "get_context_usage" },
  })}\n`;
}

export function parseClaudeContextUsageControlResponse(
  line: string,
  requestId: string,
): { matched: boolean; usage?: ContextUsage; error?: string } {
  let payload: Record<string, unknown> | undefined;
  try {
    payload = asRecord(JSON.parse(line));
  } catch {
    return { matched: false };
  }
  if (payload?.type !== "control_response") {
    return { matched: false };
  }
  const response = asRecord(payload.response);
  if (!response || response.request_id !== requestId) {
    return { matched: false };
  }
  const subtype = firstString(response, "subtype");
  if (subtype && subtype !== "success") {
    return {
      matched: true,
      error: firstString(response, "error", "message") ?? "context usage request failed",
    };
  }
  const data = asRecord(response.response);
  if (!data) {
    return { matched: true };
  }
  const totalTokens = firstInt(data, "totalTokens", "total_tokens");
  const contextWindowTokens = firstInt(
    data,
    "rawMaxTokens",
    "raw_max_tokens",
    "maxTokens",
    "max_tokens",
  );
  let usedPercent = firstFloat(data, "percentage", "usedPercent", "used_percent");
  if (
    usedPercent === undefined &&
    totalTokens !== undefined &&
    contextWindowTokens !== undefined &&
    contextWindowTokens > 0
  ) {
    usedPercent = Math.min(100, (totalTokens / contextWindowTokens) * 100);
  }
  const model = firstString(data, "model");
  if (
    totalTokens === undefined &&
    contextWindowTokens === undefined &&
    usedPercent === undefined &&
    !model
  ) {
    return { matched: true };
  }
  return {
    matched: true,
    usage: {
      ...(totalTokens !== undefined ? { totalTokens } : {}),
      ...(contextWindowTokens !== undefined ? { contextWindowTokens } : {}),
      ...(usedPercent !== undefined ? { usedPercent: Math.min(100, usedPercent) } : {}),
      ...(model ? { model } : {}),
      source: "claude_get_context_usage",
    },
  };
}

export function extractClaudeAssistantContextUsage(
  obj: Record<string, unknown>,
): ContextUsage | undefined {
  const message = asRecord(obj.message);
  const explicit =
    asRecord(obj.context_usage) ??
    asRecord(obj.contextUsage) ??
    asRecord(message?.context_usage) ??
    asRecord(message?.contextUsage);

  if (explicit) {
    const totalTokens = firstInt(explicit, "total_tokens", "totalTokens");
    const contextWindowTokens = firstInt(
      explicit,
      "raw_max_tokens",
      "rawMaxTokens",
      "max_tokens",
      "maxTokens",
    );
    const usedPercent = firstFloat(explicit, "percentage", "used_percent", "usedPercent");
    const model = firstString(explicit, "model", "model_id", "modelId");
    if (
      totalTokens === undefined &&
      contextWindowTokens === undefined &&
      usedPercent === undefined &&
      !model
    ) {
      return undefined;
    }
    return {
      ...(totalTokens !== undefined ? { totalTokens } : {}),
      ...(contextWindowTokens !== undefined ? { contextWindowTokens } : {}),
      ...(usedPercent !== undefined ? { usedPercent: Math.min(100, usedPercent) } : {}),
      ...(model ? { model } : {}),
      source: "claude_context_usage",
    };
  }

  const msgUsage = asRecord(message?.usage);
  if (!msgUsage) return undefined;
  const inputTokens = firstInt(msgUsage, "input_tokens", "inputTokens");
  const cacheCreation = firstInt(
    msgUsage,
    "cache_creation_input_tokens",
    "cacheCreationInputTokens",
  );
  const cacheRead = firstInt(msgUsage, "cache_read_input_tokens", "cacheReadInputTokens");
  if (inputTokens === undefined && cacheCreation === undefined && cacheRead === undefined) {
    return undefined;
  }
  const totalTokens = (inputTokens ?? 0) + (cacheCreation ?? 0) + (cacheRead ?? 0);
  const outputTokens = firstInt(msgUsage, "output_tokens", "outputTokens");
  const model = firstString(message, "model");
  return {
    totalTokens,
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(cacheRead !== undefined ? { cachedInputTokens: cacheRead } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(model ? { model } : {}),
    source: "claude_message_usage",
  };
}

function claudeResultContextWindow(
  resultObj: Record<string, unknown>,
  model: string | undefined,
): number | undefined {
  const models = asRecord(resultObj.modelUsage) ?? asRecord(resultObj.model_usage);
  if (!models) return undefined;
  if (model) {
    const entry = asRecord(models[model]);
    const window = firstInt(entry, "contextWindow", "context_window");
    if (window !== undefined) return window;
  }
  const keys = Object.keys(models);
  if (keys.length === 1 && keys[0]) {
    const entry = asRecord(models[keys[0]]);
    return firstInt(entry, "contextWindow", "context_window");
  }
  return undefined;
}

export function completeClaudeContextUsage(
  lastContext: ContextUsage | undefined,
  resultObj: Record<string, unknown>,
): ContextUsage | undefined {
  if (!lastContext) return undefined;
  const usage: ContextUsage = { ...lastContext };
  if (usage.contextWindowTokens === undefined) {
    usage.contextWindowTokens = claudeResultContextWindow(resultObj, usage.model);
  }
  if (
    usage.usedPercent === undefined &&
    usage.totalTokens !== undefined &&
    usage.contextWindowTokens !== undefined &&
    usage.contextWindowTokens > 0
  ) {
    usage.usedPercent = Math.min(100, (usage.totalTokens / usage.contextWindowTokens) * 100);
  }
  return usage;
}

export async function probeClaudeContextUsage(params: {
  managed: ManagedProcess;
  stream: SharedLineStream;
  acquireTurn: (signal: AbortSignal) => Promise<() => void>;
  closeSignal: AbortSignal;
  signal?: AbortSignal;
  timeoutMs?: number;
}): Promise<ContextUsage | null> {
  const { managed, stream, acquireTurn, closeSignal, signal, timeoutMs = 5_000 } = params;
  // Claude Code initializes stream-json sessions on first user input; a control_request cannot
  // be the first input, so let the caller fall back to /context until a real session ID exists.
  if (!managed.isAlive || stream.sessionId.startsWith("claude:")) {
    return null;
  }
  const timeout = AbortSignal.timeout(timeoutMs);
  const combined = signal
    ? AbortSignal.any([signal, closeSignal, timeout])
    : AbortSignal.any([closeSignal, timeout]);
  if (combined.aborted) return null;

  let releaseTurn: (() => void) | undefined;
  try {
    releaseTurn = await acquireTurn(combined);
  } catch {
    return null;
  }

  try {
    if (combined.aborted || !managed.isAlive) return null;
    const reqId = `ctx_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    managed.proc.stdin.write(encodeClaudeGetContextUsageRequest(reqId));
    await managed.proc.stdin.flush();

    while (!combined.aborted) {
      const read = await readNextStreamLine(stream, combined);
      if (read.kind !== "line") return null;
      const parsed = parseClaudeContextUsageControlResponse(read.line, reqId);
      if (!parsed.matched) continue;
      if (parsed.error) return null;
      return parsed.usage ?? null;
    }
    return null;
  } catch {
    return null;
  } finally {
    releaseTurn();
    drainIdleBufferedLines(managed, stream);
  }
}
