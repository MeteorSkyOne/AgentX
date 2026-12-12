import type {
  AgentSessionHandle,
  ManagedProcess,
  RuntimeEvent,
  RuntimeInput,
} from "@agentx/plugin-sdk";
import {
  encodeClaudeControlResponse,
  encodeClaudeInterruptRequest,
  encodeClaudeUserMessage,
  parseClaudeStreamLine,
} from "./protocol.ts";

interface SharedLineStream {
  lines: string[];
  ended: boolean;
  waiter: (() => void) | null;
  sessionId: string;
}

export interface ClaudeSessionOptions {
  fallbackSessionId: string;
  resumedSessionId?: string;
  interruptTimeoutMs: number;
  onRecycle: () => Promise<void>;
}

type LineReadResult =
  | { kind: "line"; line: string }
  | { kind: "eof" }
  | { kind: "aborted" }
  | { kind: "timeout" };

const STREAM_KEY = "claude.stdoutStream";
const TURN_COUNT_KEY = "claude.turnCount";

function getOrStartLineStream(
  managed: ManagedProcess,
  fallbackSessionId: string,
): SharedLineStream {
  const existing = managed.userData.get(STREAM_KEY) as SharedLineStream | undefined;
  if (existing) {
    if (existing.sessionId.startsWith("claude:") && !fallbackSessionId.startsWith("claude:")) {
      existing.sessionId = fallbackSessionId;
    }
    return existing;
  }

  const stream: SharedLineStream = {
    lines: [],
    ended: false,
    waiter: null,
    sessionId: fallbackSessionId,
  };
  managed.userData.set(STREAM_KEY, stream);

  // Single background stdout line pump bound to the ManagedProcess lifetime.
  void (async () => {
    const reader = managed.proc.stdout.getReader();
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
          if (line) {
            stream.lines.push(line);
            const w = stream.waiter;
            stream.waiter = null;
            w?.();
          }
          nl = buffer.indexOf("\n");
        }
      }
      const tail = buffer.trim();
      if (tail) {
        stream.lines.push(tail);
      }
    } finally {
      reader.releaseLock();
      stream.ended = true;
      const w = stream.waiter;
      stream.waiter = null;
      w?.();
    }
  })();

  return stream;
}

export class ClaudePersistentSession implements AgentSessionHandle {
  private readonly managed: ManagedProcess;
  private readonly stream: SharedLineStream;
  private readonly resumedSessionId?: string;
  private readonly interruptTimeoutMs: number;
  private readonly onRecycle: () => Promise<void>;
  private readonly eventQueue: RuntimeEvent[] = [];
  private readonly closeAbort = new AbortController();
  private eventWaiter: (() => void) | null = null;
  private turnDone = false;
  private interruptSent = false;
  private activeSendPromise: Promise<void> | null = null;
  private readonly pendingControls = new Map<string, Record<string, unknown>>();

  constructor(managed: ManagedProcess, options: ClaudeSessionOptions) {
    this.managed = managed;
    this.resumedSessionId = options.resumedSessionId;
    this.interruptTimeoutMs = options.interruptTimeoutMs;
    this.onRecycle = options.onRecycle;
    this.stream = getOrStartLineStream(managed, options.fallbackSessionId);
  }

  private pushEvent(ev: RuntimeEvent): void {
    if (this.turnDone) return;
    this.eventQueue.push(ev);
    if (ev.type === "completed" || ev.type === "failed" || ev.type === "canceled") {
      this.turnDone = true;
    }
    const w = this.eventWaiter;
    this.eventWaiter = null;
    w?.();
  }

  async interrupt(): Promise<void> {
    if (this.interruptSent || !this.managed.isAlive) return;
    this.interruptSent = true;
    try {
      this.managed.proc.stdin.write(
        encodeClaudeInterruptRequest(`int_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`),
      );
      await this.managed.proc.stdin.flush();
    } catch {
      // Process may already have closed stdin; drain/recycle will handle cleanup.
    }
  }

