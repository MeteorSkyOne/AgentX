import type { ManagedProcess } from "@agentx/plugin-sdk";
import { mapVal, type PiRecord, strVal } from "./model.ts";
import type { PiModeState } from "./protocol.ts";

export class PiRpcError extends Error {
  readonly command: string;

  constructor(command: string, message: string) {
    super(command ? `pi ${command}: ${message}` : message);
    this.name = "PiRpcError";
    this.command = command;
  }
}

export type PiEventReadResult =
  | { kind: "event"; rec: PiRecord }
  | { kind: "eof" }
  | { kind: "aborted" }
  | { kind: "timeout" };

interface PendingCommand {
  command: string;
  resolve: (data: unknown) => void;
  reject: (err: Error) => void;
}

const RPC_KEY = "pi.rpcClient";
const MAX_STDERR_BYTES = 4096;
const MAX_EVENT_BUFFER = 1024;

/**
 * Bidirectional JSONL RPC transport bound to one persistent `pi --mode rpc` ManagedProcess.
 * Correlates commands with `type: "response"` by `id` and queues all other stdout records
 * (session events, extension UI requests) for the active turn.
 */
export class PiRpcClient {
  private readonly managed: ManagedProcess;
  private nextId = 0;
  private readonly pending = new Map<string, PendingCommand>();
  private readonly inbox: PiRecord[] = [];
  private inboxWaiter: (() => void) | null = null;
  private closed = false;
  private ready = false;
  private readyPromise: Promise<void> | null = null;
  private stderrBuf = "";
  private lastSessionId = "";
  private lastModel = "";
  private pushedMode: PiModeState | null = null;

  constructor(managed: ManagedProcess) {
    this.managed = managed;
    this.startReadLoops();
  }

  get isClosed(): boolean {
    return this.closed || !this.managed.isAlive;
  }

  get stderrText(): string {
    return this.stderrBuf.trim();
  }

  get sessionId(): string {
    return this.lastSessionId;
  }

  get model(): string {
    return this.lastModel;
  }

  get isReady(): boolean {
    return this.ready;
  }

  ensureReady(signal?: AbortSignal, timeoutMs = 30_000): Promise<void> {
    if (this.ready) return Promise.resolve();
    if (this.readyPromise) return this.readyPromise;
    const p = (async () => {
      await this.callMap({ type: "get_state" }, signal, timeoutMs);
      this.ready = true;
    })().finally(() => {
      if (this.readyPromise === p && !this.ready) {
        this.readyPromise = null;
      }
    });
    this.readyPromise = p;
    return p;
  }

  setSessionInfo(sessionId?: string, model?: string): void {
    if (sessionId) this.lastSessionId = sessionId;
    if (model) this.lastModel = model;
  }

  getPushedMode(): PiModeState | null {
    return this.pushedMode;
  }

  setPushedMode(mode: PiModeState): void {
    this.pushedMode = { ...mode };
  }

  async call(cmd: PiRecord, signal?: AbortSignal, timeoutMs?: number): Promise<unknown> {
    if (this.isClosed) {
      throw new Error("pi RPC transport is closed");
    }
    if (signal?.aborted) {
      throw signal.reason instanceof Error ? signal.reason : new Error("pi RPC call aborted");
    }

    const id = `agentx-${++this.nextId}`;
    const command = strVal(cmd, "type");
    const payload: PiRecord = { ...cmd, id };

    const responsePromise = new Promise<unknown>((resolve, reject) => {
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
        reject(signal?.reason instanceof Error ? signal.reason : new Error("pi RPC call aborted"));
      };

      this.pending.set(id, {
        command,
        resolve: (data) => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve(data);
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
          reject(new Error(`pi RPC "${command}" timed out after ${timeoutMs}ms`));
        }, timeoutMs);
        timer.unref?.();
      }
    });

    try {
      await this.writeJson(payload);
    } catch (err) {
      const pending = this.pending.get(id);
      pending?.reject(err instanceof Error ? err : new Error(String(err)));
    }
    return responsePromise;
  }

  async callMap(
    cmd: PiRecord,
    signal?: AbortSignal,
    timeoutMs?: number,
  ): Promise<PiRecord | undefined> {
    const data = await this.call(cmd, signal, timeoutMs);
    if (typeof data === "object" && data !== null && !Array.isArray(data)) {
      return data as PiRecord;
    }
    return undefined;
  }

  async send(msg: PiRecord): Promise<void> {
    await this.writeJson(msg);
  }

  drainEvents(): void {
    this.inbox.length = 0;
  }

  async nextEvent(signal?: AbortSignal, timeoutMs?: number): Promise<PiEventReadResult> {
    // Check cancellation BEFORE popping any queued record so aborted turns never process stale requests.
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

    const rec = this.inbox.shift();
    return rec ? { kind: "event", rec } : { kind: "eof" };
  }

  private async writeJson(payload: PiRecord): Promise<void> {
    if (this.isClosed) {
      throw new Error("pi process is not alive");
    }
    this.managed.proc.stdin.write(`${JSON.stringify(payload)}\n`);
    await this.managed.proc.stdin.flush();
  }

  private dispatch(rec: PiRecord): void {
    if (strVal(rec, "type") === "response") {
      const id = strVal(rec, "id");
      const pending = this.pending.get(id);
      if (!pending) return;
      if (rec.success !== true) {
        const msg = strVal(rec, "error") || "command failed";
        pending.reject(new PiRpcError(pending.command, msg));
        return;
      }
      if (pending.command === "get_state") {
        const data = mapVal(rec, "data");
        if (data) {
          const sid = strVal(data, "sessionId");
          const modelId = strVal(mapVal(data, "model"), "id");
          this.setSessionInfo(sid || undefined, modelId || undefined);
        }
      }
      pending.resolve(rec.data);
      return;
    }

    if (this.inbox.length >= MAX_EVENT_BUFFER) {
      this.inbox.shift();
    }
    this.inbox.push(rec);
    const w = this.inboxWaiter;
    this.inboxWaiter = null;
    w?.();
  }

  private startReadLoops(): void {
    void (async () => {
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
      } catch {
        // ignore closure
      } finally {
        reader.releaseLock();
      }
    })();

    void (async () => {
      const reader = this.managed.proc.stdout.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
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
      } catch {
        // ignore read error on kill
      } finally {
        reader.releaseLock();
        this.markClosed();
      }
    })();
  }

  private parseAndDispatch(line: string): void {
    try {
      const parsed = JSON.parse(line) as unknown;
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
        this.dispatch(parsed as PiRecord);
      }
    } catch {
      // Ignore non-JSON diagnostic lines on stdout
    }
  }

  private markClosed(): void {
    if (this.closed) return;
    this.closed = true;
    const err = new Error(this.stderrText ? `pi exited: ${this.stderrText}` : "pi exited");
    for (const p of this.pending.values()) {
      p.reject(err);
    }
    this.pending.clear();
    const w = this.inboxWaiter;
    this.inboxWaiter = null;
    w?.();
  }
}

export function getOrCreatePiRpc(managed: ManagedProcess): PiRpcClient {
  const existing = managed.userData.get(RPC_KEY) as PiRpcClient | undefined;
  if (existing) return existing;
  const client = new PiRpcClient(managed);
  managed.userData.set(RPC_KEY, client);
  return client;
}
