import type {
  AgentSessionHandle,
  ContextUsage,
  ManagedProcess,
  RuntimeEvent,
  RuntimeInput,
} from "@agentx/plugin-sdk";
import {
  type ClaudeBackgroundTurnOffer,
  type DetachedBackgroundQueue,
  drainIdleBufferedLines,
  flushBufferedLines,
  getOrStartLineStream,
  type LineReadResult,
  readNextStreamLine,
  type SharedLineStream,
} from "./background.ts";
import { probeClaudeContextUsage } from "./context.ts";
import {
  encodeClaudeAskUserResponse,
  encodeClaudeControlResponse,
  encodeClaudeInterruptRequest,
  encodeClaudeSetPermissionModeRequest,
  encodeClaudeUserPrompt,
} from "./protocol.ts";
import {
  acquireClaudeTurnWithReacquire,
  adoptClaudeBackgroundTurn,
  cancelClaudeTurnAndSync,
  type PendingClaudeControl,
  processClaudeTurnLine,
  stopClaudeSubagentByToolCall,
} from "./session-helpers.ts";
import { ClaudeTurnState } from "./turn-state.ts";

export interface ClaudeSessionOptions {
  fallbackSessionId: string;
  resumedSessionId?: string;
  planMode?: boolean;
  baseMode?: string;
  modeOverride?: string;
  interruptTimeoutMs: number;
  backgroundTurnClaimTimeoutMs?: number;
  offerBackgroundTurn?: ClaudeBackgroundTurnOffer;
  detachedTurns?: DetachedBackgroundQueue;
  onRecycle: (proc: ManagedProcess) => Promise<void>;
  reacquireManaged?: () => Promise<ManagedProcess>;
}

