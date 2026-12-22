import type { ManagedProcess } from "@agentx/plugin-sdk";
import {
  extractThreadTokenTotals,
  strField,
  type TokenUsageBreakdown,
  ZERO_TOKEN_TOTALS,
} from "./parsers.ts";

export interface JsonRpcErrorObject {
  code: number;
  message: string;
  data?: unknown;
}

export interface JsonRpcMessage {
  jsonrpc?: string;
  id?: string | number;
  method?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: JsonRpcErrorObject;
}

export class JsonRpcError extends Error {
  readonly code: number;
  readonly data?: unknown;

  constructor(err: JsonRpcErrorObject) {
    const suffix = err.data !== undefined ? `: ${JSON.stringify(err.data).slice(0, 500)}` : "";
    super(`jsonrpc error ${err.code}: ${err.message}${suffix}`);
    this.name = "JsonRpcError";
    this.code = err.code;
    this.data = err.data;
  }
}

export class CodexTransportClosedError extends Error {}

export type NotificationReadResult =
  | { kind: "message"; msg: JsonRpcMessage }
  | { kind: "eof" }
  | { kind: "aborted" }
  | { kind: "timeout" };

interface PendingCall {
  resolve: (result: Record<string, unknown>) => void;
  reject: (err: Error) => void;
}

const RPC_KEY = "codex.rpcClient";
const MAX_STDERR_BYTES = 4096;

/**
 * Bidirectional JSON-RPC 2.0 stdio transport attached to one persistent ManagedProcess.
 * Multiplexes client->server requests, server->client requests, and streaming notifications.
 */
export class CodexRpcClient {
  private readonly managed: ManagedProcess;
  private nextId = 0;
  private readonly pending = new Map<number, PendingCall>();
  private readonly inbox: JsonRpcMessage[] = [];
  private inboxWaiter: (() => void) | null = null;
  private closed?: CodexTransportClosedError;
  private initialized = false;
  private initPromise: Promise<void> | null = null;
  private stderrBuf = "";
  private stderrDone: Promise<void> = Promise.resolve();
  readonly loadedThreads = new Set<string>();
  private readonly threadModels = new Map<string, string>();
  private readonly threadTokenTotals = new Map<string, TokenUsageBreakdown>();
  private defaultModel = "";

  constructor(managed: ManagedProcess) {
    this.managed = managed;
    managed.trace.attach("codex");
    this.startReadLoops();
  }

  get isClosed(): boolean {
    return !!this.closed || !this.managed.isAlive;
  }

  get stderrText(): string {
    return this.stderrBuf.trim();
  }

  get transportError(): CodexTransportClosedError {
    return this.closed ?? new CodexTransportClosedError("Codex app-server transport unavailable");
  }

  async startupError(): Promise<CodexTransportClosedError> {
    await Promise.race([
      Promise.allSettled([this.stderrDone, this.managed.proc.exited]),
      Bun.sleep(100),
    ]);
    const { exitCode, signalCode } = this.managed.proc;
    const status = signalCode
      ? `signal ${signalCode}`
      : exitCode !== null
        ? `exit code ${exitCode}`
        : "exit unknown";
    // Startup diagnostics can include unrelated warnings. Never attach them to a mid-turn EOF.
    const detail = exitCode && !signalCode ? Bun.stripANSI(this.stderrText) : "";
    return new CodexTransportClosedError(
      `${this.transportError.message} (${status})${detail ? `: ${detail}` : ""}`,
    );
  }

  recordLoadedThread(threadId: string, model?: string, isFreshThread = false): void {
    if (!threadId) return;
    this.loadedThreads.add(threadId);
    if (isFreshThread) {
      this.threadTokenTotals.set(threadId, ZERO_TOKEN_TOTALS);
    }
    const trimmed = model?.trim();
    if (trimmed) {
      this.threadModels.set(threadId, trimmed);
      this.defaultModel = trimmed;
    }
  }

  getThreadTokenTotals(threadId: string): TokenUsageBreakdown | undefined {
    return threadId ? this.threadTokenTotals.get(threadId) : undefined;
  }

  setThreadTokenTotals(threadId: string, totals: TokenUsageBreakdown): void {
    if (!threadId) return;
    this.threadTokenTotals.set(threadId, totals);
  }

