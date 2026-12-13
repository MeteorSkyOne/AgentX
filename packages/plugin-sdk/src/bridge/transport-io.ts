import type { Subprocess } from "bun";
import { isProcessGroupAlive, killProcessGroup } from "../process-kill.ts";
import {
  BRIDGE_INTERNAL_ERROR,
  BRIDGE_METHOD_NOT_FOUND,
  BridgeRpcError,
  MAX_BRIDGE_LINE_BYTES,
  MAX_BRIDGE_STDERR_BYTES,
} from "./protocol.ts";

export const SIGKILL_RESERVE_MS = 350;

export function computeBridgeGracefulDeadline(
  gracefulKillTimeoutMs: number,
  deadlineAt?: number,
  startedAt = Date.now(),
): number {
  const base = startedAt + gracefulKillTimeoutMs;
  return deadlineAt !== undefined ? Math.min(base, deadlineAt - SIGKILL_RESERVE_MS) : base;
}

/**
 * Per-invocation tracker for detached out-of-process bridge process groups.
 * Scoped to a single CLI entrypoint (`runStart` / `runMcpCommand`) so final
 * safety-net cleanup never interferes with other in-process Kernels.
 */
export class BridgeProcessTracker {
  private readonly pids = new Set<number>();

  register(pid: number): void {
    if (pid > 0) this.pids.add(pid);
  }

  unregister(pid: number): void {
    this.pids.delete(pid);
  }

  async reapRemaining(): Promise<void> {
    const remaining = Array.from(this.pids);
    if (remaining.length === 0) return;
    for (const pid of remaining) {
      if (isProcessGroupAlive(pid)) {
        killProcessGroup(pid, "SIGKILL");
      } else {
        this.pids.delete(pid);
      }
    }
    const deadline = Date.now() + SIGKILL_RESERVE_MS;
    while (Date.now() < deadline && this.pids.size > 0) {
      for (const pid of Array.from(this.pids)) {
        if (!isProcessGroupAlive(pid)) this.pids.delete(pid);
      }
      if (this.pids.size === 0) break;
      await Bun.sleep(15);
    }
  }
}

function sleepInterruptible(ms: number, wakeSignal?: AbortSignal): Promise<void> {
  if (ms <= 0 || wakeSignal?.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      wakeSignal?.removeEventListener("abort", finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    wakeSignal?.addEventListener("abort", finish, { once: true });
  });
}

/**
 * Reaps the detached child process group (including stubborn grandchildren) via SIGTERM -> SIGKILL
 * within a single unified (and reactively tightenable) deadline, reserving time for SIGKILL before
 * `deadlineAt` expires.
 */
export async function reapBridgeProcessGroup(
  pid: number,
  gracefulKillTimeoutMs: number,
  deadlineOrGetter?: number | (() => number | undefined),
  onDeadlineChange?: (cb: () => void) => () => void,
): Promise<void> {
  if (!isProcessGroupAlive(pid)) return;
  const startedAt = Date.now();
  const resolveTermDeadline = (): number => {
    const ext = typeof deadlineOrGetter === "function" ? deadlineOrGetter() : deadlineOrGetter;
    return computeBridgeGracefulDeadline(gracefulKillTimeoutMs, ext, startedAt);
  };

  if (resolveTermDeadline() > Date.now()) {
    killProcessGroup(pid, "SIGTERM");
    const wakeAc = new AbortController();
    const unsub = onDeadlineChange?.(() => {
      if (resolveTermDeadline() <= Date.now()) wakeAc.abort();
    });
    try {
      while (isProcessGroupAlive(pid)) {
        const rem = resolveTermDeadline() - Date.now();
        if (rem <= 0) break;
        await sleepInterruptible(Math.min(20, rem), wakeAc.signal);
      }
    } finally {
      unsub?.();
    }
  }
  if (isProcessGroupAlive(pid)) {
    killProcessGroup(pid, "SIGKILL");
    const killDeadline = Date.now() + SIGKILL_RESERVE_MS;
    while (Date.now() < killDeadline && isProcessGroupAlive(pid)) {
      await Bun.sleep(15);
    }
  }
}

export async function waitForProcessExit(
  proc: Subprocess<"pipe", "pipe", "pipe">,
  timeoutMs: number,
  wakeSignal?: AbortSignal,
): Promise<void> {
  if (timeoutMs <= 0 || wakeSignal?.aborted) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const onAbort = () => {
    abortResolve?.();
  };
  let abortResolve: (() => void) | undefined;
  try {
    await Promise.race([
      proc.exited.then(() => undefined),
      new Promise<void>((resolve) => {
        abortResolve = resolve;
        timer = setTimeout(resolve, timeoutMs);
        wakeSignal?.addEventListener("abort", onAbort, { once: true });
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    wakeSignal?.removeEventListener("abort", onAbort);
  }
}

function mergeChunks(chunks: Uint8Array[], totalBytes: number): Uint8Array {
  if (chunks.length === 1 && chunks[0]) return chunks[0];
  const merged = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

/**
 * Reads NDJSON lines from child stdout with strict UTF-8 byte enforcement of `MAX_BRIDGE_LINE_BYTES`
 * across arbitrary chunk boundaries (including complete oversized frames in a single chunk).
 */
export async function pumpBridgeStdout(
  stream: ReadableStream<Uint8Array>,
  onLine: (trimmed: string) => unknown,
): Promise<void> {
  const reader = stream.getReader();
  const decoder = new TextDecoder("utf-8");
  let chunks: Uint8Array[] = [];
  let lineBytes = 0;
  let droppingOversized = false;

  const emitLine = async (finalSeg?: Uint8Array) => {
    const segLen = finalSeg?.byteLength ?? 0;
    const total = lineBytes + segLen;
    if (droppingOversized || total > MAX_BRIDGE_LINE_BYTES) {
      chunks = [];
      lineBytes = 0;
      droppingOversized = false;
      return;
    }
    if (total === 0) {
      chunks = [];
      lineBytes = 0;
      return;
    }
    if (finalSeg && segLen > 0) chunks.push(finalSeg);
    const merged = mergeChunks(chunks, total);
    chunks = [];
    lineBytes = 0;
    const trimmed = decoder.decode(merged).trim();
    if (trimmed) {
      const res = onLine(trimmed);
      if (res instanceof Promise) await res;
    }
  };

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      let start = 0;
      while (start < value.byteLength) {
        const nl = value.indexOf(0x0a, start);
        if (nl === -1) {
          const rem = value.subarray(start);
          if (!droppingOversized) {
            if (lineBytes + rem.byteLength > MAX_BRIDGE_LINE_BYTES) {
              chunks = [];
              lineBytes = 0;
              droppingOversized = true;
            } else if (rem.byteLength > 0) {
              chunks.push(rem.slice());
              lineBytes += rem.byteLength;
            }
          }
          break;
        }
        const seg = value.subarray(start, nl);
        await emitLine(seg);
        start = nl + 1;
      }
    }
    if (!droppingOversized && lineBytes > 0) {
      await emitLine();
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
  const buf = Buffer.from(next, "utf8");
  if (buf.byteLength <= MAX_BRIDGE_STDERR_BYTES) return next;
  let start = buf.byteLength - MAX_BRIDGE_STDERR_BYTES;
  // Advance past UTF-8 continuation bytes (10xxxxxx) so multibyte chars are never split.
  while (start < buf.byteLength && ((buf[start] ?? 0) & 0xc0) === 0x80) {
    start++;
  }
  return buf.subarray(start).toString("utf8");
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
