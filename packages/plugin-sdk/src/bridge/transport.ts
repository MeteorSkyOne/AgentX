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

export type BridgeIncomingRequestHandler = (
  method: string,
  params: unknown,
) => unknown | Promise<unknown>;

export type BridgeIncomingNotificationHandler = (method: string, params: unknown) => void;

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
      const settleCancel = (reason: string, err: Error) => {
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
        reject(err);
      };

      const timer = setTimeout(() => {
        settleCancel(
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
        const onAbort = () => {
          settleCancel(
            "Cancelled by host",
            new BridgeRpcError(BRIDGE_SERVER_ERROR, "Request cancelled"),
          );
        };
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
    for (const [id, entry] of Array.from(this.pending.entries())) {
      const prevState = entry.state;
      this.pending.delete(id);
      clearTimeout(entry.timer);
      entry.cleanupAbort?.();
      if (prevState === "queued") {
        this.outbound.remove(entry.outboundEntry);
      } else {
        this.enqueueControl("notifications/cancelled", { requestId: id, reason });
      }
      entry.reject(new BridgeRpcError(BRIDGE_SERVER_ERROR, reason));
    }
  }

  async waitForInFlight(signal?: AbortSignal): Promise<void> {
    if (this.pending.size === 0) return;
    await new Promise<void>((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearInterval(poll);
        signal?.removeEventListener("abort", finish);
        resolve();
      };
      const poll = setInterval(() => {
        if (this.pending.size === 0 || !this.isAlive) finish();
      }, 15);
      signal?.addEventListener("abort", finish, { once: true });
      if (signal?.aborted || this.pending.size === 0) finish();
    });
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

  private rejectAllPending(err: Error): void {
    for (const [id, entry] of Array.from(this.pending.entries())) {
      this.pending.delete(id);
      clearTimeout(entry.timer);
      entry.cleanupAbort?.();
      this.outbound.remove(entry.outboundEntry);
      entry.reject(err);
    }
  }

  private handleIncomingLine(trimmed: string): void {
    const frame = parseBridgeIncomingFrame(trimmed, BRIDGE_SERVER_ERROR);
    if (!frame) return;

    if (frame.kind === "invalid_request_id") {
      this.sendResponse({
        jsonrpc: "2.0",
        id: null,
        error: { code: BRIDGE_INVALID_REQUEST, message: "Invalid Request" },
      });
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
  }

  private async handleChildRequest(
    id: string | number | null,
    method: string,
    params: unknown,
  ): Promise<void> {
    if (this.inFlightHostCalls >= this.maxConcurrentHostCalls) {
      this.sendResponse({
        jsonrpc: "2.0",
        id,
        error: { code: BRIDGE_SERVER_ERROR, message: "Too many concurrent host RPC requests" },
      });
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
    }
  }
}
