import type { ContextUsage, ManagedProcess } from "@agentx/plugin-sdk";
import {
  type AgyConfigOption,
  type AgyRecord,
  AgyRpcError,
  arrVal,
  mapVal,
  numVal,
  optionById,
  parseAgyConfigOptions,
  parseAgyContextUsage,
  strVal,
} from "./model.ts";

const MAX_STDERR_BYTES = 4_000;

export interface AgyRpcMessage {
  id?: string | number;
  idPresent: boolean;
  method: string;
  params?: AgyRecord;
}

export type AgyMessageRead =
  | { kind: "message"; msg: AgyRpcMessage }
  | { kind: "aborted" }
  | { kind: "timeout" }
  | { kind: "eof" };

interface PendingCall {
  method: string;
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
}

const RPC_CLIENTS = new WeakMap<ManagedProcess, AgyRpcClient>();

export function getOrCreateAgyRpc(managed: ManagedProcess): AgyRpcClient {
  let client = RPC_CLIENTS.get(managed);
  if (!client) {
    client = new AgyRpcClient(managed);
    RPC_CLIENTS.set(managed, client);
  }
  return client;
}

/** Persistent ACP client. Preserve string/number request IDs exactly when replying. */
export class AgyRpcClient {
  private readonly pending = new Map<string, PendingCall>();
  private readonly inbox: AgyRpcMessage[] = [];
  private inboxWaiter: (() => void) | null = null;
  private closed?: Error;
  private nextId = 1;
  private stderrBuf = "";

  private initialized = false;
  private initPromise: Promise<void> | null = null;
  private activeSessionId = "";
  private configOptions: AgyConfigOption[] = [];
  private currentModelId = "";
  private currentModeId = "";
  private lastContextUsage: ContextUsage | undefined;

  constructor(private readonly managed: ManagedProcess) {
    managed.trace.attach("agy");
    this.pumpStdout();
    this.pumpStderr();
  }

  get isClosed(): boolean {
    return !!this.closed || !this.managed.isAlive;
  }

  get transportError(): Error {
    return this.closed ?? new Error("agy acp process exited");
  }

  get isInitialized(): boolean {
    return this.initialized;
  }

  get stderrText(): string {
    return this.stderrBuf.trim();
  }

  sessionState(): {
    activeSessionId: string;
    currentModelId: string;
    currentModeId: string;
    configOptions: AgyConfigOption[];
  } {
    return {
      activeSessionId: this.activeSessionId,
      currentModelId: this.currentModelId,
      currentModeId: this.currentModeId,
      configOptions: this.configOptions.map((o) => ({ ...o, options: [...o.options] })),
    };
  }

  contextUsage(): ContextUsage | undefined {
    return this.lastContextUsage ? { ...this.lastContextUsage } : undefined;
  }

  setActiveSession(sessionId: string, result?: AgyRecord): void {
    if (this.activeSessionId !== sessionId) {
      this.lastContextUsage = undefined;
    }
    this.activeSessionId = sessionId;
    if (result) this.applySessionPayload(result);
  }

  clearActiveSession(): void {
    this.activeSessionId = "";
    this.configOptions = [];
    this.currentModelId = "";
    this.currentModeId = "";
    this.lastContextUsage = undefined;
  }

  updateConfigFromResult(result?: AgyRecord): void {
    if (result) this.applySessionPayload(result);
  }

  async ensureInitialized(signal?: AbortSignal, timeoutMs = 30_000): Promise<void> {
    if (this.isClosed) throw this.transportError;
    if (this.initialized) return;
    if (this.initPromise) {
      await this.initPromise;
      return;
    }
    const promise = (async () => {
      await this.callMap(
        "initialize",
        {
          protocolVersion: 1,
          clientCapabilities: {},
          clientInfo: { name: "agentx", title: "AgentX", version: "2.0.0" },
        },
        signal,
        timeoutMs,
      );
      this.initialized = true;
    })().finally(() => {
      if (this.initPromise === promise) this.initPromise = null;
    });
    this.initPromise = promise;
    await promise;
  }

  /** Only discard stale notifications under the turn lock. */
  discardStaleMessages(): void {
    while (this.inbox.length > 0) {
      const msg = this.inbox.shift();
      if (msg) this.observeMessage(msg);
    }
  }

  /** Returns and clears all currently queued inbox messages in FIFO order. */
  drainPendingMessages(): AgyRpcMessage[] {
    if (this.inbox.length === 0) return [];
    return this.inbox.splice(0, this.inbox.length);
  }

