import {
  type AgentGoal,
  type AgentSessionHandle,
  type ManagedProcess,
  type RuntimeEvent,
  type RuntimeInput,
  RuntimeSteerUncertainError,
  type StartSessionRequest,
} from "@agentx/plugin-sdk";
import { PendingInputTracker } from "./input-requests.ts";
import { applyCodexNotification, createTurnNotificationState } from "./notifications.ts";
import {
  buildCodexApprovalResponse,
  buildCodexThreadParams,
  buildCodexThreadResumeParams,
  buildCodexTurnParams,
  buildCodexUserInput,
  extractThreadTokenTotals,
  isForeignCodexMessage,
  isStaleCodexThreadError,
  strField,
} from "./protocol.ts";
import { type CodexRpcClient, JsonRpcError, type JsonRpcMessage } from "./rpc.ts";

export interface CodexSessionOptions {
  req: StartSessionRequest;
  fallbackSessionId: string;
  resumedThreadId?: string;
  interruptTimeoutMs: number;
  steerTimeoutMs?: number;
  onRecycle: () => Promise<void>;
}

export class CodexPersistentSession implements AgentSessionHandle {
  private readonly managed: ManagedProcess;
  private readonly rpc: CodexRpcClient;
  private readonly req: StartSessionRequest;
  private readonly interruptTimeoutMs: number;
  private readonly steerTimeoutMs: number;
  private readonly onRecycle: () => Promise<void>;
  private readonly eventQueue: RuntimeEvent[] = [];
  private readonly closeAbort = new AbortController();
  private readonly pendingInputs = new PendingInputTracker();
  private eventWaiter: (() => void) | null = null;
  private threadId: string;
  private sessionId: string;
  private activeTurnId = "";
  private turnDone = false;
  private interruptSent = false;
  private recycledForSteer = false;
  private activeSendPromise: Promise<void> | null = null;
  private lastGoal: AgentGoal | null = null;

  constructor(managed: ManagedProcess, rpc: CodexRpcClient, options: CodexSessionOptions) {
    this.managed = managed;
    this.rpc = rpc;
    this.req = options.req;
    this.interruptTimeoutMs = options.interruptTimeoutMs;
    this.steerTimeoutMs = options.steerTimeoutMs ?? 10_000;
    this.onRecycle = options.onRecycle;
    this.threadId = options.resumedThreadId ?? "";
    this.sessionId = options.resumedThreadId || options.fallbackSessionId;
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
    if (this.interruptSent || !this.managed.isAlive || !this.threadId || !this.activeTurnId) {
      return;
    }
    this.interruptSent = true;
    try {
      await this.rpc.call(
        "turn/interrupt",
        { threadId: this.threadId, turnId: this.activeTurnId },
        undefined,
        Math.min(this.interruptTimeoutMs, 500),
      );
    } catch {
      // Server may have exited or ignored interrupt; synchronization step will recycle if needed.
    }
  }

  canSteer(): boolean {
    return Boolean(
      this.managed.isAlive && this.threadId && this.activeTurnId && !this.interruptSent,
    );
  }