  getThreadModel(threadId?: string): string {
    if (threadId) {
      const m = this.threadModels.get(threadId);
      if (m) return m;
    }
    return this.defaultModel;
  }

  ensureInitialized(signal?: AbortSignal, timeoutMs = 10_000): Promise<void> {
    if (this.isClosed) return Promise.reject(this.transportError);
    if (this.initialized) return Promise.resolve();
    if (this.initPromise) return this.initPromise;
    const p = (async () => {
      await this.call(
        "initialize",
        {
          clientInfo: { name: "agentx", title: "AgentX", version: "2.0.0" },
          capabilities: { experimentalApi: true },
        },
        signal,
        timeoutMs,
      );
      await this.notify("initialized", {});
      this.initialized = true;
    })().finally(() => {
      if (this.initPromise === p && !this.initialized) {
        this.initPromise = null;
      }
    });
    this.initPromise = p;
    return p;
  }

  async call(
    method: string,
    params: Record<string, unknown>,
    signal?: AbortSignal,
    timeoutMs?: number,
  ): Promise<Record<string, unknown>> {
    if (this.isClosed) {
      throw this.transportError;
    }
    if (signal?.aborted) {
      throw signal.reason instanceof Error ? signal.reason : new Error("RPC call aborted");
    }

    const id = ++this.nextId;
    const responsePromise = new Promise<Record<string, unknown>>((resolve, reject) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;

      const cleanup = () => {
        this.pending.delete(id);
        if (timer !== undefined) clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
      };

      const onAbort = () => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(signal?.reason instanceof Error ? signal.reason : new Error("RPC call aborted"));
      };

      this.pending.set(id, {
        resolve: (res) => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve(res);
        },
        reject: (err) => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(err);
        },
      });

      signal?.addEventListener("abort", onAbort, { once: true });
      if (timeoutMs !== undefined && timeoutMs > 0) {
        timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(new Error(`Codex RPC "${method}" timed out after ${timeoutMs}ms`));
        }, timeoutMs);
        timer.unref?.();
      }
    });

    try {
      await this.writeJson({ jsonrpc: "2.0", id, method, params }, method);
    } catch (err) {
      const pending = this.pending.get(id);
      pending?.reject(err instanceof Error ? err : new Error(String(err)));
    }
    return responsePromise;
  }

  async notify(method: string, params: Record<string, unknown>): Promise<void> {
    await this.writeJson({ jsonrpc: "2.0", method, params }, method);
  }

  async respond(id: string | number, result: Record<string, unknown>): Promise<void> {
    await this.writeJson({ jsonrpc: "2.0", id, result }, "response");
  }

  drainNotifications(): void {
    this.inbox.length = 0;
  }

  async nextNotification(
    signal?: AbortSignal,
    timeoutMs?: number,
  ): Promise<NotificationReadResult> {
    if (signal?.aborted) return { kind: "aborted" };
    while (this.inbox.length === 0) {
      if (signal?.aborted) return { kind: "aborted" };
      if (this.closed) return { kind: "eof" };

      const outcome = await new Promise<"wake" | "aborted" | "timeout">((resolve) => {
        let settled = false;
        let timer: ReturnType<typeof setTimeout> | undefined;

        const finish = (result: "wake" | "aborted" | "timeout") => {
          if (settled) return;
          settled = true;
          if (timer !== undefined) clearTimeout(timer);
          signal?.removeEventListener("abort", onAbort);
          if (this.inboxWaiter === onWake) {
            this.inboxWaiter = null;
          }
          resolve(result);
        };

        const onWake = () => finish("wake");
        const onAbort = () => finish("aborted");

        this.inboxWaiter = onWake;
        signal?.addEventListener("abort", onAbort, { once: true });
        if (timeoutMs !== undefined) {
          timer = setTimeout(() => finish("timeout"), Math.max(0, timeoutMs));
        }
      });

      if (outcome === "aborted") return { kind: "aborted" };
      if (outcome === "timeout") return { kind: "timeout" };
    }

    const msg = this.inbox.shift();
    return msg ? { kind: "message", msg } : { kind: "eof" };
  }

  private async writeJson(payload: Record<string, unknown>, context?: string): Promise<void> {
    if (this.isClosed) throw this.transportError;
    const line = `${JSON.stringify(payload)}\n`;
    if (context && context !== "response") this.managed.trace.request(context);
    try {
      await this.managed.proc.stdin.write(line);
      await this.managed.proc.stdin.flush();
    } catch (err) {
      this.markClosed("stdin write failed", err);
      throw this.transportError;
    }
  }

  private dispatch(msg: JsonRpcMessage): void {
    if (msg.id !== undefined && !msg.method) {
      const numericId = typeof msg.id === "number" ? msg.id : Number(msg.id);
      const pending = this.pending.get(numericId);
      if (pending) {
        if (msg.error) {
          pending.reject(new JsonRpcError(msg.error));
        } else {
          pending.resolve(msg.result ?? {});
        }
      }
      return;
    }

    if (msg.method) {
      if (msg.method === "thread/tokenUsage/updated" && msg.params) {
        const tid = strField(msg.params, "threadId");
        if (tid && !this.threadTokenTotals.has(tid)) {
          const totals = extractThreadTokenTotals(msg.params);
          if (totals) this.threadTokenTotals.set(tid, totals);
        }
      }
      this.inbox.push(msg);
      const w = this.inboxWaiter;
      this.inboxWaiter = null;
      w?.();
    }
  }

  private startReadLoops(): void {
    // Capture stderr tail for rich exit diagnostics.
    this.stderrDone = (async () => {
      const reader = this.managed.proc.stderr.getReader();
      const decoder = new TextDecoder();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          this.stderrBuf += decoder.decode(value, { stream: true });
          if (this.stderrBuf.length > MAX_STDERR_BYTES) {
            this.stderrBuf = this.stderrBuf.slice(-MAX_STDERR_BYTES);
          }
        }
      } catch (err) {
        this.managed.trace.log("stderr read failed", {}, err);
      } finally {
        reader.releaseLock();
      }
    })();

    // Single stdout JSON-RPC line pump bound to the ManagedProcess lifetime.
    void (async () => {
      const reader = this.managed.proc.stdout.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          this.managed.trace.read(value.byteLength);
          buffer += decoder.decode(value, { stream: true });
          let nl = buffer.indexOf("\n");
          while (nl >= 0) {
            const line = buffer.slice(0, nl).trim();
            buffer = buffer.slice(nl + 1);
            if (line) this.parseAndDispatch(line);
            nl = buffer.indexOf("\n");
          }
        }
        const tail = buffer.trim();
        if (tail) this.parseAndDispatch(tail);
      } catch (err) {
        this.markClosed("stdout read failed", err);
      } finally {
        reader.releaseLock();
        this.markClosed("stdout closed");
      }
    })();
  }

  private parseAndDispatch(line: string): void {
    try {
      const parsed = JSON.parse(line) as JsonRpcMessage;
      if (typeof parsed === "object" && parsed !== null) {
        this.dispatch(parsed);
      }
    } catch {
      // Ignore non-JSON diagnostic lines on stdout
    }
  }

  private markClosed(reason: string, cause?: unknown): void {
    if (this.closed) return;
    this.managed.trace.log(reason, { pending: this.pending.size, inbox: this.inbox.length }, cause);
    this.closed = new CodexTransportClosedError(`Codex app-server ${reason}`);
    // EOF can leave a working app-server running without a consumer. Invalidate it
    // before waking callers so the pool cannot hand out the broken RPC again.
    if (this.managed.isAlive) void this.managed.kill(reason);
    this.loadedThreads.clear();
    this.threadTokenTotals.clear();
    for (const pending of this.pending.values()) {
      pending.reject(this.closed);
    }
    this.pending.clear();
    const w = this.inboxWaiter;
    this.inboxWaiter = null;
    w?.();
  }
}

export function getOrCreateCodexRpc(managed: ManagedProcess): CodexRpcClient {
  const existing = managed.userData.get(RPC_KEY) as CodexRpcClient | undefined;
  if (existing) return existing;
  const client = new CodexRpcClient(managed);
  managed.userData.set(RPC_KEY, client);
  return client;
}
