import type { Subprocess } from "bun";
import { BridgeChildRpcGate } from "./child-rpc.ts";
import { BridgeOutboundQueue, type OutboundEntry } from "./outbound-queue.ts";
import { BridgeOutboundWriter } from "./outbound-writer.ts";
import {
  BRIDGE_INVALID_REQUEST,
  BRIDGE_SERVER_ERROR,
  type BridgeIncomingNotificationHandler,
  type BridgeIncomingRequestHandler,
  BridgeRpcError,
  DEFAULT_BRIDGE_GRACEFUL_KILL_MS,
  DEFAULT_BRIDGE_MAX_CONCURRENT_HOST_CALLS,
  DEFAULT_BRIDGE_MAX_OUTBOUND_MESSAGES,
  DEFAULT_BRIDGE_REQUEST_TIMEOUT_MS,
  type OutOfProcessTransportOptions,
  redactBridgeSecrets,
} from "./protocol.ts";
import {
  appendBoundedStderr,
  computeBridgeGracefulDeadline,
  encodeBridgeLine,
  parseBridgeIncomingFrame,
  pumpBridgeStderr,
  pumpBridgeStdout,
  reapBridgeProcessGroup,
  waitForProcessExit,
} from "./transport-io.ts";

export type {
  BridgeIncomingNotificationHandler,
  BridgeIncomingRequestHandler,
  OutOfProcessTransportOptions,
};

interface PendingHostRequest {
  state: "queued" | "sending" | "sent";
  outboundEntry: OutboundEntry;
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  cleanupAbort?: () => void;
}

/**
 * Bidirectional NDJSON JSON-RPC 2.0 stdio transport for out-of-process plugins.
 * Enforces unified global outbound budgets with real stdin backpressure, reliable
 * cancel delivery across bursts, admission-coupled host RPC response delivery, and
 * detached process-group reaping on stop or crash.
 */
export class OutOfProcessTransport {
  private readonly options: OutOfProcessTransportOptions;
  private readonly defaultRequestTimeoutMs: number;
  private readonly gracefulKillTimeoutMs: number;
  private readonly maxPendingRequests: number;
  private readonly pending = new Map<number, PendingHostRequest>();
  private readonly deferredCancels = new Map<number, string>();
  private readonly inFlightWaiters = new Set<() => void>();
  private readonly outbound: BridgeOutboundQueue;
  private readonly writer: BridgeOutboundWriter;
  private readonly childRpc: BridgeChildRpcGate;
  private proc: Subprocess<"pipe", "pipe", "pipe"> | null = null;
  private nextId = 1;
  private stderrBuf = "";
  private closing = false;
  private exited = false;
  private shutdownPromise?: Promise<void>;
  private crashCleanupPromise?: Promise<void>;

  constructor(options: OutOfProcessTransportOptions) {
    this.options = options;
    this.defaultRequestTimeoutMs =
      options.defaultRequestTimeoutMs ?? DEFAULT_BRIDGE_REQUEST_TIMEOUT_MS;
    this.gracefulKillTimeoutMs = options.gracefulKillTimeoutMs ?? DEFAULT_BRIDGE_GRACEFUL_KILL_MS;
    this.maxPendingRequests =
      options.maxPendingRequests ??
      options.outboundLimits?.maxMessages ??
      DEFAULT_BRIDGE_MAX_OUTBOUND_MESSAGES;
    this.outbound = new BridgeOutboundQueue(options.outboundLimits);
    this.writer = new BridgeOutboundWriter(this.outbound, {
      getProc: () => this.proc,
      isExited: () => this.exited,
      beforeSendEntry: (entry) => {
        if (entry.kind !== "request" || entry.requestId === undefined) return true;
        const req = this.pending.get(entry.requestId);
        if (!req) return false;
        req.state = "sending";
        return true;
      },
      afterSendEntry: (entry) => {
        if (entry.kind === "request" && entry.requestId !== undefined) {
          const req = this.pending.get(entry.requestId);
          if (req) req.state = "sent";
        }
        this.flushDeferredCancels();
        this.childRpc.notifyCapacity();
      },
    });
    this.childRpc = new BridgeChildRpcGate({
      outbound: this.outbound,
      maxConcurrent: options.maxConcurrentHostCalls ?? DEFAULT_BRIDGE_MAX_CONCURRENT_HOST_CALLS,
      responseTimeoutMs: this.defaultRequestTimeoutMs,
      isAliveForResponse: () => this.proc !== null && !this.exited,
      isClosing: () => this.closing,
      scheduleWrite: () => this.writer.schedule(),
      onInFlightChanged: () => this.notifyInFlightWaiters(),
      onResponseSaturation: (reason) => {
        void this.shutdown(reason);
        this.options.onUnexpectedExit?.(null, reason);
      },
      onIncomingRequest: options.onIncomingRequest,
    });
  }

  get pid(): number | null {
    return this.proc?.pid ?? null;
  }

  get isAlive(): boolean {
    return this.proc !== null && !this.closing && !this.exited && this.proc.exitCode === null;
  }

  get inFlightCount(): number {
    return this.pending.size;
  }

