import type { Subprocess } from "bun";
import {
  BRIDGE_INTERNAL_ERROR,
  BRIDGE_INVALID_REQUEST,
  BRIDGE_METHOD_NOT_FOUND,
  BRIDGE_SERVER_ERROR,
  BridgeRpcError,
  DEFAULT_BRIDGE_GRACEFUL_KILL_MS,
  DEFAULT_BRIDGE_MAX_CONCURRENT_HOST_CALLS,
  DEFAULT_BRIDGE_REQUEST_TIMEOUT_MS,
  redactBridgeSecrets,
} from "./protocol.ts";
import {
  appendBoundedStderr,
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
  onIncomingRequest: BridgeIncomingRequestHandler;
  onIncomingNotification?: BridgeIncomingNotificationHandler;
  onUnexpectedExit?: (code: number | null, stderrTail: string) => void;
}

interface PendingHostRequest {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  cleanupAbort?: () => void;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Bidirectional NDJSON JSON-RPC 2.0 stdio transport for out-of-process plugins.
 * Isolates child in its own process group (`detached: true`), enforces line size and
 * concurrency bounds, supports AbortSignal cancellation (`notifications/cancelled`),
 * and reaps surviving process groups (including stubborn grandchildren) on stop or crash.
 */
export class OutOfProcessTransport {
  private readonly options: OutOfProcessTransportOptions;
  private readonly defaultRequestTimeoutMs: number;
  private readonly gracefulKillTimeoutMs: number;
  private readonly maxConcurrentHostCalls: number;
  private readonly pending = new Map<number, PendingHostRequest>();
  private proc: Subprocess<"pipe", "pipe", "pipe"> | null = null;
  private nextId = 1;
  private inFlightHostCalls = 0;
  private stderrBuf = "";
  private closing = false;
  private exited = false;
  private shutdownPromise?: Promise<void>;
  private crashCleanupPromise?: Promise<void>;
  private writeChain: Promise<void> = Promise.resolve();

