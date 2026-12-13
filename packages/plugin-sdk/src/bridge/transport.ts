import type { Subprocess } from "bun";
import {
  BridgeOutboundQueue,
  type OutboundEntry,
  type OutboundQueueLimits,
} from "./outbound-queue.ts";
import { BridgeOutboundWriter } from "./outbound-writer.ts";
import {
  BRIDGE_INVALID_REQUEST,
  BRIDGE_SERVER_ERROR,
  type BridgeIncomingNotificationHandler,
  type BridgeIncomingRequestHandler,
  BridgeRpcError,
  DEFAULT_BRIDGE_GRACEFUL_KILL_MS,
  DEFAULT_BRIDGE_MAX_CONCURRENT_HOST_CALLS,
  DEFAULT_BRIDGE_REQUEST_TIMEOUT_MS,
  redactBridgeSecrets,
} from "./protocol.ts";
import {
  appendBoundedStderr,
  encodeBridgeLine,
  formatChildRpcErrorPayload,
  parseBridgeIncomingFrame,
  pumpBridgeStderr,
  pumpBridgeStdout,
  reapBridgeProcessGroup,
  waitForProcessExit,
} from "./transport-io.ts";

export type { BridgeIncomingNotificationHandler, BridgeIncomingRequestHandler };

export interface OutOfProcessTransportOptions {
  pluginId: string;
  cmd: string[];
  cwd?: string;
  env: Record<string, string>;
  secretsToRedact?: readonly string[];
  defaultRequestTimeoutMs?: number;
  gracefulKillTimeoutMs?: number;
  maxConcurrentHostCalls?: number;
  outboundLimits?: OutboundQueueLimits;
  onIncomingRequest: BridgeIncomingRequestHandler;
  onIncomingNotification?: BridgeIncomingNotificationHandler;
  onUnexpectedExit?: (code: number | null, stderrTail: string) => void;
}

type OutboundRequestState = "queued" | "sending" | "sent";

interface PendingHostRequest {
  state: OutboundRequestState;
  outboundEntry: OutboundEntry;
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  cleanupAbort?: () => void;
}

/**
 * Bidirectional NDJSON JSON-RPC 2.0 stdio transport for out-of-process plugins.
 * Isolates child in its own process group (`detached: true`), enforces bounded outbound
 * capacity with real stdin backpressure, tracks queued/sending/sent request states so
 * cancelled or timed-out queued requests are never written to stdin, and reaps surviving
 * process groups (including stubborn grandchildren) on stop or crash.
 */
