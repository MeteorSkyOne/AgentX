export const MAX_STDIO_LINE_BYTES = 16 * 1024 * 1024;
export const DEFAULT_MAX_PENDING_OUTPUT_BYTES = 4 * 1024 * 1024;
export const DEFAULT_MAX_PENDING_OUTPUT_MESSAGES = 8;
export const DEFAULT_MAX_IN_FLIGHT_REQUESTS = 8;
export const DEFAULT_MAX_QUEUED_REQUESTS = 256;
export const DEFAULT_MAX_QUEUED_REQUEST_BYTES = 2 * 1024 * 1024;
export const DEFAULT_MAX_CONTROL_OUTPUT_MESSAGES = 32;
export const DEFAULT_MAX_CONTROL_OUTPUT_BYTES = 256 * 1024;
export const DEFAULT_MAX_DRAIN_TIMEOUT_MS = 60_000;

export interface StdioLimitInputs {
  drainTimeoutMs?: number;
  maxDrainTimeoutMs?: number;
  maxPendingOutputBytes?: number;
  maxPendingOutputMessages?: number;
  maxInFlightRequests?: number;
  maxQueuedRequests?: number;
  maxQueuedRequestBytes?: number;
  maxControlOutputMessages?: number;
  maxControlOutputBytes?: number;
}

export function resolveStdioLimits(options: StdioLimitInputs) {
  const stallTimeoutMs = Math.max(10, options.drainTimeoutMs ?? 2_000);
  return {
    stallTimeoutMs,
    maxDrainTimeoutMs: Math.max(
      stallTimeoutMs,
      options.maxDrainTimeoutMs ?? DEFAULT_MAX_DRAIN_TIMEOUT_MS,
    ),
    maxOutBytes: Math.max(1, options.maxPendingOutputBytes ?? DEFAULT_MAX_PENDING_OUTPUT_BYTES),
    maxOutMsgs: Math.max(
      1,
      options.maxPendingOutputMessages ?? DEFAULT_MAX_PENDING_OUTPUT_MESSAGES,
    ),
    maxInFlight: Math.max(1, options.maxInFlightRequests ?? DEFAULT_MAX_IN_FLIGHT_REQUESTS),
    maxQueuedReqs: Math.max(1, options.maxQueuedRequests ?? DEFAULT_MAX_QUEUED_REQUESTS),
    maxQueuedBytes: Math.max(1, options.maxQueuedRequestBytes ?? DEFAULT_MAX_QUEUED_REQUEST_BYTES),
    maxCtrlMsgs: Math.max(
      1,
      options.maxControlOutputMessages ?? DEFAULT_MAX_CONTROL_OUTPUT_MESSAGES,
    ),
    maxCtrlBytes: Math.max(1, options.maxControlOutputBytes ?? DEFAULT_MAX_CONTROL_OUTPUT_BYTES),
  };
}

export type ClassifiedStdioLine =
  | { kind: "cancel"; requestId: string | number; raw: string; byteLength: number }
  | { kind: "notification"; raw: string; byteLength: number }
  | { kind: "request"; id: string | number | null; raw: string; byteLength: number }
  | { kind: "parse_error"; raw: string; byteLength: number }
  | { kind: "invalid_request"; id: string | number | null; raw: string; byteLength: number }
  | { kind: "oversized_error"; byteLength: number };

export function typedRequestKey(id: string | number): string {
  return typeof id === "number" ? `n:${id}` : `s:${id}`;
}

export function createCancelledReclaimer(
  thresholdBytes = 2 * 1024 * 1024,
): (bytes: number) => void {
  let droppedBytes = 0;
  return (bytes: number) => {
    if (bytes <= 0) return;
    droppedBytes += bytes;
    if (droppedBytes >= thresholdBytes) {
      droppedBytes = 0;
      (globalThis as { Bun?: { gc?: (force?: boolean) => void } }).Bun?.gc?.(false);
    }
  };
}

/**
 * Classifies an incoming NDJSON frame using strict JSON-RPC 2.0 envelope semantics matching
 * `McpProtocolServer.handleRawJson`: distinguishes parse errors (-32700), invalid requests (-32600),
 * valid notifications (silent), strict `notifications/cancelled` notifications, and valid requests.
 */
export function classifyIncomingStdioLine(trimmed: string): ClassifiedStdioLine {
  const byteLength = Buffer.byteLength(trimmed, "utf8");
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed) as unknown;
  } catch {
    return { kind: "parse_error", raw: trimmed, byteLength };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { kind: "invalid_request", id: null, raw: trimmed, byteLength };
  }
  const rec = parsed as Record<string, unknown>;
  const hasId = Object.hasOwn(rec, "id") && rec.id !== undefined;
  const validVersionAndMethod =
    rec.jsonrpc === "2.0" && typeof rec.method === "string" && rec.method.length > 0;

  if (!hasId) {
    if (!validVersionAndMethod) {
      return { kind: "invalid_request", id: null, raw: trimmed, byteLength };
    }
    if (
      rec.method === "notifications/cancelled" &&
      rec.params &&
      typeof rec.params === "object" &&
      !Array.isArray(rec.params)
    ) {
      const reqId = (rec.params as Record<string, unknown>).requestId;
      if (typeof reqId === "string" || (typeof reqId === "number" && Number.isFinite(reqId))) {
        return { kind: "cancel", requestId: reqId, raw: trimmed, byteLength };
      }
    }
    return { kind: "notification", raw: trimmed, byteLength };
  }

  const rawId = rec.id;
  const validId =
    rawId === null ||
    typeof rawId === "string" ||
    (typeof rawId === "number" && Number.isFinite(rawId));
  const id = validId ? (rawId as string | number | null) : null;
  if (!validId || !validVersionAndMethod) {
    return { kind: "invalid_request", id, raw: trimmed, byteLength };
  }
  return { kind: "request", id, raw: trimmed, byteLength };
}