  send(input: RuntimeInput, signal?: AbortSignal): Promise<void> {
    const combinedSignal = signal
      ? AbortSignal.any([signal, this.closeAbort.signal])
      : this.closeAbort.signal;
    const promise = this.runTurn(input, combinedSignal).finally(() => {
      if (this.activeSendPromise === promise) {
        this.activeSendPromise = null;
      }
    });
    this.activeSendPromise = promise;
    return promise;
  }

  private async runTurn(input: RuntimeInput, signal: AbortSignal): Promise<void> {
    if (signal.aborted) {
      this.pushEvent({ type: "canceled" });
      return;
    }

    let releaseTurn: (() => void) | undefined;
    try {
      releaseTurn = await this.managed.acquireTurn(signal);
    } catch (err) {
      if (signal.aborted) {
        this.pushEvent({ type: "canceled" });
      } else {
        this.pushEvent({
          type: "failed",
          error: err instanceof Error ? err.message : String(err),
        });
      }
      return;
    }

    this.turnDone = false;
    this.interruptSent = false;
    const turnNumber = ((this.managed.userData.get(TURN_COUNT_KEY) as number | undefined) ?? 0) + 1;
    this.managed.userData.set(TURN_COUNT_KEY, turnNumber);
    const isFreshResumeTurn = turnNumber === 1 && Boolean(this.resumedSessionId);
    let sawAssistantOutput = false;

    try {
      if (signal.aborted) {
        this.pushEvent({ type: "canceled" });
        return;
      }

      const prompt = input.context
        ? `${input.context}\n\nCurrent user message:\n${input.prompt}`
        : input.prompt;
      this.managed.proc.stdin.write(encodeClaudeUserMessage(prompt));
      await this.managed.proc.stdin.flush();

      while (!this.turnDone) {
        const read = await this.nextLine(signal);
        if (read.kind === "aborted") {
          await this.cancelActiveTurnAndSynchronize();
          return;
        }
        if (read.kind === "eof") {
          if (signal.aborted) {
            this.pushEvent({ type: "canceled" });
          } else {
            this.pushEvent({
              type: "failed",
              error: "Claude process exited before completing turn",
            });
          }
          return;
        }
        if (read.kind === "timeout") {
          continue;
        }

        const parsed = parseClaudeStreamLine(read.line);
        if (!parsed) continue;
        if (parsed.sessionId) {
          this.stream.sessionId = parsed.sessionId;
        }
        if (parsed.controlRequestId) {
          this.pendingControls.set(parsed.controlRequestId, parsed.controlToolInput ?? {});
        }
        if (parsed.event) {
          if (
            (parsed.event.type === "delta" &&
              (parsed.event.text || parsed.event.thinking || parsed.event.process?.length)) ||
            parsed.event.type === "input_request"
          ) {
            sawAssistantOutput = true;
          }
          if (parsed.event.type === "failed" && parsed.event.staleSession) {
            if (isFreshResumeTurn && !sawAssistantOutput) {
              await this.onRecycle();
              this.pushEvent(parsed.event);
            } else {
              // Do not flag staleSession on an already-running process or after assistant output started.
              this.pushEvent({ type: "failed", error: parsed.event.error });
            }
          } else {
            this.pushEvent(parsed.event);
          }
        }
      }
    } catch (err) {
      if (signal.aborted) {
        await this.cancelActiveTurnAndSynchronize();
      } else {
        this.pushEvent({
          type: "failed",
          error: err instanceof Error ? err.message : String(err),
        });
      }
    } finally {
      this.pendingControls.clear();
      releaseTurn();
    }
  }

