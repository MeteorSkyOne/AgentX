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
  MAX_STDIO_LINE_BYTES,
  resolveStdioLimits,
  type StdioLimitInputs,
} from "./stdio-classify.ts";
import {
  IndexedInputQueue,
  StdioOutputQueue,
  type StdioWriteLineFn,
  waitWithStallTimers,
} from "./stdio-queue.ts";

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
} from "./stdio-classify.ts";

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

type DeferredStdioItem = Exclude<ClassifiedStdioLine, { kind: "cancel" | "notification" }>;

interface PendingOrdinaryResponse {
  serialized: string;
  byteLength: number;
  resolve: () => void;
}

/**
 * Serves NDJSON MCP JSON-RPC 2.0 over arbitrary readable/writable streams (e.g. process stdin/stdout).
 * Unifies parse-once O(n) input classification, O(1) indexed cancellation, strict control/output
 * byte & count bounds, explicit overload termination under sustained backpressure with active calls,
 * and progress-aware EOF draining with frame truncation detection.
 */
export async function serveMcpStdio(
  server: McpProtocolServer,
  input: ReadableStream<Uint8Array>,
  writeLine: StdioWriteLineFn,
  options: ServeMcpStdioOptions = {},
): Promise<ServeMcpStdioResult> {
  const sessionId = options.scope?.sessionId ?? `stdio:${crypto.randomUUID()}`;
  const lim = resolveStdioLimits(options);
  const { maxOutBytes, maxOutMsgs, maxQueuedReqs, maxQueuedBytes } = lim;

  const reader = input.getReader();
  const decoder = new TextDecoder("utf-8");
  const writeController = new AbortController();

  const pendingOrdinary = new IndexedInputQueue<string>();
  const parsedQueue = new IndexedInputQueue<DeferredStdioItem>();
  const controlResponses = new ControlResponseBuffer(lim.maxCtrlMsgs, lim.maxCtrlBytes);
  const pendingOrdinaryResponses: PendingOrdinaryResponse[] = [];
  let inFlightRequests = 0;
  let executingRequests = 0;
  const pendingTasks = new Set<Promise<void>>();
  let incompleteReason: string | undefined;

  let parsedCapacityWaiter: (() => void) | null = null;
  let drainCheckCallback: (() => void) | null = null;
  let progressCallback: (() => void) | null = null;
  const notifyParsedCapacity = () => parsedCapacityWaiter?.();
  const notifyDrainCheck = () => drainCheckCallback?.();
  const notifyProgress = () => progressCallback?.();

  let buffer = "";
  let bufferPos = 0;
  let droppingOversized = false;

  const output = new StdioOutputQueue(writeLine, writeController.signal, {
    onProgress: () => notifyProgress(),
    onCapacityChange: () => pumpAdmission(),
    onDrainCheck: () => notifyDrainCheck(),
    onFatalWriteError: (msg) => abortTransport(msg),
  });

  const hasRemainingWork = (): boolean =>
    controlResponses.length > 0 ||
    pendingOrdinaryResponses.length > 0 ||
    pendingOrdinary.length > 0 ||
    parsedQueue.length > 0 ||
    pendingTasks.size > 0 ||
    output.hasPending;

  const abortTransport = (reason: string) => {
    if (!incompleteReason) incompleteReason = reason;
    output.abortAndClear();
    if (!writeController.signal.aborted) writeController.abort();
    server.cancelSession(sessionId, reason);
    void reader.cancel().catch(() => undefined);
    buffer = "";
    bufferPos = 0;
    pendingOrdinary.clear();
    parsedQueue.clear();
    controlResponses.clear();
    while (pendingOrdinaryResponses.length > 0) {
      pendingOrdinaryResponses.shift()?.resolve();
    }
    notifyParsedCapacity();
    notifyDrainCheck();
  };

  const drainOutboundToOutput = () => {
    while (!writeController.signal.aborted) {
      const ctrl = controlResponses.peek();
      if (ctrl && output.canEnqueue(ctrl.byteLength, maxOutBytes, maxOutMsgs)) {
        controlResponses.shift();
        void output.enqueueSerialized(ctrl.serialized, ctrl.byteLength);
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

  const tryEnqueueControlError = (
    id: string | number | null,
    code: number,
    message: string,
    droppable: boolean,
  ): boolean => {
    if (writeController.signal.aborted) return true;
    const serialized = `${JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } })}\n`;
    const byteLength = Buffer.byteLength(serialized, "utf8");
    if (controlResponses.length === 0 && output.canEnqueue(byteLength, maxOutBytes, maxOutMsgs)) {
      void output.enqueueSerialized(serialized, byteLength);
      return true;
    }
    return controlResponses.push(serialized, byteLength, droppable);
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

  const tryCommitClassified = (item: DeferredStdioItem): boolean => {
    switch (item.kind) {
      case "parse_error":
        return tryEnqueueControlError(null, JSONRPC_PARSE_ERROR, "Parse error", false);
      case "invalid_request":
        return tryEnqueueControlError(item.id, JSONRPC_INVALID_REQUEST, "Invalid Request", false);
      case "oversized_error":
        return tryEnqueueControlError(
          null,
          JSONRPC_PARSE_ERROR,
          "Message exceeds max line size",
          false,
        );
      case "request":
        if (pendingOrdinary.canAccept(item.byteLength, maxQueuedReqs, maxQueuedBytes)) {
          pendingOrdinary.push(item.raw, item.byteLength, item.id);
          return true;
        }
        return tryEnqueueControlError(
          item.id,
          -32000,
          "Server overloaded: request queue full",
          false,
        );
    }
  };

  const drainParsedQueue = () => {
    while (!writeController.signal.aborted) {
      const head = parsedQueue.peek();
      if (!head || !tryCommitClassified(head)) break;
      parsedQueue.shift();
    }
    if (!parsedQueue.isFull(maxQueuedReqs, maxQueuedBytes)) notifyParsedCapacity();
  };

  const canAdmitOrdinary = (): boolean => {
    if (
      writeController.signal.aborted ||
      controlResponses.length > 0 ||
      parsedQueue.length > 0 ||
      pendingOrdinaryResponses.length > 0
    ) {
      return false;
    }
    if (pendingOrdinary.length === 0 || inFlightRequests >= lim.maxInFlight) return false;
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
    drainParsedQueue();
    drainOutboundToOutput();
    while (canAdmitOrdinary()) {
      const nextRaw = pendingOrdinary.shift();
      if (nextRaw === undefined) break;
      dispatchOrdinaryLine(nextRaw);
    }
    notifyDrainCheck();
  };

  const handleCancelLine = (classified: Extract<ClassifiedStdioLine, { kind: "cancel" }>) => {
    if (
      parsedQueue.cancelById(classified.requestId) ||
      pendingOrdinary.cancelById(classified.requestId)
    ) {
      tryEnqueueControlError(classified.requestId, -32000, "Request cancelled", true);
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

  const admitOrDefer = (item: DeferredStdioItem) => {
    if (parsedQueue.length === 0 && tryCommitClassified(item)) return;
    parsedQueue.push(item, item.byteLength, item.kind === "request" ? item.id : null);
  };

  const ingestSingleLine = (trimmed: string) => {
    if (Buffer.byteLength(trimmed, "utf8") > MAX_STDIO_LINE_BYTES) {
      admitOrDefer({ kind: "oversized_error", byteLength: 64 });
      return;
    }
    const classified = classifyIncomingStdioLine(trimmed);
    if (classified.kind === "notification") return;
    if (classified.kind === "cancel") {
      handleCancelLine(classified);
      return;
    }
    admitOrDefer(classified);
  };

  const ingestBuffer = () => {
    while (!writeController.signal.aborted && !parsedQueue.isFull(maxQueuedReqs, maxQueuedBytes)) {
      const nl = buffer.indexOf("\n", bufferPos);
      if (nl === -1) {
        if (bufferPos > 0) {
          buffer = buffer.slice(bufferPos);
          bufferPos = 0;
        }
        if (Buffer.byteLength(buffer, "utf8") > MAX_STDIO_LINE_BYTES) {
          buffer = "";
          if (!droppingOversized) {
            droppingOversized = true;
            admitOrDefer({ kind: "oversized_error", byteLength: 64 });
          }
        }
        break;
      }
      const raw = buffer.slice(bufferPos, nl);
      bufferPos = nl + 1;
      if (droppingOversized) {
        droppingOversized = false;
        continue;
      }
      const trimmed = raw.trim();
      if (!trimmed) continue;
      ingestSingleLine(trimmed);
    }
    if (bufferPos >= 4096 || bufferPos === buffer.length) {
      buffer = buffer.slice(bufferPos);
      bufferPos = 0;
    }
    pumpAdmission();
    if (
      !writeController.signal.aborted &&
      parsedQueue.isFull(maxQueuedReqs, maxQueuedBytes) &&
      server.activeCallCount > 0
    ) {
      abortTransport(
        "Stdio session overloaded: input, output, and control capacity exhausted with active tool calls",
      );
    }
  };

  const waitForParsedCapacity = (): Promise<void> =>
    waitWithStallTimers({
      signal: writeController.signal,
      isDone: () => !parsedQueue.isFull(maxQueuedReqs, maxQueuedBytes),
      stallTimeoutMs: lim.stallTimeoutMs,
      stallReason: `Stdio output stalled for ${lim.stallTimeoutMs}ms under backpressure`,
      registerWatchers: (check, onProgress) => {
        parsedCapacityWaiter = check;
        progressCallback = onProgress;
      },
      clearWatchers: () => {
        parsedCapacityWaiter = null;
        progressCallback = null;
      },
      onTimeout: (reason) => abortTransport(reason),
    });

  const onAbort = () => abortTransport("Stdio transport closed");
  if (options.signal) {
    if (options.signal.aborted) onAbort();
    else options.signal.addEventListener("abort", onAbort, { once: true });
  }

  try {
    while (!options.signal?.aborted && !writeController.signal.aborted) {
      ingestBuffer();
      if (writeController.signal.aborted) break;
      if (parsedQueue.isFull(maxQueuedReqs, maxQueuedBytes)) {
        await waitForParsedCapacity();
        continue;
      }
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
    }

    buffer += decoder.decode();
    while (!options.signal?.aborted && !writeController.signal.aborted) {
      ingestBuffer();
      if (writeController.signal.aborted || buffer.indexOf("\n", bufferPos) === -1) break;
      if (parsedQueue.isFull(maxQueuedReqs, maxQueuedBytes)) await waitForParsedCapacity();
    }

    const tail = buffer.slice(bufferPos).trim();
    if (!options.signal?.aborted && !writeController.signal.aborted && !droppingOversized && tail) {
      if (parsedQueue.isFull(maxQueuedReqs, maxQueuedBytes)) await waitForParsedCapacity();
      if (!options.signal?.aborted && !writeController.signal.aborted) {
        ingestSingleLine(tail);
        pumpAdmission();
      }
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {}
    if (options.signal?.aborted) {
      abortTransport("Stdio transport closed");
    } else if (hasRemainingWork() && !writeController.signal.aborted) {
      pumpAdmission();
      await waitWithStallTimers({
        signal: writeController.signal,
        isDone: () => !hasRemainingWork(),
        stallTimeoutMs: lim.stallTimeoutMs,
        stallReason: `Stdio output stalled for ${lim.stallTimeoutMs}ms during EOF drain`,
        maxTimeoutMs: lim.maxDrainTimeoutMs,
        maxReason: `Stdio EOF drain exceeded max ${lim.maxDrainTimeoutMs}ms`,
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
