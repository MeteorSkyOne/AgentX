import type {
  AgentSessionHandle,
  ManagedProcess,
  RuntimeEvent,
  RuntimeInput,
} from "@agentx/plugin-sdk";
import {
  abandonPendingClaudeBackgroundTurn,
  type ClaudeBackgroundTurnOffer,
  clearPendingClaimForForegroundTurn,
  type DetachedBackgroundQueue,
  drainIdleBufferedLines,
  flushBufferedLines,
  getOrStartLineStream,
  type LineReadResult,
  offerPendingBackgroundTurns,
  readNextStreamLine,
  type SharedLineStream,
} from "./background.ts";
import {
  encodeClaudeControlResponse,
  encodeClaudeInterruptRequest,
  encodeClaudeUserMessage,
  parseClaudeStreamLine,
} from "./protocol.ts";

export interface ClaudeSessionOptions {
  fallbackSessionId: string;
  resumedSessionId?: string;
  interruptTimeoutMs: number;
  backgroundTurnClaimTimeoutMs?: number;
  offerBackgroundTurn?: ClaudeBackgroundTurnOffer;
  detachedTurns?: DetachedBackgroundQueue;
  onRecycle: (proc: ManagedProcess) => Promise<void>;
  reacquireManaged?: () => Promise<ManagedProcess>;
}

const TURN_COUNT_KEY = "claude.turnCount";

export class ClaudePersistentSession implements AgentSessionHandle {
  private managed: ManagedProcess;
  private stream: SharedLineStream;
  private readonly options: ClaudeSessionOptions;
  private readonly resumedSessionId?: string;
  private readonly interruptTimeoutMs: number;
  private readonly onRecycle: (proc: ManagedProcess) => Promise<void>;
  private readonly reacquireManaged?: () => Promise<ManagedProcess>;
  private readonly eventQueue: RuntimeEvent[] = [];
  private readonly closeAbort = new AbortController();
  private eventWaiter: (() => void) | null = null;
  private turnDone = false;
  private interruptSent = false;
  private activeSendPromise: Promise<void> | null = null;
  private readonly pendingControls = new Map<string, Record<string, unknown>>();

  constructor(managed: ManagedProcess, options: ClaudeSessionOptions) {
    this.managed = managed;
    this.options = options;
    this.resumedSessionId = options.resumedSessionId;
    this.interruptTimeoutMs = options.interruptTimeoutMs;
    this.onRecycle = options.onRecycle;
    this.reacquireManaged = options.reacquireManaged;
    this.stream = this.bindLineStream(managed);
  }

  private bindLineStream(managed: ManagedProcess): SharedLineStream {
    return getOrStartLineStream(managed, {
      fallbackSessionId: this.options.fallbackSessionId,
      backgroundTurnClaimTimeoutMs: this.options.backgroundTurnClaimTimeoutMs,
      offerBackgroundTurn: this.options.offerBackgroundTurn,
      detachedTurns: this.options.detachedTurns,
      onRecycle: () => this.onRecycle(managed),
    });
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
    if (this.interruptSent || this.turnDone || !this.activeSendPromise || !this.managed.isAlive) {
      return;
    }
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
    return this.trackActiveSend(this.runTurn(input, combinedSignal));
  }

  async adoptBackgroundTurn(signal?: AbortSignal): Promise<void> {
    const combinedSignal = signal
      ? AbortSignal.any([signal, this.closeAbort.signal])
      : this.closeAbort.signal;

    const detachedLines = this.options.detachedTurns?.adopt(this.managed.key) ?? null;
    if (detachedLines !== null) {
      if (combinedSignal.aborted) {
        this.options.detachedTurns?.clearKey(this.managed.key);
        abandonPendingClaudeBackgroundTurn(this.managed);
        throw new Error("Background turn adoption aborted");
      }
      // Defer by one microtask so host adoption state commits before any next-turn offer fires.
      this.trackActiveSend(
        Promise.resolve().then(() => this.consumeDetachedTurnLines(detachedLines, combinedSignal)),
      );
      return;
    }

    const releaseTurn = this.managed.adoptBackgroundClaim();
    if (!releaseTurn) {
      throw new Error("No claimed Claude background turn to adopt");
    }
    this.stream.streamingOfferDeferred = false;
    if (combinedSignal.aborted) {
      this.options.detachedTurns?.clearKey(this.managed.key);
      this.stream.lines.length = 0;
      void this.managed.kill();
      releaseTurn();
      await this.onRecycle(this.managed);
      throw new Error("Background turn adoption aborted");
    }

    // Defer by one microtask so host adoption state commits before a result-only turn completes.
    this.trackActiveSend(
      Promise.resolve().then(() => this.consumeTurnStream(releaseTurn, combinedSignal, false)),
    );
  }