  constructor(options: OutOfProcessTransportOptions) {
    this.options = options;
    this.defaultRequestTimeoutMs =
      options.defaultRequestTimeoutMs ?? DEFAULT_BRIDGE_REQUEST_TIMEOUT_MS;
    this.gracefulKillTimeoutMs = options.gracefulKillTimeoutMs ?? DEFAULT_BRIDGE_GRACEFUL_KILL_MS;
    this.maxConcurrentHostCalls =
      options.maxConcurrentHostCalls ?? DEFAULT_BRIDGE_MAX_CONCURRENT_HOST_CALLS;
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
      const diag = this.stderrTail ? ` (stderr: ${this.stderrTail})` : "";
      this.rejectAllPending(
        new Error(
          `Out-of-process plugin "${this.options.pluginId}" exited with code ${String(code)}${diag}`,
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

    return new Promise<unknown>((resolve, reject) => {
      const cleanup = () => {
        const entry = this.pending.get(id);
        if (!entry) return false;
        this.pending.delete(id);
        clearTimeout(entry.timer);
        entry.cleanupAbort?.();
        return true;
      };

      const timer = setTimeout(() => {
        if (!cleanup()) return;
        this.notify("notifications/cancelled", {
          requestId: id,
          reason: `Request "${method}" timed out after ${timeoutMs}ms`,
        });
        reject(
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
          if (!cleanup()) return;
          this.notify("notifications/cancelled", {
            requestId: id,
            reason: "Cancelled by host",
          });
          reject(new BridgeRpcError(BRIDGE_SERVER_ERROR, "Request cancelled"));
        };
        sig.addEventListener("abort", onAbort, { once: true });
        cleanupAbort = () => sig.removeEventListener("abort", onAbort);
      }

      this.pending.set(id, { resolve, reject, timer, cleanupAbort });
      this.sendRaw({
        jsonrpc: "2.0",
        id,
        method,
        ...(params !== undefined ? { params } : {}),
      });
    });
  }

  notify(method: string, params?: unknown): void {
    if (!this.proc || this.exited) return;
    this.sendRaw({
      jsonrpc: "2.0",
      method,
      ...(params !== undefined ? { params } : {}),
    });
  }

  cancelAllPending(reason: string): void {
    for (const id of Array.from(this.pending.keys())) {
      this.notify("notifications/cancelled", { requestId: id, reason });
    }
    this.rejectAllPending(new BridgeRpcError(BRIDGE_SERVER_ERROR, reason));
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
    if (!this.exited) {
      this.notify("plugin/shutdown", { reason });
      await this.writeChain.catch(() => undefined);
      try {
        proc.stdin.end();
      } catch {
        // Already closed.
      }
      await waitForProcessExit(proc, this.gracefulKillTimeoutMs);
    }

    if (this.crashCleanupPromise) {
      await this.crashCleanupPromise;
    } else {
      await reapBridgeProcessGroup(pid, this.gracefulKillTimeoutMs);
    }
  }

  private sendRaw(payload: Record<string, unknown>): void {
    const proc = this.proc;
    if (!proc || this.exited) return;
    const serialized = `${JSON.stringify(payload)}\n`;
    this.writeChain = this.writeChain
      .catch(() => undefined)
      .then(() => {
        if (!this.proc || this.exited) return;
        try {
          proc.stdin.write(serialized);
        } catch {
          // Broken pipe handled by proc.exited.
        }
      });
  }

  private rejectAllPending(err: Error): void {
    for (const [id, entry] of Array.from(this.pending.entries())) {
      this.pending.delete(id);
      clearTimeout(entry.timer);
      entry.cleanupAbort?.();
      entry.reject(err);
    }
  }

  private handleIncomingLine(trimmed: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return;
    }
    if (!isPlainRecord(parsed) || parsed.jsonrpc !== "2.0") return;

    const hasMethod = typeof parsed.method === "string" && parsed.method.length > 0;
    const hasId = Object.hasOwn(parsed, "id") && parsed.id !== undefined;

    if (hasMethod && hasId) {
      const rawId = parsed.id;
      const validId =
        rawId === null ||
        typeof rawId === "string" ||
        (typeof rawId === "number" && Number.isFinite(rawId));
      if (!validId) {
        this.sendRaw({
          jsonrpc: "2.0",
          id: null,
          error: { code: BRIDGE_INVALID_REQUEST, message: "Invalid Request" },
        });
        return;
      }
      void this.handleChildRequest(
        rawId as string | number | null,
        parsed.method as string,
        parsed.params,
      );
      return;
    }

    if (hasMethod && !hasId) {
      try {
        this.options.onIncomingNotification?.(parsed.method as string, parsed.params);
      } catch {
        // Isolate notification errors.
      }
      return;
    }

    if (!hasMethod && hasId && typeof parsed.id === "number") {
      const entry = this.pending.get(parsed.id);
      if (!entry) return;
      const hasResult = Object.hasOwn(parsed, "result");
      const hasError = Object.hasOwn(parsed, "error");
      if (!hasResult && !hasError) return;
      this.pending.delete(parsed.id);
      clearTimeout(entry.timer);
      entry.cleanupAbort?.();
      if (hasError && isPlainRecord(parsed.error)) {
        const code =
          typeof parsed.error.code === "number" ? parsed.error.code : BRIDGE_SERVER_ERROR;
        const msg =
          typeof parsed.error.message === "string" ? parsed.error.message : "Plugin RPC error";
        entry.reject(new BridgeRpcError(code, msg, parsed.error.data));
      } else {
        entry.resolve(parsed.result);
      }
    }
  }

  private async handleChildRequest(
    id: string | number | null,
    method: string,
    params: unknown,
  ): Promise<void> {
    if (this.inFlightHostCalls >= this.maxConcurrentHostCalls) {
      this.sendRaw({
        jsonrpc: "2.0",
        id,
        error: { code: BRIDGE_SERVER_ERROR, message: "Too many concurrent host RPC requests" },
      });
      return;
    }
    this.inFlightHostCalls++;
    try {
      const result = await this.options.onIncomingRequest(method, params);
      this.sendRaw({ jsonrpc: "2.0", id, result: result ?? null });
    } catch (err) {
      if (err instanceof BridgeRpcError) {
        this.sendRaw({
          jsonrpc: "2.0",
          id,
          error: {
            code: err.code,
            message: err.message,
            ...(err.data !== undefined ? { data: err.data } : {}),
          },
        });
      } else {
        const msg = err instanceof Error ? err.message : String(err);
        const code = msg.includes("Method not found")
          ? BRIDGE_METHOD_NOT_FOUND
          : BRIDGE_INTERNAL_ERROR;
        this.sendRaw({ jsonrpc: "2.0", id, error: { code, message: msg } });
      }
    } finally {
      this.inFlightHostCalls = Math.max(0, this.inFlightHostCalls - 1);
    }
  }
}
