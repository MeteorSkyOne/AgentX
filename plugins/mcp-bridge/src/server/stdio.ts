import { JSONRPC_PARSE_ERROR, type McpCallScope, type McpProtocolServer } from "./protocol.ts";
import {
  extractExactRequestId,
  parseCancelledRequestId,
  StdioOutputQueue,
  type StdioWriteLineFn,
} from "./stdio-queue.ts";

export const MAX_STDIO_LINE_BYTES = 16 * 1024 * 1024;
export const DEFAULT_MAX_PENDING_OUTPUT_BYTES = 4 * 1024 * 1024;
export const DEFAULT_MAX_PENDING_OUTPUT_MESSAGES = 8;
export const DEFAULT_MAX_IN_FLIGHT_REQUESTS = 8;
export const DEFAULT_MAX_QUEUED_REQUESTS = 256;
export const DEFAULT_MAX_QUEUED_REQUEST_BYTES = 2 * 1024 * 1024;
export const DEFAULT_MAX_DRAIN_TIMEOUT_MS = 60_000;

export interface ServeMcpStdioOptions {
  scope?: McpCallScope;
  /** Optional dynamic scope resolver invoked per incoming request (e.g. live policy reload). */
  resolveScope?: () => McpCallScope;
  signal?: AbortSignal;
  /** Idle write-stall timeout during EOF drain (resets whenever output makes progress). Default: 2000ms. */
  drainTimeoutMs?: number;
  /** Hard upper bound for EOF drain even while making continuous progress. Default: 60000ms. */
  maxDrainTimeoutMs?: number;
  /** High-water mark in UTF-8 bytes for queued outbound responses before pausing ordinary admission. */
  maxPendingOutputBytes?: number;
  /** High-water mark in count for queued outbound responses before pausing ordinary admission. */
  maxPendingOutputMessages?: number;
  /** Max concurrent ordinary requests in flight (held until response write completes). */
  maxInFlightRequests?: number;
  /** Max raw ordinary request lines buffered ahead of admission before pausing stdin reads. */
  maxQueuedRequests?: number;
  /** Max UTF-8 bytes of raw ordinary request lines buffered ahead of admission. */
  maxQueuedRequestBytes?: number;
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
  raw: string;
  byteLength: number;
}

