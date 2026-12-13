import { JSONRPC_PARSE_ERROR, type McpCallScope, type McpProtocolServer } from "./protocol.ts";
import {
  classifyIncomingStdioLine,
  StdioOutputQueue,
  type StdioWriteLineFn,
  waitWithStallTimers,
} from "./stdio-queue.ts";

export const MAX_STDIO_LINE_BYTES = 16 * 1024 * 1024;
export const DEFAULT_MAX_PENDING_OUTPUT_BYTES = 4 * 1024 * 1024;
export const DEFAULT_MAX_PENDING_OUTPUT_MESSAGES = 8;
export const DEFAULT_MAX_IN_FLIGHT_REQUESTS = 8;
export const DEFAULT_MAX_QUEUED_REQUESTS = 256;
export const DEFAULT_MAX_QUEUED_REQUEST_BYTES = 2 * 1024 * 1024;
export const DEFAULT_MAX_CONTROL_OUTPUT_MESSAGES = 32;
export const DEFAULT_MAX_CONTROL_OUTPUT_BYTES = 256 * 1024;
export const DEFAULT_MAX_DRAIN_TIMEOUT_MS = 60_000;

export interface ServeMcpStdioOptions {
  scope?: McpCallScope;
  /** Optional dynamic scope resolver invoked per incoming request (e.g. live policy reload). */
  resolveScope?: () => McpCallScope;
  signal?: AbortSignal;
  /** Idle write-stall timeout during EOF drain or full control backpressure. Default: 2000ms. */
  drainTimeoutMs?: number;
  /** Hard upper bound for EOF drain even while making continuous progress. Default: 60000ms. */
  maxDrainTimeoutMs?: number;
  /** High-water mark in UTF-8 bytes for queued outbound responses. Default: 4 MiB. */
  maxPendingOutputBytes?: number;
  /** High-water mark in count for queued outbound responses. Default: 8. */
  maxPendingOutputMessages?: number;
  /** Max concurrent ordinary requests in flight (held until response write completes). */
  maxInFlightRequests?: number;
  /** Max raw ordinary request lines buffered ahead of admission. Excess requests are rejected as overloaded. */
  maxQueuedRequests?: number;
  /** Max UTF-8 bytes of raw ordinary request lines buffered ahead of admission. */
  maxQueuedRequestBytes?: number;
  /** Max buffered control/error responses waiting for output capacity before pausing stdin reads. */
  maxControlOutputMessages?: number;
  /** Max UTF-8 bytes of buffered control/error responses before pausing stdin reads. */
  maxControlOutputBytes?: number;
}

export interface ServeMcpStdioResult {
  /** True iff all admitted requests and outbound JSON-RPC frames flushed cleanly. */
  complete: boolean;
  /** True iff an outbound JSON-RPC frame was aborted/failed after partial bytes had already been written. */
  truncatedFrame: boolean;
  /** Diagnostic reason when `complete` is false. */
  reason?: string;
}

interface PendingInputItem {
  id: string | number | null;
  raw: string;
  byteLength: number;
}

interface PendingControlResponse {
  serialized: string;
  byteLength: number;
}

/**
 * Serves NDJSON MCP JSON-RPC 2.0 over arbitrary readable/writable streams (e.g. process stdin/stdout).
 * Unifies input admission, priority control/cancellation handling, strict output byte/count bounds,
 * explicit overload shedding, and progress-aware EOF draining with frame truncation detection.
 */
