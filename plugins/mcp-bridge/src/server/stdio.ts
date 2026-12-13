import {
  JSONRPC_INVALID_REQUEST,
  JSONRPC_PARSE_ERROR,
  type McpCallScope,
  type McpProtocolServer,
} from "./protocol.ts";
import {
  type ClassifiedStdioLine,
  ControlResponseBuffer,
  classifyIncomingStdioLine,
  DEFAULT_MAX_CONTROL_OUTPUT_BYTES,
  DEFAULT_MAX_CONTROL_OUTPUT_MESSAGES,
  DEFAULT_MAX_DRAIN_TIMEOUT_MS,
  DEFAULT_MAX_IN_FLIGHT_REQUESTS,
  DEFAULT_MAX_PENDING_OUTPUT_BYTES,
  DEFAULT_MAX_PENDING_OUTPUT_MESSAGES,
  DEFAULT_MAX_QUEUED_REQUEST_BYTES,
  DEFAULT_MAX_QUEUED_REQUESTS,
  extractBufferedCancels,
  MAX_STDIO_LINE_BYTES,
  resolveStdioLimits,
  type StdioLimitInputs,
} from "./stdio-classify.ts";
import { StdioOutputQueue, type StdioWriteLineFn, waitWithStallTimers } from "./stdio-queue.ts";

export {
  DEFAULT_MAX_CONTROL_OUTPUT_BYTES,
  DEFAULT_MAX_CONTROL_OUTPUT_MESSAGES,
  DEFAULT_MAX_DRAIN_TIMEOUT_MS,
  DEFAULT_MAX_IN_FLIGHT_REQUESTS,
  DEFAULT_MAX_PENDING_OUTPUT_BYTES,
  DEFAULT_MAX_PENDING_OUTPUT_MESSAGES,
  DEFAULT_MAX_QUEUED_REQUEST_BYTES,
  DEFAULT_MAX_QUEUED_REQUESTS,
  MAX_STDIO_LINE_BYTES,
};

export interface ServeMcpStdioOptions extends StdioLimitInputs {
  scope?: McpCallScope;
  /** Optional dynamic scope resolver invoked per incoming request (e.g. live policy reload). */
  resolveScope?: () => McpCallScope;
  signal?: AbortSignal;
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

interface PendingOrdinaryResponse {
  serialized: string;
  byteLength: number;
  resolve: () => void;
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
  const {
    stallTimeoutMs,
    maxDrainTimeoutMs,
    maxOutBytes,
    maxOutMsgs,
    maxInFlight,
    maxQueuedReqs,
    maxQueuedBytes,
    maxCtrlMsgs,
    maxCtrlBytes,
  } = resolveStdioLimits(options);

  const reader = input.getReader();
  const decoder = new TextDecoder("utf-8");
  const writeController = new AbortController();

  const pendingOrdinaryLines: PendingInputItem[] = [];
  let pendingInputBytes = 0;
  const controlResponses = new ControlResponseBuffer(maxCtrlMsgs, maxCtrlBytes);
  const pendingOrdinaryResponses: PendingOrdinaryResponse[] = [];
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

  const hasRemainingWork = (): boolean =>
    controlResponses.length > 0 ||
    pendingOrdinaryResponses.length > 0 ||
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
    controlResponses.clear();
    while (pendingOrdinaryResponses.length > 0) {
      pendingOrdinaryResponses.shift()?.resolve();
    }
    notifyControlCapacity();
    notifyDrainCheck();
  };

  const drainOutboundToOutput = () => {
    while (!writeController.signal.aborted) {
      const ctrl = controlResponses.peek();
      if (ctrl && output.canEnqueue(ctrl.byteLength, maxOutBytes, maxOutMsgs)) {
        controlResponses.shift();
        void output.enqueueSerialized(ctrl.serialized, ctrl.byteLength);
        if (!controlResponses.isHardFull()) notifyControlCapacity();
        continue;
      }
      if (controlResponses.length === 0) {
        const ord = pendingOrdinaryResponses[0];
        if (ord && output.canEnqueue(ord.byteLength, maxOutBytes, maxOutMsgs)) {
          pendingOrdinaryResponses.shift();
          void output.enqueueSerialized(ord.serialized, ord.byteLength).then(ord.resolve);
          continue;
        }
      }
      break;
    }
  };

  const enqueueControlError = (
    id: string | number | null,
    code: number,
    message: string,
    droppable: boolean,
  ) => {
    if (writeController.signal.aborted) return;
    const serialized = `${JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } })}\n`;
    const byteLength = Buffer.byteLength(serialized, "utf8");
    if (controlResponses.length === 0 && output.canEnqueue(byteLength, maxOutBytes, maxOutMsgs)) {
      void output.enqueueSerialized(serialized, byteLength);
      return;
    }
    controlResponses.push(serialized, byteLength, droppable);
  };