  get inFlightHostCallCount(): number {
    return this.childRpc.inFlightCount;
  }

  get outboundQueuedBytes(): number {
    return this.outbound.bytes;
  }

  get outboundQueuedCount(): number {
    return this.outbound.count;
  }

  get droppedEventCount(): number {
    return this.outbound.droppedEventCount;
  }

  get stderrTail(): string {
    return redactBridgeSecrets(this.stderrBuf.trim(), this.options.secretsToRedact ?? []);
  }

  start(): void {
    if (this.proc) return;
    const proc = Bun.spawn(this.options.cmd, {
      cwd: this.options.cwd,
      env: this.options.env,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      detached: true,
    });
    this.proc = proc;
    this.options.processTracker?.register(proc.pid);
    void pumpBridgeStdout(proc.stdout, (line) => this.handleIncomingLine(line));
    void pumpBridgeStderr(proc.stderr, (chunk) => {
      this.stderrBuf = appendBoundedStderr(this.stderrBuf, chunk);
    });
    void proc.exited.then((code) => {
      this.exited = true;
      this.deferredCancels.clear();
      this.outbound.clear();
      this.rejectAllPending(
        new BridgeRpcError(
          BRIDGE_SERVER_ERROR,
          `Out-of-process plugin "${this.options.pluginId}" exited unexpectedly`,
        ),
      );
      if (!this.closing) {
        this.crashCleanupPromise = reapBridgeProcessGroup(proc.pid, this.gracefulKillTimeoutMs);
        this.options.onUnexpectedExit?.(code, this.stderrTail);
      }
      this.notifyInFlightWaiters();
      this.childRpc.notifyCapacity();
    });
  }

  async request(
    method: string,
    params?: unknown,
    options?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<unknown> {
    if (!this.isAlive) {
      throw new BridgeRpcError(
        BRIDGE_SERVER_ERROR,
        `Out-of-process plugin "${this.options.pluginId}" is not running`,
      );
    }
    if (options?.signal?.aborted) {
      throw new BridgeRpcError(BRIDGE_SERVER_ERROR, "Request cancelled");
    }
    if (this.pending.size >= this.maxPendingRequests) {
      throw new BridgeRpcError(
        BRIDGE_SERVER_ERROR,
        `Out-of-process plugin "${this.options.pluginId}" has too many pending requests`,
      );
    }

    const id = this.nextId++;
    const timeoutMs = Math.max(50, options?.timeoutMs ?? this.defaultRequestTimeoutMs);
    const serialized = encodeBridgeLine({
      jsonrpc: "2.0",
      id,
      method,
      ...(params !== undefined ? { params } : {}),
    });

    const outboundEntry = this.outbound.enqueueRequest(id, serialized);
    if (!outboundEntry) {
      throw new BridgeRpcError(
        BRIDGE_SERVER_ERROR,
        `Out-of-process plugin "${this.options.pluginId}" outbound queue is full`,
      );
    }

    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.settlePendingCancel(
          id,
          `Request "${method}" timed out after ${timeoutMs}ms`,
          new BridgeRpcError(
            BRIDGE_SERVER_ERROR,
            `Out-of-process plugin "${this.options.pluginId}" method "${method}" timed out after ${timeoutMs}ms`,
          ),
        );
      }, timeoutMs);

      let cleanupAbort: (() => void) | undefined;
      if (options?.signal) {
        const sig = options.signal;
        const onAbort = () =>
          this.settlePendingCancel(
            id,
            "Cancelled by host",
            new BridgeRpcError(BRIDGE_SERVER_ERROR, "Request cancelled"),
          );
        sig.addEventListener("abort", onAbort, { once: true });
        cleanupAbort = () => sig.removeEventListener("abort", onAbort);
      }