const TURN_COUNT_KEY = "claude.turnCount";
const PERM_MODE_KEY = "claude.permissionMode";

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
  private promptDispatched = false;
  private interruptRequested = false;
  private interruptSent = false;
  private activeSendPromise: Promise<void> | null = null;
  private activeTurnState: ClaudeTurnState | null = null;
  private modeOverride: string;
  private readonly baseMode: string;
  private readonly pendingControls = new Map<string, PendingClaudeControl>();

  constructor(managed: ManagedProcess, options: ClaudeSessionOptions) {
    this.managed = managed;
    this.options = options;
    this.resumedSessionId = options.resumedSessionId;
    this.interruptTimeoutMs = options.interruptTimeoutMs;
    this.onRecycle = options.onRecycle;
    this.reacquireManaged = options.reacquireManaged;
    this.baseMode = options.baseMode ?? "acceptEdits";
    this.modeOverride = options.modeOverride ?? "";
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
    if (this.turnDone || !this.managed.isAlive) {
      return;
    }
    this.interruptRequested = true;
    if (this.interruptSent || !this.promptDispatched) {
      return;
    }
    await this.writeInterruptRequest();
  }

  private async writeInterruptRequest(): Promise<void> {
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

  private async sendSetPermissionMode(mode: string): Promise<void> {
    const trimmed = mode.trim();
    if (!trimmed || !this.managed.isAlive) return;
    try {
      this.managed.proc.stdin.write(
        encodeClaudeSetPermissionModeRequest(
          `mode_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
          trimmed,
        ),
      );
      await this.managed.proc.stdin.flush();
      this.managed.userData.set(PERM_MODE_KEY, trimmed);
    } catch {
      // ignore if process exited
    }
  }

  stopSubagent(toolCallId: string): Promise<void> {
    return stopClaudeSubagentByToolCall(this.managed, this.activeTurnState, toolCallId);
  }

  getContextUsage(signal?: AbortSignal): Promise<ContextUsage | null> {
    return probeClaudeContextUsage({
      managed: this.managed,
      stream: this.stream,
      acquireTurn: (sig) => this.acquireTurnWithReacquire(sig),
      closeSignal: this.closeAbort.signal,
      signal,
    });
  }

  send(input: RuntimeInput, signal?: AbortSignal): Promise<void> {
    if (this.turnDone) {
      this.turnDone = false;
      this.interruptRequested = false;
      this.interruptSent = false;
    }
    this.promptDispatched = false;
    const combinedSignal = signal
      ? AbortSignal.any([signal, this.closeAbort.signal])
      : this.closeAbort.signal;
    return this.trackActiveSend(this.runTurn(input, combinedSignal));
  }

  adoptBackgroundTurn(signal?: AbortSignal): Promise<void> {
    const combinedSignal = signal
      ? AbortSignal.any([signal, this.closeAbort.signal])
      : this.closeAbort.signal;
    return adoptClaudeBackgroundTurn({
      managed: this.managed,
      stream: this.stream,
      detachedTurns: this.options.detachedTurns,
      signal: combinedSignal,
      isTurnDone: () => this.turnDone,
      resetForAdoptedTurn: (markDispatched) => {
        if (this.turnDone) {
          this.turnDone = false;
          this.interruptRequested = false;
          this.interruptSent = false;
        }
        if (markDispatched) this.promptDispatched = true;
      },
      pushEvent: (ev) => this.pushEvent(ev),
      onRecycle: this.onRecycle,
      consumeStream: async (releaseTurn, sig) => {
        if (this.interruptRequested && !this.interruptSent) {
          await this.writeInterruptRequest();
        }
        await this.consumeTurnStream(releaseTurn, sig, false);
      },
      trackActiveSend: (p) => {
        void this.trackActiveSend(p);
      },
    });
  }

  private trackActiveSend(task: Promise<void>): Promise<void> {
    const promise = task.finally(() => {
      if (this.activeSendPromise === promise) this.activeSendPromise = null;
    });
    this.activeSendPromise = promise;
    return promise;
  }

  private async runTurn(input: RuntimeInput, signal: AbortSignal): Promise<void> {
    if (signal.aborted || this.interruptRequested) {
      this.pushEvent({ type: "canceled" });
      return;
    }

    let releaseTurn: (() => void) | undefined;
    try {
      releaseTurn = await this.acquireTurnWithReacquire(signal);
    } catch (err) {
      if (signal.aborted || this.interruptRequested) {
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
      if (signal.aborted || this.interruptRequested) {
        this.pushEvent({ type: "canceled" });
        releaseTurn();
        return;
      }

      const currentMode = this.managed.userData.get(PERM_MODE_KEY) as string | undefined;
      if (this.modeOverride) {
        if (currentMode !== this.modeOverride) {
          await this.sendSetPermissionMode(this.modeOverride);
        }
      } else if (currentMode && currentMode !== this.baseMode) {
        await this.sendSetPermissionMode(this.baseMode);
      }
      this.managed.proc.stdin.write(encodeClaudeUserPrompt(input));
      this.promptDispatched = true;
      await this.managed.proc.stdin.flush();
      if (this.interruptRequested && !this.interruptSent) {
        await this.writeInterruptRequest();
      }
    } catch (err) {
      this.promptDispatched = false;
      if (signal.aborted || this.interruptRequested) {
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
    const state = new ClaudeTurnState();
    this.activeTurnState = state;

    try {
      while (!this.turnDone) {
        const read = await this.nextLine(signal);
        if (read.kind === "aborted") {
          await this.cancelActiveTurnAndSynchronize();
          return;
        }
        if (read.kind === "eof") {
          if (signal.aborted || this.interruptRequested || this.interruptSent) {
            this.pushEvent({ type: "canceled" });
          } else if (state.accumulatedText) {
            this.pushEvent(state.finalizeEof());
          } else {
            this.pushEvent({
              type: "failed",
              error: "Claude process exited before completing turn",
            });
          }
          return;
        }
        if (read.kind !== "line") continue;

        await processClaudeTurnLine({
          line: read.line,
          managed: this.managed,
          stream: this.stream,
          planMode: Boolean(this.options.planMode) || this.modeOverride.toLowerCase() === "plan",
          isFreshResumeTurn,
          interrupted: this.interruptRequested || this.interruptSent,
          pendingControls: this.pendingControls,
          state,
          onExitPlanMode: async () => {
            if (this.modeOverride) {
              this.modeOverride = "";
              await this.sendSetPermissionMode(this.baseMode);
            }
          },
          onRecycle: this.onRecycle,
          pushEvent: (ev) => this.pushEvent(ev),
        });
      }
    } catch (err) {
      if (signal.aborted || this.interruptRequested) {
        await this.cancelActiveTurnAndSynchronize();
      } else {
        this.pushEvent({
          type: "failed",
          error: err instanceof Error ? err.message : String(err),
        });
      }
    } finally {
      this.activeTurnState = null;
      this.promptDispatched = false;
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

  private acquireTurnWithReacquire(signal: AbortSignal): Promise<() => void> {
    return acquireClaudeTurnWithReacquire({
      managed: this.managed,
      stream: this.stream,
      signal,
      reacquireManaged: this.reacquireManaged,
      bindStream: (proc) => this.bindLineStream(proc),
      onManagedReplaced: (proc, stream) => {
        this.managed = proc;
        this.stream = stream;
      },
    });
  }

  private cancelActiveTurnAndSynchronize(): Promise<void> {
    return cancelClaudeTurnAndSync({
      managed: this.managed,
      stream: this.stream,
      interruptTimeoutMs: this.interruptTimeoutMs,
      interrupt: () => this.interrupt(),
      onRecycle: this.onRecycle,
      pushCanceled: () => this.pushEvent({ type: "canceled" }),
    });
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
    if (this.modeOverride && this.modeOverride !== this.baseMode) {
      const targetBase = this.baseMode;
      this.modeOverride = "";
      await this.sendSetPermissionMode(targetBase);
    }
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
    const pending = this.pendingControls.get(questionId);
    if (!pending) {
      throw new Error(`No pending Claude control request "${questionId}"`);
    }
    if (!this.managed.isAlive) {
      throw new Error("Claude process is no longer alive");
    }
    const payload =
      pending.toolName === "AskUserQuestion"
        ? encodeClaudeAskUserResponse(questionId, pending.questionKey, answer, pending.toolInput)
        : encodeClaudeControlResponse(questionId, answer, pending.toolInput);
    this.managed.proc.stdin.write(payload);
    await this.managed.proc.stdin.flush();
    this.pendingControls.delete(questionId);
  }

  private nextLine(signal?: AbortSignal, timeoutMs?: number): Promise<LineReadResult> {
    return readNextStreamLine(this.stream, signal, timeoutMs);
  }
}