  const enqueueOrdinaryResponse = (payload: unknown): Promise<void> => {
    if (writeController.signal.aborted) return Promise.resolve();
    const serialized = `${JSON.stringify(payload)}\n`;
    const byteLength = Buffer.byteLength(serialized, "utf8");
    if (
      controlResponses.length === 0 &&
      pendingOrdinaryResponses.length === 0 &&
      output.canEnqueue(byteLength, maxOutBytes, maxOutMsgs)
    ) {
      return output.enqueueSerialized(serialized, byteLength);
    }
    return new Promise<void>((resolve) => {
      pendingOrdinaryResponses.push({ serialized, byteLength, resolve });
      drainOutboundToOutput();
    });
  };

  const canAdmitOrdinary = (): boolean => {
    if (
      writeController.signal.aborted ||
      controlResponses.length > 0 ||
      pendingOrdinaryResponses.length > 0
    ) {
      return false;
    }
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
      if (resp !== null) await enqueueOrdinaryResponse(resp);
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
    drainOutboundToOutput();
    while (canAdmitOrdinary()) {
      const next = pendingOrdinaryLines.shift();
      if (!next) break;
      pendingInputBytes = Math.max(0, pendingInputBytes - next.byteLength);
      dispatchOrdinaryLine(next.raw);
    }
    notifyDrainCheck();
  };

  const handleCancelLine = (classified: Extract<ClassifiedStdioLine, { kind: "cancel" }>) => {
    const queuedIdx = pendingOrdinaryLines.findIndex(
      (item) =>
        item.id !== null &&
        typeof item.id === typeof classified.requestId &&
        item.id === classified.requestId,
    );
    if (queuedIdx !== -1) {
      const [removed] = pendingOrdinaryLines.splice(queuedIdx, 1);
      if (removed) pendingInputBytes = Math.max(0, pendingInputBytes - removed.byteLength);
      enqueueControlError(classified.requestId, -32000, "Request cancelled", true);
      return;
    }
    const resolved = options.resolveScope ? options.resolveScope() : (options.scope ?? {});
    void server
      .handleRawJson(classified.raw, {
        ...resolved,
        sessionId: resolved.sessionId ?? sessionId,
        signal: options.signal ?? resolved.signal,
      })
      .catch(() => undefined);
  };

  const handleIncomingLine = (trimmed: string) => {
    const classified = classifyIncomingStdioLine(trimmed);
    if (classified.kind === "cancel") {
      handleCancelLine(classified);
      return;
    }
    if (classified.kind === "notification") {
      return;
    }
    if (classified.kind === "parse_error") {
      enqueueControlError(null, JSONRPC_PARSE_ERROR, "Parse error", false);
      return;
    }
    if (classified.kind === "invalid_request") {
      enqueueControlError(classified.id, JSONRPC_INVALID_REQUEST, "Invalid Request", false);
      return;
    }

    if (
      pendingOrdinaryLines.length >= maxQueuedReqs ||
      (pendingOrdinaryLines.length > 0 &&
        pendingInputBytes + classified.byteLength > maxQueuedBytes)
    ) {
      enqueueControlError(classified.id, -32000, "Server overloaded: request queue full", false);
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
      isDone: () => !controlResponses.isHardFull(),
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
    while (!writeController.signal.aborted && !controlResponses.isHardFull()) {
      const nl = buffer.indexOf("\n");
      if (nl === -1) {
        if (Buffer.byteLength(buffer, "utf8") > MAX_STDIO_LINE_BYTES) {
          buffer = "";
          if (!droppingOversized) {
            droppingOversized = true;
            enqueueControlError(null, JSONRPC_PARSE_ERROR, "Message exceeds max line size", false);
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
        enqueueControlError(null, JSONRPC_PARSE_ERROR, "Message exceeds max line size", false);
        continue;
      }
      handleIncomingLine(trimmed);
    }
    if (!writeController.signal.aborted && controlResponses.isHardFull() && !droppingOversized) {
      buffer = extractBufferedCancels(buffer, handleCancelLine);
    }
    pumpAdmission();
  };

  try {
    while (!options.signal?.aborted && !writeController.signal.aborted) {
      processBufferedLines();
      if (controlResponses.isHardFull()) {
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
      if (controlResponses.isHardFull()) await waitForControlCapacity();
    }

    const tail = buffer.trim();
    if (!options.signal?.aborted && !writeController.signal.aborted && !droppingOversized && tail) {
      if (controlResponses.isHardFull()) await waitForControlCapacity();
      if (!options.signal?.aborted && !writeController.signal.aborted) {
        if (Buffer.byteLength(tail, "utf8") > MAX_STDIO_LINE_BYTES) {
          enqueueControlError(null, JSONRPC_PARSE_ERROR, "Message exceeds max line size", false);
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