  /**
   * Sends protocol interrupt, drains stdout until a turn-ending `result` line confirms
   * the turn boundary, and recycles (kills) the process if it fails to settle within
   * `interruptTimeoutMs`. Must complete BEFORE releasing the turn lock so stale output
   * can never leak into a queued turn.
   */
  private async cancelActiveTurnAndSynchronize(): Promise<void> {
    await this.interrupt();
    const deadline = Date.now() + this.interruptTimeoutMs;
    let boundaryConfirmed = this.stream.ended || !this.managed.isAlive;

    while (!boundaryConfirmed) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;

      const read = await this.nextLine(undefined, remaining);
      if (read.kind === "eof") {
        boundaryConfirmed = true;
        break;
      }
      if (read.kind === "timeout") {
        break;
      }
      if (read.kind === "line") {
        const parsed = parseClaudeStreamLine(read.line);
        if (parsed?.sessionId) {
          this.stream.sessionId = parsed.sessionId;
        }
        if (parsed?.event && isTerminalEvent(parsed.event)) {
          boundaryConfirmed = true;
          break;
        }
      }
    }

    if (!boundaryConfirmed) {
      await this.onRecycle();
    }
    this.pushEvent({ type: "canceled" });
  }

  async *events(): AsyncIterable<RuntimeEvent> {
    while (!this.turnDone || this.eventQueue.length > 0) {
      if (this.eventQueue.length === 0) {
        await new Promise<void>((resolve) => {
          this.eventWaiter = resolve;
        });
      }
      while (this.eventQueue.length > 0) {
        const ev = this.eventQueue.shift();
        if (ev) yield ev;
      }
    }
  }

  currentSessionId(): string {
    return this.stream.sessionId;
  }

  isAlive(): boolean {
    return this.managed.isAlive;
  }

  async close(): Promise<void> {
    if (!this.closeAbort.signal.aborted) {
      this.closeAbort.abort(new Error("Claude session closed"));
    }
    this.turnDone = true;
    const w = this.eventWaiter;
    this.eventWaiter = null;
    w?.();
    if (this.activeSendPromise) {
      await Promise.race([
        this.activeSendPromise.catch(() => {}),
        Bun.sleep(this.interruptTimeoutMs + 500),
      ]);
    }
  }

  async respondToInputRequest(questionId: string, answer: string): Promise<void> {
    const toolInput = this.pendingControls.get(questionId);
    if (!toolInput) {
      throw new Error(`No pending Claude control request "${questionId}"`);
    }
    if (!this.managed.isAlive) {
      throw new Error("Claude process is no longer alive");
    }
    this.managed.proc.stdin.write(encodeClaudeControlResponse(questionId, answer, toolInput));
    await this.managed.proc.stdin.flush();
    this.pendingControls.delete(questionId);
  }

  private async nextLine(signal?: AbortSignal, timeoutMs?: number): Promise<LineReadResult> {
    while (this.stream.lines.length === 0) {
      if (signal?.aborted) return { kind: "aborted" };
      if (this.stream.ended) return { kind: "eof" };

      const outcome = await new Promise<"wake" | "aborted" | "timeout">((resolve) => {
        let settled = false;
        let timer: ReturnType<typeof setTimeout> | undefined;

        const finish = (result: "wake" | "aborted" | "timeout") => {
          if (settled) return;
          settled = true;
          if (timer !== undefined) clearTimeout(timer);
          signal?.removeEventListener("abort", onAbort);
          if (this.stream.waiter === onWake) {
            this.stream.waiter = null;
          }
          resolve(result);
        };

        const onAbort = () => finish("aborted");
        const onWake = () => finish("wake");

        this.stream.waiter = onWake;
        signal?.addEventListener("abort", onAbort, { once: true });
        if (timeoutMs !== undefined) {
          timer = setTimeout(() => finish("timeout"), Math.max(0, timeoutMs));
        }
      });

      if (outcome === "aborted") return { kind: "aborted" };
      if (outcome === "timeout") return { kind: "timeout" };
    }

    const line = this.stream.lines.shift();
    return line !== undefined ? { kind: "line", line } : { kind: "eof" };
  }
}

function isTerminalEvent(ev: RuntimeEvent): boolean {
  return ev.type === "completed" || ev.type === "failed" || ev.type === "canceled";
}