      this.pending.set(id, {
        state: "queued",
        outboundEntry,
        resolve,
        reject,
        timer,
        cleanupAbort,
      });
      this.writer.schedule();
    });
  }

  notify(method: string, params?: unknown): boolean {
    if (!this.proc || this.exited) return false;
    if (
      method === "notifications/cancelled" ||
      method === "plugin/quiesce" ||
      method === "plugin/shutdown"
    ) {
      return this.enqueueControl(method, params, method === "plugin/shutdown");
    }
    const entry = this.outbound.enqueueEvent(
      encodeBridgeLine({
        jsonrpc: "2.0",
        method,
        ...(params !== undefined ? { params } : {}),
      }),
    );
    if (!entry) return false;
    this.writer.schedule();
    return true;
  }

  cancelAllPending(reason: string): void {
    const err = new BridgeRpcError(BRIDGE_SERVER_ERROR, reason);
    for (const id of Array.from(this.pending.keys())) {
      this.settlePendingCancel(id, reason, err);
    }
  }

  async waitForInFlight(signal?: AbortSignal): Promise<void> {
    if (!this.hasActiveInFlight() || signal?.aborted) return;
    await new Promise<void>((resolve) => {
      let done = false;
      const check = () => {
        if (done) return;
        if (signal?.aborted || !this.hasActiveInFlight()) {
          done = true;
          this.inFlightWaiters.delete(check);
          signal?.removeEventListener("abort", check);
          resolve();
        }
      };
      this.inFlightWaiters.add(check);
      signal?.addEventListener("abort", check, { once: true });
      check();
    });
  }

  shutdown(reason = "Plugin stopped", options?: { deadlineAt?: number }): Promise<void> {
    if (this.shutdownPromise) return this.shutdownPromise;
    this.closing = true;
    this.childRpc.notifyCapacity();
    this.shutdownPromise = this.performShutdown(reason, options?.deadlineAt);
    return this.shutdownPromise;
  }

  private settlePendingCancel(id: number, reason: string, err: Error): void {
    const entry = this.pending.get(id);
    if (!entry) return;
    const prevState = entry.state;
    this.pending.delete(id);
    clearTimeout(entry.timer);
    entry.cleanupAbort?.();
    if (prevState === "queued") {
      this.outbound.remove(entry.outboundEntry);
    } else if (!this.enqueueControl("notifications/cancelled", { requestId: id, reason })) {
      this.deferredCancels.set(id, reason);
      this.writer.schedule();
    }
    entry.reject(err);
    this.notifyInFlightWaiters();
    this.childRpc.notifyCapacity();
  }

  private flushDeferredCancels(): void {
    if (this.deferredCancels.size === 0 || !this.proc || this.exited) return;
    for (const [requestId, reason] of Array.from(this.deferredCancels.entries())) {
      if (!this.enqueueControl("notifications/cancelled", { requestId, reason })) {
        break;
      }
      this.deferredCancels.delete(requestId);
    }
  }

  private hasActiveInFlight(): boolean {
    return (this.isAlive && this.pending.size > 0) || this.childRpc.inFlightCount > 0;
  }

  private notifyInFlightWaiters(): void {
    if (this.inFlightWaiters.size === 0) return;
    for (const check of Array.from(this.inFlightWaiters)) check();
  }

  private async performShutdown(reason: string, deadlineAt?: number): Promise<void> {
    const proc = this.proc;
    if (!proc) return;
    const pid = proc.pid;

    this.cancelAllPending(reason);
    this.deferredCancels.clear();
    this.outbound.dropAllEvents();

    const gracefulDeadline = computeBridgeGracefulDeadline(this.gracefulKillTimeoutMs, deadlineAt);
    if (!this.exited) {
      const rem = gracefulDeadline - Date.now();
      if (!this.writer.isSending && rem > 30) {
        this.enqueueControl("plugin/shutdown", { reason }, true);
        await this.writer.waitForIdleBounded(Math.min(120, Math.floor(rem * 0.2)));
      }
      this.outbound.clear();
      this.writer.endStdinSafely(proc);
      const coopWaitMs = Math.max(
        0,
        Math.min(200, Math.floor((gracefulDeadline - Date.now()) * 0.25)),
      );
      if (coopWaitMs > 0) await waitForProcessExit(proc, coopWaitMs);
    }

    this.deferredCancels.clear();
    this.outbound.clear();
    await (this.crashCleanupPromise ??
      reapBridgeProcessGroup(pid, Math.max(0, gracefulDeadline - Date.now()), deadlineAt));
    this.options.processTracker?.unregister(pid);
  }

  private enqueueControl(method: string, params?: unknown, force = false): boolean {
    if (!this.proc || this.exited) return false;
    const entry = this.outbound.enqueueControl(
      encodeBridgeLine({
        jsonrpc: "2.0",
        method,
        ...(params !== undefined ? { params } : {}),
      }),
      force,
    );
    if (!entry) return false;
    this.writer.schedule();
    return true;
  }

  private rejectAllPending(err: Error): void {
    for (const [id, entry] of Array.from(this.pending.entries())) {
      this.pending.delete(id);
      clearTimeout(entry.timer);
      entry.cleanupAbort?.();
      this.outbound.remove(entry.outboundEntry);
      entry.reject(err);
    }
    this.notifyInFlightWaiters();
  }

  private handleIncomingLine(trimmed: string): void | Promise<void> {
    const frame = parseBridgeIncomingFrame(trimmed, BRIDGE_SERVER_ERROR);
    if (!frame) return;

    if (frame.kind === "invalid_request_id") {
      this.childRpc.sendBestEffortError(null, BRIDGE_INVALID_REQUEST, "Invalid Request");
      return;
    }
    if (frame.kind === "notification") {
      try {
        this.options.onIncomingNotification?.(frame.method, frame.params);
      } catch {}
      return;
    }
    if (frame.kind === "request") {
      return this.childRpc.admit(frame.id, frame.method, frame.params);
    }

    const entry = this.pending.get(frame.id);
    if (!entry) return;
    this.pending.delete(frame.id);
    clearTimeout(entry.timer);
    entry.cleanupAbort?.();
    if (frame.kind === "response_error") {
      entry.reject(
        new BridgeRpcError(
          frame.code,
          redactBridgeSecrets(frame.message, this.options.secretsToRedact ?? []),
        ),
      );
    } else {
      entry.resolve(frame.result);
    }
    this.notifyInFlightWaiters();
  }
}
