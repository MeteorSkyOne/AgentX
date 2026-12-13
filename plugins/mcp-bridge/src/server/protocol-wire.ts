import type { McpToolDescriptor } from "@agentx/protocol";
import {
  MAX_TOOL_CALL_TIMEOUT_MS,
  type McpContentItem,
  type McpToolCallResult,
  MIN_TOOL_CALL_TIMEOUT_MS,
} from "../schema.ts";

export const JSONRPC_PARSE_ERROR = -32700;
export const JSONRPC_INVALID_REQUEST = -32600;
export const JSONRPC_METHOD_NOT_FOUND = -32601;
export const JSONRPC_INVALID_PARAMS = -32602;
export const JSONRPC_SERVER_ERROR = -32000;

export interface JsonRpcError {
  code: number;
  message: string;
  data?: unknown;
}

export interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: unknown;
  error?: JsonRpcError;
}

export function rpcResult(id: string | number | null, result: unknown): JsonRpcResponse {
  return { jsonrpc: "2.0", id, result };
}

export function rpcError(
  id: string | number | null,
  code: number,
  message: string,
): JsonRpcResponse {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

export const MCP_SERVER_INSTRUCTIONS =
  "AgentX v2 MCP Bridge aggregating built-in read-only forum post tools (get_post, search_post, get_attachment) and plugin-registered tools. " +
  "All tool calls are subject to organization, project, workspace, and agent policy enforcement.";

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function normalizeToolResult(raw: unknown): McpToolCallResult {
  if (isPlainRecord(raw) && Array.isArray(raw.content)) {
    const content: McpContentItem[] = [];
    for (const item of raw.content) {
      if (!isPlainRecord(item)) continue;
      if (item.type === "text" && typeof item.text === "string") {
        content.push({ type: "text", text: item.text });
      } else if (
        item.type === "image" &&
        typeof item.data === "string" &&
        typeof item.mimeType === "string"
      ) {
        content.push({ type: "image", data: item.data, mimeType: item.mimeType });
      }
    }
    if (content.length > 0) {
      return raw.isError === true ? { content, isError: true } : { content };
    }
  }
  if (typeof raw === "string") {
    return { content: [{ type: "text", text: raw }] };
  }
  return {
    content: [{ type: "text", text: JSON.stringify(raw ?? null, null, 2) }],
  };
}

export function toMcpWireTool(tool: McpToolDescriptor): Record<string, unknown> {
  return {
    name: tool.name,
    ...(tool.title ? { title: tool.title } : {}),
    description: tool.description,
    inputSchema: tool.inputJsonSchema,
    ...(tool.annotations ? { annotations: tool.annotations } : {}),
  };
}

export function clampTimeout(ms: number | undefined, fallback: number): number {
  const raw = typeof ms === "number" && Number.isFinite(ms) ? Math.floor(ms) : fallback;
  return Math.min(MAX_TOOL_CALL_TIMEOUT_MS, Math.max(MIN_TOOL_CALL_TIMEOUT_MS, raw));
}

/** Preserves JSON-RPC ID type so numeric `7` and string `"7"` never collide. */
export function formatRequestIdKey(id: string | number): string {
  return typeof id === "number" ? `n:${String(id)}` : `s:${id}`;
}

/**
 * Combines one or more optional AbortSignals into a single signal that aborts as soon as
 * any input signal aborts, preserving the triggering signal's abort reason.
 */
export function combineAbortSignals(
  primary: AbortSignal,
  ...rest: Array<AbortSignal | undefined>
): AbortSignal {
  const active: AbortSignal[] = [primary];
  for (const sig of rest) {
    if (sig && !active.includes(sig)) active.push(sig);
  }
  return active.length === 1 ? primary : AbortSignal.any(active);
}

interface SessionInFlightEntry {
  controllers: Set<AbortController>;
  byRequestKey: Map<string, Set<AbortController>>;
}

/**
 * Tracks active MCP tool calls per exact session ID without string-prefix ambiguity.
 * Supports exact per-session active counts, FIFO cancellation by typed request ID,
 * isolated per-session teardown, and global shutdown cancellation.
 */
export class InFlightSessionTracker {
  private readonly sessions = new Map<string, SessionInFlightEntry>();

  activeCount(sessionId: string): number {
    return this.sessions.get(sessionId)?.controllers.size ?? 0;
  }

  register(sessionId: string, requestKey: string | null, controller: AbortController): void {
    let entry = this.sessions.get(sessionId);
    if (!entry) {
      entry = { controllers: new Set(), byRequestKey: new Map() };
      this.sessions.set(sessionId, entry);
    }
    entry.controllers.add(controller);
    if (requestKey !== null) {
      let bucket = entry.byRequestKey.get(requestKey);
      if (!bucket) {
        bucket = new Set();
        entry.byRequestKey.set(requestKey, bucket);
      }
      bucket.add(controller);
    }
  }

  unregister(sessionId: string, requestKey: string | null, controller: AbortController): void {
    const entry = this.sessions.get(sessionId);
    if (!entry) return;
    entry.controllers.delete(controller);
    if (requestKey !== null) {
      const bucket = entry.byRequestKey.get(requestKey);
      if (bucket) {
        bucket.delete(controller);
        if (bucket.size === 0) entry.byRequestKey.delete(requestKey);
      }
    }
    if (entry.controllers.size === 0 && entry.byRequestKey.size === 0) {
      this.sessions.delete(sessionId);
    }
  }

  cancelByRequestKey(sessionId: string, requestKey: string, reason: string): boolean {
    const entry = this.sessions.get(sessionId);
    const bucket = entry?.byRequestKey.get(requestKey);
    if (!bucket || bucket.size === 0) return false;
    const oldest = bucket.values().next().value;
    if (!oldest) return false;
    bucket.delete(oldest);
    if (bucket.size === 0) entry?.byRequestKey.delete(requestKey);
    oldest.abort(new Error(reason));
    return true;
  }

  cancelSession(sessionId: string, reason: string): void {
    const entry = this.sessions.get(sessionId);
    if (!entry) return;
    const controllers = Array.from(entry.controllers);
    entry.byRequestKey.clear();
    for (const controller of controllers) {
      controller.abort(new Error(reason));
    }
  }

  cancelAll(reason: string): void {
    const controllers: AbortController[] = [];
    for (const entry of this.sessions.values()) {
      entry.byRequestKey.clear();
      for (const controller of entry.controllers) {
        controllers.push(controller);
      }
    }
    for (const controller of controllers) {
      controller.abort(new Error(reason));
    }
  }
}

/**
 * Races an async operation against an AbortSignal without leaking event listeners
 * or cancelling the underlying shared work unless the operation itself observes the signal.
 */
export function raceWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    promise.catch(() => {});
    return Promise.reject(signal.reason ?? new Error("Request cancelled"));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(signal.reason ?? new Error("Request cancelled"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}
