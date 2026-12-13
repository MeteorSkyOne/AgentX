import type { Subprocess } from "bun";
import { isProcessGroupAlive, killProcessGroup } from "../process-kill.ts";
import {
  BRIDGE_INTERNAL_ERROR,
  BRIDGE_METHOD_NOT_FOUND,
  BridgeRpcError,
  MAX_BRIDGE_LINE_BYTES,
  MAX_BRIDGE_STDERR_BYTES,
} from "./protocol.ts";

/**
 * Reaps the detached child process group (including stubborn grandchildren) via SIGTERM -> SIGKILL.
 */
export async function reapBridgeProcessGroup(
  pid: number,
  gracefulKillTimeoutMs: number,
): Promise<void> {
  if (!isProcessGroupAlive(pid)) return;
  killProcessGroup(pid, "SIGTERM");
  const deadline = Date.now() + gracefulKillTimeoutMs;
  while (Date.now() < deadline && isProcessGroupAlive(pid)) {
    await Bun.sleep(20);
  }
  if (isProcessGroupAlive(pid)) {
    killProcessGroup(pid, "SIGKILL");
    const killDeadline = Date.now() + 300;
    while (Date.now() < killDeadline && isProcessGroupAlive(pid)) {
      await Bun.sleep(15);
    }
  }
}

export async function waitForProcessExit(
  proc: Subprocess<"pipe", "pipe", "pipe">,
  timeoutMs: number,
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      proc.exited.then(() => undefined),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * Reads NDJSON lines from child stdout with strict `MAX_BRIDGE_LINE_BYTES` line bounding.
 */
export async function pumpBridgeStdout(
  stream: ReadableStream<Uint8Array>,
  onLine: (trimmed: string) => void,
): Promise<void> {
  const reader = stream.getReader();
  const decoder = new TextDecoder("utf-8");
  let buffer = "";
  let droppingOversized = false;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      while (true) {
        const nl = buffer.indexOf("\n");
        if (nl === -1) {
          if (Buffer.byteLength(buffer, "utf8") > MAX_BRIDGE_LINE_BYTES) {
            buffer = "";
            droppingOversized = true;
          }
          break;
        }
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 1);
        if (droppingOversized) {
          droppingOversized = false;
          continue;
        }
        const trimmed = line.trim();
        if (trimmed) onLine(trimmed);
      }
    }
    buffer += decoder.decode();
    const tail = buffer.trim();
    if (!droppingOversized && tail && Buffer.byteLength(tail, "utf8") <= MAX_BRIDGE_LINE_BYTES) {
      onLine(tail);
    }
  } catch {
    // Stream closed on shutdown.
  } finally {
    try {
      reader.releaseLock();
    } catch {}
  }
}

/**
 * Drains child stderr into a bounded rolling diagnostic tail buffer.
 */
export async function pumpBridgeStderr(
  stream: ReadableStream<Uint8Array>,
  onChunk: (chunk: string) => void,
): Promise<void> {
  const reader = stream.getReader();
  const decoder = new TextDecoder("utf-8");
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      onChunk(decoder.decode(value, { stream: true }));
    }
    const tail = decoder.decode();
    if (tail) onChunk(tail);
  } catch {
    // Stream closed on shutdown.
  } finally {
    try {
      reader.releaseLock();
    } catch {}
  }
}

export function appendBoundedStderr(current: string, chunk: string): string {
  const next = current + chunk;
  return next.length > MAX_BRIDGE_STDERR_BYTES ? next.slice(-MAX_BRIDGE_STDERR_BYTES) : next;
}

export type BridgeIncomingFrame =
  | { kind: "invalid_request_id" }
  | { kind: "request"; id: string | number | null; method: string; params: unknown }
  | { kind: "notification"; method: string; params: unknown }
  | { kind: "response_result"; id: number; result: unknown }
  | { kind: "response_error"; id: number; code: number; message: string; data?: unknown };

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parseBridgeIncomingFrame(
  trimmed: string,
  defaultErrorCode: number,
): BridgeIncomingFrame | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (!isPlainRecord(parsed) || parsed.jsonrpc !== "2.0") return null;

  const hasMethod = typeof parsed.method === "string" && parsed.method.length > 0;
  const hasId = Object.hasOwn(parsed, "id") && parsed.id !== undefined;

  if (hasMethod && hasId) {
    const rawId = parsed.id;
    const validId =
      rawId === null ||
      typeof rawId === "string" ||
      (typeof rawId === "number" && Number.isFinite(rawId));
    if (!validId) return { kind: "invalid_request_id" };
    return {
      kind: "request",
      id: rawId as string | number | null,
      method: parsed.method as string,
      params: parsed.params,
    };
  }

  if (hasMethod && !hasId) {
    return { kind: "notification", method: parsed.method as string, params: parsed.params };
  }

  if (!hasMethod && hasId && typeof parsed.id === "number") {
    const hasResult = Object.hasOwn(parsed, "result");
    const hasError = Object.hasOwn(parsed, "error");
    if (!hasResult && !hasError) return null;
    if (hasError && isPlainRecord(parsed.error)) {
      return {
        kind: "response_error",
        id: parsed.id,
        code: typeof parsed.error.code === "number" ? parsed.error.code : defaultErrorCode,
        message:
          typeof parsed.error.message === "string" ? parsed.error.message : "Plugin RPC error",
        data: parsed.error.data,
      };
    }
    return { kind: "response_result", id: parsed.id, result: parsed.result };
  }
  return null;
}

export function encodeBridgeLine(payload: Record<string, unknown>): string {
  return `${JSON.stringify(payload)}\n`;
}

export function formatChildRpcErrorPayload(
  id: string | number | null,
  err: unknown,
): Record<string, unknown> {
  if (err instanceof BridgeRpcError) {
    return {
      jsonrpc: "2.0",
      id,
      error: {
        code: err.code,
        message: err.message,
        ...(err.data !== undefined ? { data: err.data } : {}),
      },
    };
  }
  const msg = err instanceof Error ? err.message : String(err);
  const code = msg.includes("Method not found") ? BRIDGE_METHOD_NOT_FOUND : BRIDGE_INTERNAL_ERROR;
  return { jsonrpc: "2.0", id, error: { code, message: msg } };
}