  private trackActiveSend(task: Promise<void>): Promise<void> {
    const promise = task.finally(() => {
      if (this.activeSendPromise === promise) this.activeSendPromise = null;
    });
    this.activeSendPromise = promise;
    return promise;
  }

  private async consumeDetachedTurnLines(lines: string[], signal: AbortSignal): Promise<void> {
    this.turnDone = false;
    let canceled = false;
    try {
      for (const line of lines) {
        if (this.turnDone) break;
        if (signal.aborted) {
          canceled = true;
          this.pushEvent({ type: "canceled" });
          return;
        }
        const parsed = parseClaudeStreamLine(line);
        if (!parsed) continue;
        if (parsed.sessionId) {
          this.stream.sessionId = parsed.sessionId;
        }
        if (parsed.event) {
          if (parsed.event.type === "failed" && parsed.event.staleSession) {
            this.pushEvent({ type: "failed", error: parsed.event.error });
          } else {
            this.pushEvent(parsed.event);
          }
        }
      }
      if (!this.turnDone) {
        canceled = signal.aborted;
        this.pushEvent({ type: canceled ? "canceled" : "completed" });
      }
    } finally {
      if (canceled || signal.aborted) {
        this.options.detachedTurns?.clearKey(this.managed.key);
        abandonPendingClaudeBackgroundTurn(this.managed);
      } else {
        offerPendingBackgroundTurns(this.managed, this.stream);
        drainIdleBufferedLines(this.managed, this.stream);
      }
    }
  }

  private async runTurn(input: RuntimeInput, signal: AbortSignal): Promise<void> {
    if (signal.aborted) {
      this.pushEvent({ type: "canceled" });
      return;
    }

    let releaseTurn: (() => void) | undefined;
    try {
      releaseTurn = await this.acquireTurnWithReacquire(signal);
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

    const turnNumber = ((this.managed.userData.get(TURN_COUNT_KEY) as number | undefined) ?? 0) + 1;
    this.managed.userData.set(TURN_COUNT_KEY, turnNumber);
    const isFreshResumeTurn = turnNumber === 1 && Boolean(this.resumedSessionId);

    try {
      if (signal.aborted) {
        this.pushEvent({ type: "canceled" });
        releaseTurn();
        return;
      }

      const prompt = input.context
        ? `${input.context}\n\nCurrent user message:\n${input.prompt}`
        : input.prompt;
      this.managed.proc.stdin.write(encodeClaudeUserMessage(prompt));
      await this.managed.proc.stdin.flush();
    } catch (err) {
      if (signal.aborted) {
        this.pushEvent({ type: "canceled" });
      } else {
        this.pushEvent({
          type: "failed",
          error: err instanceof Error ? err.message : String(err),
        });
      }
      releaseTurn();
      return;
    }

    await this.consumeTurnStream(releaseTurn, signal, isFreshResumeTurn);
  }

  private async consumeTurnStream(
    releaseTurn: () => void,
    signal: AbortSignal,
    isFreshResumeTurn: boolean,
  ): Promise<void> {
    this.turnDone = false;
    this.interruptSent = false;
    let sawAssistantOutput = false;

    try {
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
              await this.onRecycle(this.managed);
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
      if (signal.aborted) {
        this.options.detachedTurns?.clearKey(this.managed.key);
        const recycle = flushBufferedLines(this.managed, this.stream, "discard");
        releaseTurn();
        if (recycle) await recycle;
      } else {
        releaseTurn();
        drainIdleBufferedLines(this.managed, this.stream);
      }
    }
  }

  private async acquireTurnWithReacquire(signal: AbortSignal): Promise<() => void> {
    clearPendingClaimForForegroundTurn(this.managed, this.stream);
    try {
      return await this.managed.acquireTurn(signal);
    } catch (err) {
      if (signal.aborted || this.managed.isAlive || !this.reacquireManaged) {
        throw err;
      }
      // Process was recycled before our foreground prompt was written to stdin: transparently respawn.
      const fresh = await this.reacquireManaged();
      this.managed = fresh;
      this.stream = this.bindLineStream(fresh);
      return await this.managed.acquireTurn(signal);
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
      await this.onRecycle(this.managed);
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

  private nextLine(signal?: AbortSignal, timeoutMs?: number): Promise<LineReadResult> {
    return readNextStreamLine(this.stream, signal, timeoutMs);
  }
}

function isTerminalEvent(ev: RuntimeEvent): boolean {
  return ev.type === "completed" || ev.type === "failed" || ev.type === "canceled";
}
