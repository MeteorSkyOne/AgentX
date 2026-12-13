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
  | { kind: "invalid_request"; id: string | number | null; raw: string; byteLength: number };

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

/**
 * Extracts and processes any complete `notifications/cancelled` lines already buffered in `buffer`
 * while preserving all other lines and any incomplete trailing fragment in exact arrival order.
 * If a buffered cancel targets an earlier buffered request in the same `buffer`, that buffered
 * request is removed immediately instead of letting the cancel overtake it.
 */
export function extractBufferedCancels(
  buffer: string,
  onCancel: (classified: Extract<ClassifiedStdioLine, { kind: "cancel" }>) => void,
): string {
  const lastNl = buffer.lastIndexOf("\n");
  if (lastNl === -1) return buffer;
  const completePart = buffer.slice(0, lastNl + 1);
  const remainder = buffer.slice(lastNl + 1);
  const kept: Array<{ line: string; requestId: string | number | null }> = [];
  let start = 0;
  while (start < completePart.length) {
    const nl = completePart.indexOf("\n", start);
    const line = completePart.slice(start, nl);
    start = nl + 1;
    const trimmed = line.trim();
    if (trimmed) {
      const classified = classifyIncomingStdioLine(trimmed);
      if (classified.kind === "cancel") {
        const idx = kept.findIndex(
          (entry) =>
            entry.requestId !== null &&
            typeof entry.requestId === typeof classified.requestId &&
            entry.requestId === classified.requestId,
        );
        if (idx !== -1) {
          kept.splice(idx, 1);
        } else {
          onCancel(classified);
        }
        continue;
      }
      kept.push({ line, requestId: classified.kind === "request" ? classified.id : null });
      continue;
    }
    kept.push({ line, requestId: null });
  }
  return kept.length > 0 ? `${kept.map((e) => e.line).join("\n")}\n${remainder}` : remainder;
}

export interface PendingControlResponse {
  serialized: string;
  byteLength: number;
  droppable: boolean;
}

/**
 * Bounded outbound staging buffer for protocol errors and queued-cancellation responses.
 * Droppable queued-cancel responses degrade cleanly (suppressed or evicted by hard protocol errors)
 * per the MCP Cancellation spec so stdin reading and active cancellation are never starved.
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

  /** True only when full exclusively with non-droppable protocol/overload error responses. */
  isHardFull(): boolean {
    if (this.items.length < this.maxMessages && this.totalBytes < this.maxBytes) return false;
    return !this.items.some((item) => item.droppable);
  }

  peek(): PendingControlResponse | undefined {
    return this.items[0];
  }

  shift(): PendingControlResponse | undefined {
    const item = this.items.shift();
    if (item) this.totalBytes = Math.max(0, this.totalBytes - item.byteLength);
    return item;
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