  async steer(input: RuntimeInput, signal?: AbortSignal): Promise<void> {
    if (!this.managed.isAlive) {
      throw new Error("Codex app-server process is not alive");
    }
    if (!this.threadId || !this.activeTurnId) {
      throw new Error("No active Codex turn to steer");
    }
    if (signal?.aborted) {
      throw signal.reason instanceof Error ? signal.reason : new Error("Codex steer aborted");
    }
    try {
      await this.rpc.call(
        "turn/steer",
        {
          threadId: this.threadId,
          expectedTurnId: this.activeTurnId,
          input: buildCodexUserInput(input),
        },
        signal,
        this.steerTimeoutMs,
      );
    } catch (err) {
      if (err instanceof JsonRpcError) {
        throw err;
      }
      this.recycledForSteer = true;
      await this.onRecycle().catch(() => {});
      const detail = err instanceof Error ? err.message : String(err);
      throw new RuntimeSteerUncertainError(`Codex steer delivery uncertain: ${detail}`);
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
    this.recycledForSteer = false;
    this.activeTurnId = "";
    let turnStartSent = false;

    try {
      if (signal.aborted) {
        this.pushEvent({ type: "canceled" });
        return;
      }

      // Drop stale notifications from previous turns ONLY after holding the turn lock.
      this.rpc.drainNotifications();

      if (!this.threadId) {
        const res = await this.rpc.call("thread/start", buildCodexThreadParams(this.req), signal);
        const thread = res.thread as Record<string, unknown> | undefined;
        const tid = strField(thread, "id");
        if (!tid) {
          throw new Error("Codex thread/start returned missing thread id");
        }
        this.threadId = tid;
        this.sessionId = tid;
        this.rpc.recordLoadedThread(tid, strField(res, "model"), true);
      } else if (!this.rpc.loadedThreads.has(this.threadId)) {
        // Fresh/rebuilt process with an existing persisted threadId: explicitly resume via thread/resume.
        try {
          const res = await this.rpc.call(
            "thread/resume",
            buildCodexThreadResumeParams(this.req, this.threadId),
            signal,
          );
          const thread = res.thread as Record<string, unknown> | undefined;
          const resumedId = strField(thread, "id") || this.threadId;
          this.threadId = resumedId;
          this.sessionId = resumedId;
          this.rpc.recordLoadedThread(resumedId, strField(res, "model"));
        } catch (err) {
          if (signal.aborted) {
            this.pushEvent({ type: "canceled" });
            return;
          }
          const message = err instanceof Error ? err.message : String(err);
          const stale = isStaleCodexThreadError(message);
          if (stale) {
            await this.onRecycle();
          }
          this.pushEvent({
            type: "failed",
            error: message,
            staleSession: stale || undefined,
          });
          return;
        }
      }

      const resolvedModel = this.req.model.trim() || this.rpc.getThreadModel(this.threadId);
      const notifState = createTurnNotificationState(
        this.lastGoal,
        resolvedModel,
        this.rpc.getThreadTokenTotals(this.threadId),
      );

      turnStartSent = true;
      const turnRes = await this.rpc.call(
        "turn/start",
        buildCodexTurnParams(this.req, this.threadId, resolvedModel, input),
        signal,
      );
      const startedTurn = turnRes.turn as Record<string, unknown> | undefined;
      this.activeTurnId = strField(startedTurn, "id");
      if (signal.aborted) {
        await this.cancelActiveTurnAndSynchronize(turnStartSent);
        return;
      }
      if (this.activeTurnId) this.pushEvent({ type: "steer_ready" });

      while (!this.turnDone) {
        const read = await this.rpc.nextNotification(signal);
        if (read.kind === "aborted") {
          await this.cancelActiveTurnAndSynchronize(turnStartSent);
          return;
        }
        if (read.kind === "eof") {
          if (signal.aborted || this.recycledForSteer) {
            this.pushEvent({ type: "canceled" });
          } else {
            const detail = this.rpc.stderrText
              ? `codex app-server exited: ${this.rpc.stderrText}`
              : "codex app-server exited before completing turn";
            this.pushEvent({ type: "failed", error: detail });
          }
          return;
        }
        if (read.kind === "timeout") continue;

        const msg = read.msg;
        if (signal.aborted || this.interruptSent) {
          if (msg.id !== undefined && msg.method) {
            await this.handleServerRequest(msg, true, true);
          }
          await this.cancelActiveTurnAndSynchronize(turnStartSent);
          return;
        }
        const foreign = isForeignCodexMessage(msg.params, this.threadId, this.activeTurnId);
        if (msg.id !== undefined && msg.method) {
          await this.handleServerRequest(msg, foreign, signal.aborted);
          if (!foreign && msg.method === "item/tool/requestUserInput") {
            notifState.sawAssistantOutput = true;
          }
          continue;
        }
        if (foreign) {
          // Capture pre-turn historical token totals emitted by thread/resume (same thread, prior turnId).
          if (msg.method === "thread/tokenUsage/updated" && !notifState.turnBaselineTotals) {
            const msgTid = strField(msg.params, "threadId");
            if (!msgTid || msgTid === this.threadId) {
              const totals = extractThreadTokenTotals(msg.params ?? {});
              if (totals) {
                notifState.turnBaselineTotals = totals;
                this.rpc.setThreadTokenTotals(this.threadId, totals);
              }
            }
          }
          continue;
        }

        const applied = applyCodexNotification(msg, notifState);
        this.lastGoal = notifState.lastGoal;
        if (applied.latestThreadTotals) {
          this.rpc.setThreadTokenTotals(this.threadId, applied.latestThreadTotals);
        }
        if (applied.activeTurnId) this.activeTurnId = applied.activeTurnId;
        if (applied.clearActiveTurn) this.activeTurnId = "";
        for (const ev of applied.events) {
          this.pushEvent(ev);
        }
      }
    } catch (err) {
      if (signal.aborted) {
        await this.cancelActiveTurnAndSynchronize(turnStartSent);
      } else {
        const message = err instanceof Error ? err.message : String(err);
        this.pushEvent({ type: "failed", error: message });
      }
    } finally {
      this.activeTurnId = "";
      this.pendingInputs.clear();
      releaseTurn();
    }
  }

  private async handleServerRequest(
    msg: JsonRpcMessage,
    foreign: boolean,
    aborted = false,
  ): Promise<void> {
    if (msg.id === undefined || !msg.method) return;
    const allow = !foreign && !aborted && !this.interruptSent && !this.closeAbort.signal.aborted;
    const approvalResp = buildCodexApprovalResponse(msg.method, msg.params, allow);
    if (approvalResp) {
      await this.safeRespond(msg.id, approvalResp);
      return;
    }
    if (msg.method === "item/tool/requestUserInput") {
      if (!allow) {
        // Never leak sub-agent / foreign-thread / canceled user input requests to the main conversation.
        await this.safeRespond(msg.id, { answers: {} });
        return;
      }
      for (const request of this.pendingInputs.enqueue(msg.id, msg.params ?? {})) {
        this.pushEvent({ type: "input_request", request });
      }
      return;
    }
    await this.safeRespond(msg.id, {});
  }

  private async safeRespond(id: string | number, result: Record<string, unknown>): Promise<void> {
    try {
      await this.rpc.respond(id, result);
    } catch {
      // ignore if process exited
    }
  }

  /**
   * Sends `turn/interrupt`, drains notifications until `turn/completed`, non-retrying `error`,
   * or `thread/closed` confirms the turn boundary for our active turn, and recycles the process
   * if unresponsive within `interruptTimeoutMs`. Must complete BEFORE releasing the Turn lock.
   */
  private async cancelActiveTurnAndSynchronize(turnStartSent: boolean): Promise<void> {
    if (this.activeTurnId) {
      await this.interrupt();
    }
    const deadline = Date.now() + this.interruptTimeoutMs;
    let boundaryConfirmed = this.rpc.isClosed || !turnStartSent;

    while (!boundaryConfirmed && this.activeTurnId) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;

      const read = await this.rpc.nextNotification(undefined, remaining);
      if (read.kind === "eof") {
        boundaryConfirmed = true;
        break;
      }
      if (read.kind === "timeout") break;
      if (read.kind === "message") {
        const msg = read.msg;
        if (msg.id !== undefined && msg.method) {
          await this.handleServerRequest(msg, true, true);
          continue;
        }
        if (isForeignCodexMessage(msg.params, this.threadId, this.activeTurnId)) continue;
        if (msg.method === "turn/completed" || msg.method === "thread/closed") {
          boundaryConfirmed = true;
          break;
        }
        if (msg.method === "error" && msg.params?.willRetry !== true) {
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
    return this.sessionId;
  }

  isAlive(): boolean {
    return this.managed.isAlive;
  }

  async close(): Promise<void> {
    if (!this.closeAbort.signal.aborted) {
      this.closeAbort.abort(new Error("Codex session closed"));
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
    if (this.rpc.isClosed) {
      throw new Error("Codex app-server process is no longer alive");
    }
    await this.pendingInputs.answer(questionId, answer, (rpcId, result) =>
      this.rpc.respond(rpcId, result),
    );
  }
}