export class OutOfProcessTransport {
  private readonly options: OutOfProcessTransportOptions;
  private readonly defaultRequestTimeoutMs: number;
  private readonly gracefulKillTimeoutMs: number;
  private readonly maxConcurrentHostCalls: number;
  private readonly pending = new Map<number, PendingHostRequest>();
  private readonly inFlightWaiters = new Set<() => void>();
  private readonly outbound: BridgeOutboundQueue;
  private readonly writer: BridgeOutboundWriter;
  private proc: Subprocess<"pipe", "pipe", "pipe"> | null = null;
  private nextId = 1;
  private inFlightHostCalls = 0;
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
    this.maxConcurrentHostCalls =
      options.maxConcurrentHostCalls ?? DEFAULT_BRIDGE_MAX_CONCURRENT_HOST_CALLS;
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
        if (entry.kind !== "request" || entry.requestId === undefined) return;
        const req = this.pending.get(entry.requestId);
        if (req) req.state = "sent";
      },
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
    return this.inFlightHostCalls;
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
    void pumpBridgeStdout(proc.stdout, (line) => this.handleIncomingLine(line));
    void pumpBridgeStderr(proc.stderr, (chunk) => {
      this.stderrBuf = appendBoundedStderr(this.stderrBuf, chunk);
    });
    void proc.exited.then((code) => {
      this.exited = true;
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
    });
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
    } else {
      this.enqueueControl("notifications/cancelled", { requestId: id, reason });
    }
    entry.reject(err);
    this.notifyInFlightWaiters();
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
    const serialized = encodeBridgeLine({
      jsonrpc: "2.0",
      method,
      ...(params !== undefined ? { params } : {}),
    });
    const entry = this.outbound.enqueueEvent(serialized);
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

  private hasActiveInFlight(): boolean {
    return (this.isAlive && this.pending.size > 0) || this.inFlightHostCalls > 0;
  }

  private notifyInFlightWaiters(): void {
    if (this.inFlightWaiters.size === 0) return;
    for (const check of Array.from(this.inFlightWaiters)) check();
  }

  shutdown(reason = "Plugin stopped"): Promise<void> {
    if (this.shutdownPromise) return this.shutdownPromise;
    this.closing = true;
    this.shutdownPromise = this.performShutdown(reason);
    return this.shutdownPromise;
  }

  private async performShutdown(reason: string): Promise<void> {
    const proc = this.proc;
    if (!proc) return;
    const pid = proc.pid;

    this.cancelAllPending(reason);
    this.outbound.dropAllEvents();

    if (!this.exited) {
      if (!this.writer.isSending) {
        this.enqueueControl("plugin/shutdown", { reason }, true);
        await this.writer.waitForIdleBounded(Math.min(150, this.gracefulKillTimeoutMs));
      }
      this.outbound.clear();
      this.writer.endStdinSafely(proc);
      await waitForProcessExit(proc, this.gracefulKillTimeoutMs);
    }

    this.outbound.clear();
    if (this.crashCleanupPromise) {
      await this.crashCleanupPromise;
    } else {
      await reapBridgeProcessGroup(pid, this.gracefulKillTimeoutMs);
    }
  }

  private enqueueControl(method: string, params?: unknown, force = false): boolean {
    if (!this.proc || this.exited) return false;
    const serialized = encodeBridgeLine({
      jsonrpc: "2.0",
      method,
      ...(params !== undefined ? { params } : {}),
    });
    const entry = this.outbound.enqueueControl(serialized, force);
    if (!entry) return false;
    this.writer.schedule();
    return true;
  }

  private sendResponse(payload: Record<string, unknown>): void {
    if (!this.proc || this.exited) return;
    const entry = this.outbound.enqueueResponse(encodeBridgeLine(payload));
    if (entry) this.writer.schedule();
  }

  private sendErrorResponse(id: string | number | null, code: number, message: string): void {
    this.sendResponse({ jsonrpc: "2.0", id, error: { code, message } });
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

  private handleIncomingLine(trimmed: string): void {
    const frame = parseBridgeIncomingFrame(trimmed, BRIDGE_SERVER_ERROR);
    if (!frame) return;

    if (frame.kind === "invalid_request_id") {
      this.sendErrorResponse(null, BRIDGE_INVALID_REQUEST, "Invalid Request");
      return;
    }

    if (frame.kind === "request") {
      void this.handleChildRequest(frame.id, frame.method, frame.params);
      return;
    }

    if (frame.kind === "notification") {
      try {
        this.options.onIncomingNotification?.(frame.method, frame.params);
      } catch {
        // Isolate notification errors.
      }
      return;
    }

    const entry = this.pending.get(frame.id);
    if (!entry) return;
    this.pending.delete(frame.id);
    clearTimeout(entry.timer);
    entry.cleanupAbort?.();
    if (frame.kind === "response_error") {
      const safeMessage = redactBridgeSecrets(frame.message, this.options.secretsToRedact ?? []);
      entry.reject(new BridgeRpcError(frame.code, safeMessage));
    } else {
      entry.resolve(frame.result);
    }
    this.notifyInFlightWaiters();
  }

  private async handleChildRequest(
    id: string | number | null,
    method: string,
    params: unknown,
  ): Promise<void> {
    if (this.closing && method !== "host/log") {
      this.sendErrorResponse(id, BRIDGE_SERVER_ERROR, "Plugin is shutting down");
      return;
    }
    if (this.inFlightHostCalls >= this.maxConcurrentHostCalls) {
      this.sendErrorResponse(id, BRIDGE_SERVER_ERROR, "Too many concurrent host RPC requests");
      return;
    }
    this.inFlightHostCalls++;
    try {
      const result = await this.options.onIncomingRequest(method, params);
      this.sendResponse({ jsonrpc: "2.0", id, result: result ?? null });
    } catch (err) {
      this.sendResponse(formatChildRpcErrorPayload(id, err));
    } finally {
      this.inFlightHostCalls = Math.max(0, this.inFlightHostCalls - 1);
      this.notifyInFlightWaiters();
    }
  }
}