export interface PendingControlResponse {
  serialized: string;
  byteLength: number;
  droppable: boolean;
}

/**
 * Bounded outbound staging buffer for protocol errors and queued-cancellation responses.
 * Strictly enforces both `maxMessages` and `maxBytes` for both droppable and non-droppable entries
 * (preserving only an empty-buffer single-frame exception for hard protocol errors).
 */
export class ControlResponseBuffer {
  private readonly items: PendingControlResponse[] = [];
  private totalBytes = 0;

  constructor(
    private readonly maxMessages: number,
    private readonly maxBytes: number,
  ) {}

  get length(): number {
    return this.items.length;
  }

  get bytes(): number {
    return this.totalBytes;
  }

  peek(): PendingControlResponse | undefined {
    return this.items[0];
  }

  shift(): PendingControlResponse | undefined {
    const item = this.items.shift();
    if (item) this.totalBytes = Math.max(0, this.totalBytes - item.byteLength);
    return item;
  }

  /**
   * Returns true iff a frame of `byteLength` can fit within `(maxMessages, maxBytes)`
   * (accounting for eviction of droppable entries when `droppable` is false).
   */
  canFit(byteLength: number, droppable: boolean): boolean {
    if (droppable) {
      return this.items.length < this.maxMessages && this.totalBytes + byteLength <= this.maxBytes;
    }
    let hardCount = 0;
    let hardBytes = 0;
    for (const item of this.items) {
      if (!item.droppable) {
        hardCount++;
        hardBytes += item.byteLength;
      }
    }
    if (hardCount === 0) return true;
    return hardCount < this.maxMessages && hardBytes + byteLength <= this.maxBytes;
  }

  push(serialized: string, byteLength: number, droppable: boolean): boolean {
    if (droppable) {
      if (this.items.length >= this.maxMessages || this.totalBytes + byteLength > this.maxBytes) {
        return false;
      }
      this.items.push({ serialized, byteLength, droppable: true });
      this.totalBytes += byteLength;
      return true;
    }
    if (!this.canFit(byteLength, false)) return false;
    while (
      this.items.length >= this.maxMessages ||
      (this.items.length > 0 && this.totalBytes + byteLength > this.maxBytes)
    ) {
      const dropIdx = this.items.findIndex((item) => item.droppable);
      if (dropIdx === -1) break;
      const [dropped] = this.items.splice(dropIdx, 1);
      if (dropped) this.totalBytes = Math.max(0, this.totalBytes - dropped.byteLength);
    }
    this.items.push({ serialized, byteLength, droppable: false });
    this.totalBytes += byteLength;
    return true;
  }

  clear(): void {
    this.items.length = 0;
    this.totalBytes = 0;
  }
}

/**
 * Waits until `isDone()` becomes true or `signal` aborts, guarded by a progress-resetting
 * stall timer and an optional hard upper-bound timer.
 */
export function waitWithStallTimers(params: {
  signal: AbortSignal;
  isDone: () => boolean;
  stallTimeoutMs: number;
  stallReason: string;
  maxTimeoutMs?: number;
  maxReason?: string;
  registerWatchers: (check: () => void, onProgress: () => void) => void;
  clearWatchers: () => void;
  onTimeout: (reason: string) => void;
}): Promise<void> {
  if (params.isDone() || params.signal.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    let settled = false;
    let stallTimer: ReturnType<typeof setTimeout> | undefined;
    let hardTimer: ReturnType<typeof setTimeout> | undefined;

    const finish = () => {
      if (settled) return;
      settled = true;
      if (stallTimer !== undefined) clearTimeout(stallTimer);
      if (hardTimer !== undefined) clearTimeout(hardTimer);
      params.clearWatchers();
      params.signal.removeEventListener("abort", finish);
      resolve();
    };

    const resetStallTimer = () => {
      if (settled) return;
      if (stallTimer !== undefined) clearTimeout(stallTimer);
      stallTimer = setTimeout(() => {
        params.onTimeout(params.stallReason);
        finish();
      }, params.stallTimeoutMs);
    };

    params.registerWatchers(() => {
      if (params.isDone()) finish();
    }, resetStallTimer);
    params.signal.addEventListener("abort", finish, { once: true });

    if (params.isDone() || params.signal.aborted) {
      finish();
      return;
    }
    resetStallTimer();
    if (params.maxTimeoutMs !== undefined && params.maxReason) {
      const hardReason = params.maxReason;
      hardTimer = setTimeout(() => {
        params.onTimeout(hardReason);
        finish();
      }, params.maxTimeoutMs);
    }
  });
}