  async call(
    method: string,
    params?: AgyRecord,
    signal?: AbortSignal,
    timeoutMs?: number,
  ): Promise<unknown> {
    if (this.isClosed) throw this.transportError;
    if (signal?.aborted) {
      throw signal.reason instanceof Error ? signal.reason : new Error(`acp ${method} aborted`);
    }

    const id = this.nextId++;
    const key = String(id);
    const payload: AgyRecord = { jsonrpc: "2.0", id, method };
    if (params !== undefined) payload.params = params;

    return await new Promise<unknown>((resolve, reject) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;

      const settle = (fn: () => void) => {
        if (settled) return;
        settled = true;
        this.pending.delete(key);
        if (timer !== undefined) clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        fn();
      };
      const onAbort = () =>
        settle(() =>
          reject(
            signal?.reason instanceof Error ? signal.reason : new Error(`acp ${method} aborted`),
          ),
        );

      this.pending.set(key, {
        method,
        resolve: (value) => settle(() => resolve(value)),
        reject: (err) => settle(() => reject(err)),
      });

      signal?.addEventListener("abort", onAbort, { once: true });
      if (timeoutMs !== undefined && timeoutMs > 0) {
        timer = setTimeout(
          () => settle(() => reject(new Error(`acp ${method} timed out after ${timeoutMs}ms`))),
          timeoutMs,
        );
        timer.unref?.();
      }

      this.writeJson(payload).catch((err) =>
        settle(() => reject(err instanceof Error ? err : new Error(String(err)))),
      );
    });
  }

  async callMap(
    method: string,
    params?: AgyRecord,
    signal?: AbortSignal,
    timeoutMs?: number,
  ): Promise<AgyRecord | undefined> {
    const res = await this.call(method, params, signal, timeoutMs);
    return res && typeof res === "object" && !Array.isArray(res) ? (res as AgyRecord) : undefined;
  }

  async notify(method: string, params?: AgyRecord): Promise<void> {
    const payload: AgyRecord = { jsonrpc: "2.0", method };
    if (params !== undefined) payload.params = params;
    await this.writeJson(payload);
  }

  async respond(id: string | number, result: AgyRecord): Promise<void> {
    await this.writeJson({ jsonrpc: "2.0", id, result });
  }

  async respondError(id: string | number, code: number, message: string): Promise<void> {
    await this.writeJson({ jsonrpc: "2.0", id, error: { code, message } });
  }

  async nextMessage(signal?: AbortSignal, timeoutMs?: number): Promise<AgyMessageRead> {
    // Check abort BEFORE consuming buffered inbox messages so canceled turns never auto-approve queued requests.
    if (signal?.aborted) return { kind: "aborted" };

    while (this.inbox.length === 0) {
      if (this.closed) return { kind: "eof" };
      if (signal?.aborted) return { kind: "aborted" };

      const outcome = await new Promise<"wake" | "aborted" | "timeout">((resolve) => {
        let settled = false;
        let timer: ReturnType<typeof setTimeout> | undefined;

        const finish = (result: "wake" | "aborted" | "timeout") => {
          if (settled) return;
          settled = true;
          if (timer !== undefined) clearTimeout(timer);
          signal?.removeEventListener("abort", onAbort);
          if (this.inboxWaiter === onWake) this.inboxWaiter = null;
          resolve(result);
        };

        const onWake = () => finish("wake");
        const onAbort = () => finish("aborted");

        this.inboxWaiter = onWake;
        signal?.addEventListener("abort", onAbort, { once: true });
        if (timeoutMs !== undefined) {
          timer = setTimeout(() => finish("timeout"), Math.max(0, timeoutMs));
          timer.unref?.();
        }
      });

      if (outcome === "aborted") return { kind: "aborted" };
      if (outcome === "timeout") return { kind: "timeout" };
    }

    const msg = this.inbox.shift();
    return msg ? { kind: "message", msg } : { kind: "eof" };
  }

  private async writeJson(payload: AgyRecord): Promise<void> {
    if (this.isClosed) throw this.transportError;
    if (typeof payload.method === "string") this.managed.trace.request(payload.method);
    const line = `${JSON.stringify(payload)}\n`;
    try {
      await this.managed.proc.stdin.write(line);
      await this.managed.proc.stdin.flush();
    } catch (err) {
      this.markClosed("stdin write failed", err);
      throw this.transportError;
    }
  }

  private applySessionPayload(payload: AgyRecord): void {
    const models = mapVal(payload, "models");
    const curModel = strVal(models, "currentModelId");
    if (curModel) this.currentModelId = curModel;

    const modes = mapVal(payload, "modes");
    const curMode = strVal(modes, "currentModeId");
    if (curMode) this.currentModeId = curMode;

    const rawOpts = arrVal(payload, "configOptions");
    if (rawOpts.length > 0) {
      const parsed = parseAgyConfigOptions(rawOpts);
      this.configOptions = parsed;
      const m = optionById(parsed, "model");
      if (m?.currentValue) this.currentModelId = m.currentValue;
      const mode = optionById(parsed, "mode");
      if (mode?.currentValue) this.currentModeId = mode.currentValue;
    }
  }

  private observeMessage(msg: AgyRpcMessage): void {
    if (msg.method !== "session/update" || !msg.params) return;
    const sid = strVal(msg.params, "sessionId");
    if (sid && this.activeSessionId && sid !== this.activeSessionId) return;
    const update = mapVal(msg.params, "update");
    if (!update) return;
    const kind = strVal(update, "sessionUpdate");
    if (kind === "config_option_update") {
      this.applySessionPayload(update);
    } else if (kind === "current_mode_update") {
      const cur = strVal(update, "currentModeId");
      if (cur) {
        this.currentModeId = cur;
        const m = optionById(this.configOptions, "mode");
        if (m) m.currentValue = cur;
      }
    } else if (kind === "usage_update") {
      const usage = parseAgyContextUsage(update);
      if (usage) this.lastContextUsage = usage;
    }
  }

  private dispatch(rec: AgyRecord): void {
    const method = strVal(rec, "method");
    const rawId = rec.id;
    const idPresent = typeof rawId === "string" || typeof rawId === "number";

    if (method) {
      const msg: AgyRpcMessage = {
        id: idPresent ? rawId : undefined,
        idPresent,
        method,
        params: mapVal(rec, "params"),
      };
      this.observeMessage(msg);
      this.inbox.push(msg);
      const w = this.inboxWaiter;
      this.inboxWaiter = null;
      w?.();
      return;
    }

    if (!idPresent) return;
    const key = String(rawId);
    const pending = this.pending.get(key);
    if (!pending) return;

    const errObj = mapVal(rec, "error");
    if (errObj) {
      const code = numVal(errObj, "code") ?? -32603;
      const message = strVal(errObj, "message") || "rpc request failed";
      pending.reject(new AgyRpcError(pending.method, code, message, errObj.data));
      return;
    }
    pending.resolve(rec.result);
  }

  private dispatchLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed) return;
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        this.dispatch(parsed as AgyRecord);
      }
    } catch {
      // ignore non-JSON stdout noise
    }
  }

  private pumpStdout(): void {
    const decoder = new TextDecoder();
    let buffer = "";
    const reader = this.managed.proc.stdout.getReader();
    void (async () => {
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          this.managed.trace.read(value.byteLength);
          buffer += decoder.decode(value, { stream: true });
          let nl = buffer.indexOf("\n");
          while (nl !== -1) {
            this.dispatchLine(buffer.slice(0, nl));
            buffer = buffer.slice(nl + 1);
            nl = buffer.indexOf("\n");
          }
        }
        this.dispatchLine(buffer + decoder.decode());
      } catch (err) {
        this.markClosed("stdout read failed", err);
      } finally {
        reader.releaseLock();
        this.markClosed("stdout closed");
      }
    })();
  }

  private pumpStderr(): void {
    const decoder = new TextDecoder();
    const reader = this.managed.proc.stderr.getReader();
    void (async () => {
      try {
        while (true) {
          const { value, done } = await reader.read();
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
  }

  private markClosed(reason: string, cause?: unknown): void {
    if (this.closed) return;
    this.managed.trace.log(reason, { pending: this.pending.size, inbox: this.inbox.length }, cause);
    const detail = cause instanceof Error ? cause.message : this.stderrText;
    this.closed = new Error(`agy acp ${reason}${detail ? `: ${detail}` : ""}`);
    // Retire the peer synchronously even if it outlives stdout.
    if (this.managed.isAlive) void this.managed.kill(reason);
    for (const pending of this.pending.values()) pending.reject(this.closed);
    this.inboxWaiter?.();
  }
}