export async function serveMcpStdio(
  server: McpProtocolServer,
  input: ReadableStream<Uint8Array>,
  writeLine: StdioWriteLineFn,
  options: ServeMcpStdioOptions = {},
): Promise<ServeMcpStdioResult> {
  const sessionId = options.scope?.sessionId ?? `stdio:${crypto.randomUUID()}`;
  const stallTimeoutMs = Math.max(10, options.drainTimeoutMs ?? 2_000);
  const maxDrainTimeoutMs = Math.max(
    stallTimeoutMs,
    options.maxDrainTimeoutMs ?? DEFAULT_MAX_DRAIN_TIMEOUT_MS,
  );
  const maxOutBytes = Math.max(
    1,
    options.maxPendingOutputBytes ?? DEFAULT_MAX_PENDING_OUTPUT_BYTES,
  );
  const maxOutMsgs = Math.max(
    1,
    options.maxPendingOutputMessages ?? DEFAULT_MAX_PENDING_OUTPUT_MESSAGES,
  );
  const maxInFlight = Math.max(1, options.maxInFlightRequests ?? DEFAULT_MAX_IN_FLIGHT_REQUESTS);
  const maxQueuedReqs = Math.max(1, options.maxQueuedRequests ?? DEFAULT_MAX_QUEUED_REQUESTS);
  const maxQueuedBytes = Math.max(
    1,
    options.maxQueuedRequestBytes ?? DEFAULT_MAX_QUEUED_REQUEST_BYTES,
  );
  const maxCtrlMsgs = Math.max(
    1,
    options.maxControlOutputMessages ?? DEFAULT_MAX_CONTROL_OUTPUT_MESSAGES,
  );
  const maxCtrlBytes = Math.max(
    1,
    options.maxControlOutputBytes ?? DEFAULT_MAX_CONTROL_OUTPUT_BYTES,
  );

  const reader = input.getReader();
  const decoder = new TextDecoder("utf-8");
  const writeController = new AbortController();

  const pendingOrdinaryLines: PendingInputItem[] = [];
  let pendingInputBytes = 0;
  const pendingControlResponses: PendingControlResponse[] = [];
  let pendingControlBytes = 0;
  let inFlightRequests = 0;
  let executingRequests = 0;
  const pendingTasks = new Set<Promise<void>>();
  let incompleteReason: string | undefined;

  let controlCapacityWaiter: (() => void) | null = null;
  let drainCheckCallback: (() => void) | null = null;
  let progressCallback: (() => void) | null = null;

  const notifyControlCapacity = () => controlCapacityWaiter?.();
  const notifyDrainCheck = () => drainCheckCallback?.();
  const notifyProgress = () => progressCallback?.();

  const output = new StdioOutputQueue(writeLine, writeController.signal, {
    onProgress: () => notifyProgress(),
    onCapacityChange: () => pumpAdmission(),
    onDrainCheck: () => notifyDrainCheck(),
    onFatalWriteError: (msg) => abortTransport(msg),
  });

  const isControlBufferFull = (): boolean =>
    pendingControlResponses.length >= maxCtrlMsgs || pendingControlBytes >= maxCtrlBytes;

  const hasRemainingWork = (): boolean =>
    pendingControlResponses.length > 0 ||
    pendingOrdinaryLines.length > 0 ||
    pendingTasks.size > 0 ||
    output.hasPending;

  const abortTransport = (reason: string) => {
    if (!incompleteReason) incompleteReason = reason;
    output.abortAndClear();
    if (!writeController.signal.aborted) writeController.abort();
    server.cancelSession(sessionId, reason);
    void reader.cancel().catch(() => undefined);
    pendingOrdinaryLines.length = 0;
    pendingInputBytes = 0;
    pendingControlResponses.length = 0;
    pendingControlBytes = 0;
    notifyControlCapacity();
    notifyDrainCheck();
  };

  const enqueueControlResponse = (payload: unknown) => {
    if (writeController.signal.aborted) return;
    const serialized = `${JSON.stringify(payload)}\n`;
    const byteLength = Buffer.byteLength(serialized, "utf8");
    if (
      pendingControlResponses.length === 0 &&
      output.canEnqueue(byteLength, maxOutBytes, maxOutMsgs)
    ) {
      void output.enqueueSerialized(serialized, byteLength);
      return;
    }
    pendingControlResponses.push({ serialized, byteLength });
    pendingControlBytes += byteLength;
  };

  const drainControlResponsesToOutput = () => {
    while (pendingControlResponses.length > 0 && !writeController.signal.aborted) {
      const head = pendingControlResponses[0];
      if (!head || !output.canEnqueue(head.byteLength, maxOutBytes, maxOutMsgs)) break;
      pendingControlResponses.shift();
      pendingControlBytes = Math.max(0, pendingControlBytes - head.byteLength);
      void output.enqueueSerialized(head.serialized, head.byteLength);
      if (!isControlBufferFull()) notifyControlCapacity();
    }
  };

  const canAdmitOrdinary = (): boolean => {
    if (writeController.signal.aborted || pendingControlResponses.length > 0) return false;
    if (pendingOrdinaryLines.length === 0 || inFlightRequests >= maxInFlight) return false;
    if (executingRequests === 0 && output.pendingCount === 0) return true;
    if (executingRequests + output.pendingCount >= maxOutMsgs) return false;
    return output.canEnqueue(1, maxOutBytes, maxOutMsgs);
  };

  const dispatchOrdinaryLine = (rawLine: string) => {
    inFlightRequests++;
    executingRequests++;
    const task = (async () => {
      let resp: unknown = null;
      try {
        const resolved = options.resolveScope ? options.resolveScope() : (options.scope ?? {});
        resp = await server.handleRawJson(rawLine, {
          ...resolved,
          sessionId: resolved.sessionId ?? sessionId,
          signal: options.signal ?? resolved.signal,
        });
      } finally {
        executingRequests = Math.max(0, executingRequests - 1);
      }
      if (resp !== null) await output.enqueue(resp);
    })()
      .catch(() => undefined)
      .finally(() => {
        inFlightRequests = Math.max(0, inFlightRequests - 1);
        pendingTasks.delete(task);
        notifyProgress();
        pumpAdmission();
        notifyDrainCheck();
      });
    pendingTasks.add(task);
  };

  const pumpAdmission = () => {
    drainControlResponsesToOutput();
    while (canAdmitOrdinary()) {
      const next = pendingOrdinaryLines.shift();
      if (!next) break;
      pendingInputBytes = Math.max(0, pendingInputBytes - next.byteLength);
      dispatchOrdinaryLine(next.raw);
    }
    notifyDrainCheck();
  };

  const handleIncomingLine = (trimmed: string) => {
    const classified = classifyIncomingStdioLine(trimmed);
    if (classified.kind === "cancel") {
      const queuedIdx = pendingOrdinaryLines.findIndex(
        (item) =>
          item.id !== null &&
          typeof item.id === typeof classified.requestId &&
          item.id === classified.requestId,
      );
      if (queuedIdx !== -1) {
        const [removed] = pendingOrdinaryLines.splice(queuedIdx, 1);
        if (removed) pendingInputBytes = Math.max(0, pendingInputBytes - removed.byteLength);
        enqueueControlResponse({
          jsonrpc: "2.0",
          id: classified.requestId,
          error: { code: -32000, message: "Request cancelled" },
        });
        return;
      }
      const resolved = options.resolveScope ? options.resolveScope() : (options.scope ?? {});
      void server
        .handleRawJson(trimmed, {
          ...resolved,
          sessionId: resolved.sessionId ?? sessionId,
          signal: options.signal ?? resolved.signal,
        })
        .catch(() => undefined);
      return;
    }

    if (
      pendingOrdinaryLines.length >= maxQueuedReqs ||
      (pendingOrdinaryLines.length > 0 &&
        pendingInputBytes + classified.byteLength > maxQueuedBytes)
    ) {
      if (classified.id !== null) {
        enqueueControlResponse({
          jsonrpc: "2.0",
          id: classified.id,
          error: { code: -32000, message: "Server overloaded: request queue full" },
        });
      }
      return;
    }

    pendingOrdinaryLines.push({
      id: classified.id,
      raw: classified.raw,
      byteLength: classified.byteLength,
    });
    pendingInputBytes += classified.byteLength;
  };

  const waitForControlCapacity = (): Promise<void> =>
    waitWithStallTimers({
      signal: writeController.signal,
      isDone: () => !isControlBufferFull(),
      stallTimeoutMs,
      stallReason: `Stdio output stalled for ${stallTimeoutMs}ms under backpressure`,
      registerWatchers: (check, onProgress) => {
        controlCapacityWaiter = check;
        progressCallback = onProgress;
      },
      clearWatchers: () => {
        controlCapacityWaiter = null;
        progressCallback = null;
      },
      onTimeout: (reason) => abortTransport(reason),
    });

  const onAbort = () => abortTransport("Stdio transport closed");
  if (options.signal) {
    if (options.signal.aborted) onAbort();
    else options.signal.addEventListener("abort", onAbort, { once: true });
  }

  let buffer = "";
  let droppingOversized = false;

  const processBufferedLines = () => {
    while (!writeController.signal.aborted && !isControlBufferFull()) {
      const nl = buffer.indexOf("\n");
      if (nl === -1) {
        if (Buffer.byteLength(buffer, "utf8") > MAX_STDIO_LINE_BYTES) {
          buffer = "";
          if (!droppingOversized) {
            droppingOversized = true;
            enqueueControlResponse({
              jsonrpc: "2.0",
              id: null,
              error: { code: JSONRPC_PARSE_ERROR, message: "Message exceeds max line size" },
            });
          }
        }
        break;
      }
      const raw = buffer.slice(0, nl);
      buffer = buffer.slice(nl + 1);
      if (droppingOversized) {
        droppingOversized = false;
        continue;
      }
      const trimmed = raw.trim();
      if (!trimmed) continue;
      if (Buffer.byteLength(trimmed, "utf8") > MAX_STDIO_LINE_BYTES) {
        enqueueControlResponse({
          jsonrpc: "2.0",
          id: null,
          error: { code: JSONRPC_PARSE_ERROR, message: "Message exceeds max line size" },
        });
        continue;
      }
      handleIncomingLine(trimmed);
    }
    pumpAdmission();
  };

  try {
    while (!options.signal?.aborted && !writeController.signal.aborted) {
      processBufferedLines();
      if (isControlBufferFull()) {
        await waitForControlCapacity();
        continue;
      }
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
    }

    buffer += decoder.decode();
    while (!options.signal?.aborted && !writeController.signal.aborted) {
      processBufferedLines();
      if (buffer.indexOf("\n") === -1) break;
      if (isControlBufferFull()) await waitForControlCapacity();
    }

    const tail = buffer.trim();
    if (!options.signal?.aborted && !writeController.signal.aborted && !droppingOversized && tail) {
      if (isControlBufferFull()) await waitForControlCapacity();
      if (!options.signal?.aborted && !writeController.signal.aborted) {
        if (Buffer.byteLength(tail, "utf8") > MAX_STDIO_LINE_BYTES) {
          enqueueControlResponse({
            jsonrpc: "2.0",
            id: null,
            error: { code: JSONRPC_PARSE_ERROR, message: "Message exceeds max line size" },
          });
        } else {
          handleIncomingLine(tail);
        }
        pumpAdmission();
      }
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // ignore
    }
    if (options.signal?.aborted) {
      abortTransport("Stdio transport closed");
    } else if (hasRemainingWork() && !writeController.signal.aborted) {
      pumpAdmission();
      await waitWithStallTimers({
        signal: writeController.signal,
        isDone: () => !hasRemainingWork(),
        stallTimeoutMs,
        stallReason: `Stdio output stalled for ${stallTimeoutMs}ms during EOF drain`,
        maxTimeoutMs: maxDrainTimeoutMs,
        maxReason: `Stdio EOF drain exceeded max ${maxDrainTimeoutMs}ms`,
        registerWatchers: (check, onProgress) => {
          drainCheckCallback = check;
          progressCallback = onProgress;
        },
        clearWatchers: () => {
          drainCheckCallback = null;
          progressCallback = null;
        },
        onTimeout: (reason) => abortTransport(reason),
      });
    }
    options.signal?.removeEventListener("abort", onAbort);
  }

  const complete = !incompleteReason && !output.truncatedFrame && !hasRemainingWork();
  return complete
    ? { complete: true, truncatedFrame: false }
    : {
        complete: false,
        truncatedFrame: output.truncatedFrame,
        reason: incompleteReason ?? "Stdio transport closed with pending output",
      };
}
