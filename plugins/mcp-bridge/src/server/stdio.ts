import {
  JSONRPC_INVALID_REQUEST,
  JSONRPC_PARSE_ERROR,
  type McpCallScope,
  type McpProtocolServer,
} from "./protocol.ts";
import { combineAbortSignals } from "./protocol-wire.ts";
import {
  type ClassifiedStdioLine,
  classifyIncomingStdioLine,
  MAX_STDIO_LINE_BYTES,
  resolveStdioLimits,
  type StdioLimitInputs,
  typedRequestKey,
} from "./stdio-classify.ts";
import {
  IndexedInputQueue,
  StdioOutboundStager,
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
  const sessionId = options.scope?.sessionId?.trim() || `stdio:${crypto.randomUUID()}`;
  const lim = resolveStdioLimits(options);
  const { maxOutBytes, maxOutMsgs, maxQueuedReqs, maxQueuedBytes } = lim;

  const reader = input.getReader();
  const decoder = new TextDecoder("utf-8");
  const writeController = new AbortController();

  const pendingOrdinary = new IndexedInputQueue<string>();
  const parsedQueue = new IndexedInputQueue<DeferredStdioItem>();
  let stalledParsedItem: DeferredStdioItem | null = null;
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
  const outbound = new StdioOutboundStager(
    output,
    writeController.signal,
    maxOutBytes,
    maxOutMsgs,
    lim.maxCtrlMsgs,
    lim.maxCtrlBytes,
  );

  const isParsedSaturated = (): boolean =>
    stalledParsedItem !== null || parsedQueue.isFull(maxQueuedReqs, maxQueuedBytes);

  const hasRemainingWork = (): boolean =>
    outbound.hasPending ||
    pendingOrdinary.length > 0 ||
    parsedQueue.length > 0 ||
    stalledParsedItem !== null ||
    pendingTasks.size > 0 ||
    output.hasPending;

  const abortTransport = (reason: string) => {
    if (!incompleteReason) incompleteReason = reason;
    output.abortAndClear();
    if (!writeController.signal.aborted) writeController.abort(new Error(reason));
    server.cancelSession(sessionId, reason);
    void reader.cancel().catch(() => undefined);
    buffer = "";
    bufferPos = 0;
    pendingOrdinary.clear();
    parsedQueue.clear();
    stalledParsedItem = null;
    outbound.clear();
    notifyParsedCapacity();
    notifyDrainCheck();
  };

  const tryCommitClassified = (item: DeferredStdioItem): boolean => {
    switch (item.kind) {
      case "parse_error":
        return outbound.tryEnqueueControlError(null, JSONRPC_PARSE_ERROR, "Parse error", false);
      case "invalid_request":
        return outbound.tryEnqueueControlError(
          item.id,
          JSONRPC_INVALID_REQUEST,
          "Invalid Request",
          false,
        );
      case "oversized_error":
        return outbound.tryEnqueueControlError(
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
        return outbound.tryEnqueueControlError(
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
      if (head) {
        if (!tryCommitClassified(head)) break;
        parsedQueue.shift();
        continue;
      }
      if (stalledParsedItem) {
        if (!tryCommitClassified(stalledParsedItem)) break;
        stalledParsedItem = null;
        continue;
      }
      break;
    }
    if (
      !writeController.signal.aborted &&
      stalledParsedItem &&
      parsedQueue.canAccept(stalledParsedItem.byteLength, maxQueuedReqs, maxQueuedBytes)
    ) {
      parsedQueue.push(
        stalledParsedItem,
        stalledParsedItem.byteLength,
        stalledParsedItem.kind === "request" ? stalledParsedItem.id : null,
      );
      stalledParsedItem = null;
    }
    if (!isParsedSaturated()) notifyParsedCapacity();
  };

  const canAdmitOrdinary = (): boolean => {
    if (
      writeController.signal.aborted ||
      outbound.hasPending ||
      parsedQueue.length > 0 ||
      stalledParsedItem !== null
    ) {
      return false;
    }
    if (pendingOrdinary.length === 0 || inFlightRequests >= lim.maxInFlight) return false;
    if (executingRequests === 0 && output.pendingCount === 0) return true;
    if (executingRequests + output.pendingCount >= maxOutMsgs) return false;
    return output.canEnqueue(1, maxOutBytes, maxOutMsgs);
  };

  const resolveTransportScope = (): McpCallScope => {
    const resolved = options.resolveScope ? options.resolveScope() : (options.scope ?? {});
    return {
      ...resolved,
      sessionId,
      signal: combineAbortSignals(writeController.signal, options.signal, resolved.signal),
    };
  };

  const dispatchOrdinaryLine = (rawLine: string) => {
    inFlightRequests++;
    executingRequests++;
    const task = (async () => {
      let resp: unknown = null;
      try {
        resp = await server.handleRawJson(rawLine, resolveTransportScope());
      } finally {
        executingRequests = Math.max(0, executingRequests - 1);
      }
      if (resp !== null) await outbound.enqueueOrdinaryResponse(resp);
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
    outbound.drainToOutput();
    drainParsedQueue();
    outbound.drainToOutput();
    while (canAdmitOrdinary()) {
      const nextRaw = pendingOrdinary.shift();
      if (nextRaw === undefined) break;
      dispatchOrdinaryLine(nextRaw);
    }
    notifyDrainCheck();
  };

  const cancelStalledParsed = (requestId: string | number): boolean => {
    if (
      stalledParsedItem?.kind === "request" &&
      stalledParsedItem.id !== null &&
      typedRequestKey(stalledParsedItem.id) === typedRequestKey(requestId)
    ) {
      stalledParsedItem = null;
      if (!isParsedSaturated()) notifyParsedCapacity();
      return true;
    }
    return false;
  };

  const handleCancelLine = (classified: Extract<ClassifiedStdioLine, { kind: "cancel" }>) => {
    if (
      parsedQueue.cancelById(classified.requestId) ||
      cancelStalledParsed(classified.requestId) ||
      pendingOrdinary.cancelById(classified.requestId)
    ) {
      outbound.tryEnqueueControlError(classified.requestId, -32000, "Request cancelled", true);
      return;
    }
    void server.handleRawJson(classified.raw, resolveTransportScope()).catch(() => undefined);
  };

  const admitOrDefer = (item: DeferredStdioItem) => {
    if (parsedQueue.length === 0 && !stalledParsedItem && tryCommitClassified(item)) return;
    if (
      !stalledParsedItem &&
      parsedQueue.canAccept(item.byteLength, maxQueuedReqs, maxQueuedBytes)
    ) {
      parsedQueue.push(item, item.byteLength, item.kind === "request" ? item.id : null);
      return;
    }
    stalledParsedItem = item;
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
    while (!writeController.signal.aborted && !isParsedSaturated()) {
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
      isParsedSaturated() &&
      server.activeCallCountForSession(sessionId) > 0
    ) {
      abortTransport(
        "Stdio session overloaded: input, output, and control capacity exhausted with active tool calls",
      );
    }
  };

  const waitForParsedCapacity = (): Promise<void> =>
    waitWithStallTimers({
      signal: writeController.signal,
      isDone: () => !isParsedSaturated(),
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
      if (isParsedSaturated()) {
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
      if (isParsedSaturated()) await waitForParsedCapacity();
    }

    const tail = buffer.slice(bufferPos).trim();
    if (!options.signal?.aborted && !writeController.signal.aborted && !droppingOversized && tail) {
      while (isParsedSaturated() && !options.signal?.aborted && !writeController.signal.aborted) {
        await waitForParsedCapacity();
      }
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
    if (!writeController.signal.aborted) {
      writeController.abort(new Error("Stdio transport closed"));
    }
    if (incompleteReason || hasRemainingWork()) {
      server.cancelSession(sessionId, incompleteReason ?? "Stdio transport closed");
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
