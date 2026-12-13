import type { Subprocess } from "bun";
import { BridgeChildRpcGate } from "./child-rpc.ts";
import { BridgeOutboundQueue } from "./outbound-queue.ts";
import { BridgeOutboundWriter } from "./outbound-writer.ts";
import {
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
  encodeBridgeLine,
  pumpBridgeStderr,
  pumpBridgeStdout,
  waitForProcessExit,
} from "./transport-io.ts";
import {
  BridgeShutdownDeadlineHub,
  dispatchBridgeIncomingLine,
  executeTransportShutdown,
  type PendingHostRequest,
  rejectAllPendingRequests,
  type TransportShutdownOptions,
  waitForSignalOrCondition,
} from "./transport-shutdown.ts";

export type {
  BridgeIncomingNotificationHandler,
  BridgeIncomingRequestHandler,
  OutOfProcessTransportOptions,
};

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
  private readonly deadlineHub = new BridgeShutdownDeadlineHub();
  private proc: Subprocess<"pipe", "pipe", "pipe"> | null = null;
  private nextId = 1;
  private stderrBuf = "";
  private closing = false;
  private exited = false;
  private broken = false;
  private stdoutClosed = false;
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
      isExited: () => this.isTransportClosed,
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
      onWriteError: (err) => {
        const msg = err instanceof Error ? err.message : String(err);
        this.handleBrokenTransport(`Broken stdin pipe: ${msg}`);
      },
    });
    this.childRpc = new BridgeChildRpcGate({
      outbound: this.outbound,
      maxConcurrent: options.maxConcurrentHostCalls ?? DEFAULT_BRIDGE_MAX_CONCURRENT_HOST_CALLS,
      responseTimeoutMs: this.defaultRequestTimeoutMs,
      isAliveForResponse: () => this.proc !== null && !this.isTransportClosed,
      isClosing: () => this.closing,
      isBroken: () => this.broken || this.stdoutClosed,
      hasPendingHostRequests: () => this.pending.size > 0,
      scheduleWrite: () => this.writer.schedule(),
      onInFlightChanged: () => this.notifyInFlightWaiters(),
      onResponseSaturation: (reason) => {
        this.handleBrokenTransport(reason);
      },
      onIncomingRequest: options.onIncomingRequest,
    });
  }

  get pid(): number | null {
    return this.proc?.pid ?? null;
  }

  private get isTransportClosed(): boolean {
    return this.exited || this.broken || this.stdoutClosed;
  }

  get isAlive(): boolean {
    return (
      this.proc !== null && !this.closing && !this.isTransportClosed && this.proc.exitCode === null
    );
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
    void pumpBridgeStdout(proc.stdout, (line) => this.handleIncomingLine(line)).finally(
      async () => {
        if (this.closing || this.exited || this.broken) return;
        this.stdoutClosed = true;
        this.freezeQueues(
          new BridgeRpcError(
            BRIDGE_SERVER_ERROR,
            `Out-of-process plugin "${this.options.pluginId}" transport failed: Child stdout closed unexpectedly`,
          ),
          true,
        );
        // Brief settle window so an immediately following process exit preserves exit code & stderr.
        await waitForProcessExit(proc, 25);
        if (!this.closing && !this.exited && !this.broken) {
          this.handleBrokenTransport("Child stdout closed unexpectedly");
        }
      },
    );
    void pumpBridgeStderr(proc.stderr, (chunk) => {
      this.stderrBuf = appendBoundedStderr(this.stderrBuf, chunk);
    });
    void proc.exited.then((code) => {
      this.exited = true;
      this.freezeQueues(
        new BridgeRpcError(
          BRIDGE_SERVER_ERROR,
          `Out-of-process plugin "${this.options.pluginId}" exited unexpectedly`,
        ),
      );
      if (!this.closing && !this.broken) {
        this.crashCleanupPromise = this.deadlineHub.reapProcessGroup(
          proc.pid,
          this.gracefulKillTimeoutMs,
        );
        this.options.onUnexpectedExit?.(code, this.stderrTail);
      }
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
      this.childRpc.notifyCapacity();
      this.writer.schedule();
    });
  }

  notify(method: string, params?: unknown): boolean {
    if (!this.proc || this.isTransportClosed) return false;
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

  waitForInFlight(signal?: AbortSignal): Promise<void> {
    return waitForSignalOrCondition(this.inFlightWaiters, () => !this.hasActiveInFlight(), signal);
  }

  shutdown(reason = "Plugin stopped", options?: TransportShutdownOptions): Promise<void> {
    this.deadlineHub.attach(options);
    if (this.shutdownPromise) return this.shutdownPromise;
    this.closing = true;
    this.childRpc.notifyCapacity();
    this.shutdownPromise = this.performShutdown(reason);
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
      this.flushDeferredCancels();
    } else if (
      !this.isTransportClosed &&
      !this.enqueueControl("notifications/cancelled", { requestId: id, reason })
    ) {
      this.deferredCancels.set(id, reason);
      this.writer.schedule();
    }
    entry.reject(err);
    this.notifyInFlightWaiters();
    this.childRpc.notifyCapacity();
  }

  private flushDeferredCancels(): void {
    if (this.deferredCancels.size === 0 || !this.proc || this.isTransportClosed) return;
    let enqueued = false;
    for (const [requestId, reason] of Array.from(this.deferredCancels.entries())) {
      if (!this.enqueueControl("notifications/cancelled", { requestId, reason })) {
        break;
      }
      this.deferredCancels.delete(requestId);
      enqueued = true;
    }
    if (enqueued) this.writer.schedule();
  }

  private hasActiveInFlight(): boolean {
    return (this.isAlive && this.pending.size > 0) || this.childRpc.inFlightCount > 0;
  }

  private notifyInFlightWaiters(): void {
    if (this.inFlightWaiters.size === 0) return;
    for (const check of Array.from(this.inFlightWaiters)) check();
  }

  private async performShutdown(reason: string): Promise<void> {
    if (!this.proc) return;
    try {
      await executeTransportShutdown({
        proc: this.proc,
        reason,
        gracefulKillTimeoutMs: this.gracefulKillTimeoutMs,
        getDeadlineAt: () => this.deadlineHub.getDeadlineAt(),
        onDeadlineChange: (cb) => this.deadlineHub.subscribe(cb),
        crashCleanupPromise: this.crashCleanupPromise,
        processTracker: this.options.processTracker,
        outbound: this.outbound,
        writer: this.writer,
        isExited: () => this.exited,
        isBroken: () => this.broken || this.stdoutClosed,
        hasDeferredCancels: () => this.deferredCancels.size > 0,
        cancelAllPending: (r) => this.cancelAllPending(r),
        flushDeferredCancels: () => this.flushDeferredCancels(),
        clearDeferredCancels: () => this.deferredCancels.clear(),
        enqueueShutdownControl: (r) => {
          this.enqueueControl("plugin/shutdown", { reason: r }, true);
        },
        clearChildRpc: () => this.childRpc.clearPendingAndNotify(),
      });
    } finally {
      this.deadlineHub.dispose();
    }
  }

  private handleBrokenTransport(reason: string): void {
    if (this.broken) return;
    this.broken = true;
    this.freezeQueues(
      new BridgeRpcError(
        BRIDGE_SERVER_ERROR,
        `Out-of-process plugin "${this.options.pluginId}" transport failed: ${reason}`,
      ),
    );
    const proc = this.proc;
    if (proc && !this.exited && !this.closing) {
      this.crashCleanupPromise ??= this.deadlineHub.reapProcessGroup(
        proc.pid,
        Math.min(this.gracefulKillTimeoutMs, 200),
      );
      this.options.onUnexpectedExit?.(null, reason);
    }
  }

  private freezeQueues(err: Error, queuedOnly = false): void {
    this.deferredCancels.clear();
    this.outbound.clear();
    rejectAllPendingRequests(this.pending, this.outbound, err, queuedOnly);
    this.childRpc.clearPendingAndNotify();
    this.notifyInFlightWaiters();
  }

  private enqueueControl(method: string, params?: unknown, force = false): boolean {
    if (!this.proc || this.isTransportClosed) return false;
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

  private handleIncomingLine(trimmed: string): void | Promise<void> {
    return dispatchBridgeIncomingLine(trimmed, {
      childRpc: this.childRpc,
      pending: this.pending,
      secretsToRedact: this.options.secretsToRedact ?? [],
      onIncomingNotification: this.options.onIncomingNotification,
      notifyInFlightWaiters: () => this.notifyInFlightWaiters(),
    });
  }
}