/**
 * Serves NDJSON MCP JSON-RPC 2.0 over arbitrary readable/writable streams (e.g. process stdin/stdout).
 * Applies bounded output byte/count backpressure and bounded in-flight admission so stalled stdout
 * never causes unbounded memory growth, while keeping `notifications/cancelled`, SIGTERM/SIGINT,
 * and progress-aware EOF draining responsive and frame-integrity-checked.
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
  const maxPendingOutputBytes = Math.max(
    1,
    options.maxPendingOutputBytes ?? DEFAULT_MAX_PENDING_OUTPUT_BYTES,
  );
  const maxPendingOutputMessages = Math.max(
    1,
    options.maxPendingOutputMessages ?? DEFAULT_MAX_PENDING_OUTPUT_MESSAGES,
  );
  const maxInFlightRequests = Math.max(
    1,
    options.maxInFlightRequests ?? DEFAULT_MAX_IN_FLIGHT_REQUESTS,
  );
  const maxQueuedRequests = Math.max(1, options.maxQueuedRequests ?? DEFAULT_MAX_QUEUED_REQUESTS);
  const maxQueuedRequestBytes = Math.max(
    1,
    options.maxQueuedRequestBytes ?? DEFAULT_MAX_QUEUED_REQUEST_BYTES,
  );

  const reader = input.getReader();
  const decoder = new TextDecoder("utf-8");
  const writeController = new AbortController();

  const pendingOrdinaryLines: PendingInputItem[] = [];
  let pendingInputBytes = 0;
  let inFlightRequests = 0;
  const pendingTasks = new Set<Promise<void>>();
  let incompleteReason: string | undefined;

  let inputCapacityWaiter: (() => void) | null = null;
  let drainCheckCallback: (() => void) | null = null;
  let progressCallback: (() => void) | null = null;

  const notifyInputCapacity = () => {
    const fn = inputCapacityWaiter;
    inputCapacityWaiter = null;
    fn?.();
  };
  const notifyDrainCheck = () => drainCheckCallback?.();
  const notifyProgress = () => progressCallback?.();

  const output = new StdioOutputQueue(writeLine, writeController.signal, {
    onProgress: () => notifyProgress(),
    onCapacityChange: () => pumpAdmission(),
    onDrainCheck: () => notifyDrainCheck(),
    onFatalWriteError: (msg) => abortTransport(msg),
  });

  const hasRemainingWork = (): boolean =>
    pendingOrdinaryLines.length > 0 || pendingTasks.size > 0 || output.hasPending;

  const abortTransport = (reason: string) => {
    if (!incompleteReason) incompleteReason = reason;
    output.abortAndClear();
    if (!writeController.signal.aborted) {
      writeController.abort();
    }
    server.cancelSession(sessionId, reason);
    void reader.cancel().catch(() => undefined);
    pendingOrdinaryLines.length = 0;
    pendingInputBytes = 0;
    notifyInputCapacity();
    notifyDrainCheck();
  };

  const canAdmitOrdinary = (): boolean => {
    if (writeController.signal.aborted) return false;
    if (pendingOrdinaryLines.length === 0) return false;
    if (inFlightRequests >= maxInFlightRequests) return false;
    if (inFlightRequests === 0 && output.pendingCount === 0) return true;
    if (output.pendingBytes >= maxPendingOutputBytes) return false;
    if (output.pendingCount >= maxPendingOutputMessages) return false;
    return true;
  };

  const dispatchOrdinaryLine = (rawLine: string) => {
    inFlightRequests++;
    const task = (async () => {
      const resolved = options.resolveScope ? options.resolveScope() : (options.scope ?? {});
      const resp = await server.handleRawJson(rawLine, {
        ...resolved,
        sessionId: resolved.sessionId ?? sessionId,
        signal: options.signal ?? resolved.signal,
      });
      if (resp !== null) {
        await output.enqueue(resp);
      }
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
    while (canAdmitOrdinary()) {
      const next = pendingOrdinaryLines.shift();
      if (!next) break;
      pendingInputBytes = Math.max(0, pendingInputBytes - next.byteLength);
      notifyInputCapacity();
      dispatchOrdinaryLine(next.raw);
    }
    notifyDrainCheck();
  };

  const handleIncomingLine = (trimmed: string) => {
    const cancelTargetId = parseCancelledRequestId(trimmed);
    if (cancelTargetId !== null) {
      const queuedIdx = pendingOrdinaryLines.findIndex((item) => {
        const id = extractExactRequestId(item.raw);
        return id !== null && typeof id === typeof cancelTargetId && id === cancelTargetId;
      });
      if (queuedIdx !== -1) {
        const [removed] = pendingOrdinaryLines.splice(queuedIdx, 1);
        if (removed) {
          pendingInputBytes = Math.max(0, pendingInputBytes - removed.byteLength);
          notifyInputCapacity();
        }
        void output.enqueue({
          jsonrpc: "2.0",
          id: cancelTargetId,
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

    const byteLength = Buffer.byteLength(trimmed, "utf8");
    pendingOrdinaryLines.push({ raw: trimmed, byteLength });
    pendingInputBytes += byteLength;
  };

  const waitForInputCapacity = async (): Promise<void> => {
    while (
      !options.signal?.aborted &&
      !writeController.signal.aborted &&
      (pendingOrdinaryLines.length >= maxQueuedRequests ||
        pendingInputBytes >= maxQueuedRequestBytes)
    ) {
      await new Promise<void>((resolve) => {
        inputCapacityWaiter = resolve;
      });
    }
  };

  const onAbort = () => abortTransport("Stdio transport closed");
  if (options.signal) {
    if (options.signal.aborted) onAbort();
    else options.signal.addEventListener("abort", onAbort, { once: true });
  }

  let buffer = "";
  let droppingOversized = false;

  try {
    while (!options.signal?.aborted && !writeController.signal.aborted) {
      await waitForInputCapacity();
      if (options.signal?.aborted || writeController.signal.aborted) break;

      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      while (true) {
        const nl = buffer.indexOf("\n");
        if (nl === -1) {
          if (Buffer.byteLength(buffer, "utf8") > MAX_STDIO_LINE_BYTES) {
            buffer = "";
            if (!droppingOversized) {
              droppingOversized = true;
              void output.enqueue({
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
          void output.enqueue({
            jsonrpc: "2.0",
            id: null,
            error: { code: JSONRPC_PARSE_ERROR, message: "Message exceeds max line size" },
          });
          continue;
        }
        handleIncomingLine(trimmed);
      }
      pumpAdmission();
    }

    const tail = (buffer + decoder.decode()).trim();
    if (!options.signal?.aborted && !writeController.signal.aborted && !droppingOversized && tail) {
      if (Buffer.byteLength(tail, "utf8") > MAX_STDIO_LINE_BYTES) {
        void output.enqueue({
          jsonrpc: "2.0",
          id: null,
          error: { code: JSONRPC_PARSE_ERROR, message: "Message exceeds max line size" },
        });
      } else {
        handleIncomingLine(tail);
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
      await new Promise<void>((resolve) => {
        let settled = false;
        let stallTimer: ReturnType<typeof setTimeout> | undefined;
        let hardTimer: ReturnType<typeof setTimeout> | undefined;

        const finish = () => {
          if (settled) return;
          settled = true;
          if (stallTimer !== undefined) clearTimeout(stallTimer);
          if (hardTimer !== undefined) clearTimeout(hardTimer);
          drainCheckCallback = null;
          progressCallback = null;
          writeController.signal.removeEventListener("abort", finish);
          resolve();
        };

        const resetStallTimer = () => {
          if (settled) return;
          if (stallTimer !== undefined) clearTimeout(stallTimer);
          stallTimer = setTimeout(() => {
            abortTransport(`Stdio output stalled for ${stallTimeoutMs}ms during EOF drain`);
            finish();
          }, stallTimeoutMs);
        };

        drainCheckCallback = () => {
          if (!hasRemainingWork()) finish();
        };
        progressCallback = () => resetStallTimer();
        writeController.signal.addEventListener("abort", finish, { once: true });

        if (!hasRemainingWork() || writeController.signal.aborted) {
          finish();
          return;
        }
        resetStallTimer();
        hardTimer = setTimeout(() => {
          abortTransport(`Stdio EOF drain exceeded max ${maxDrainTimeoutMs}ms`);
          finish();
        }, maxDrainTimeoutMs);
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
