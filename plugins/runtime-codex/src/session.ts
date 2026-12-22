import {
  type AgentGoal,
  type AgentSessionHandle,
  type ManagedProcess,
  type RuntimeEvent,
  type RuntimeInput,
  RuntimeSteerUncertainError,
  type StartSessionRequest,
} from "@agentx/plugin-sdk";
import { parseCodexGoalPrompt, runCodexGoalTurn } from "./goal.ts";
import { PendingInputTracker } from "./input-requests.ts";
import { applyCodexNotification, createTurnNotificationState } from "./notifications.ts";
import {
  buildCodexTurnParams,
  buildCodexUserInput,
  extractThreadTokenTotals,
  isForeignCodexMessage,
  strField,
} from "./protocol.ts";
import { type CodexRpcClient, JsonRpcError, type JsonRpcMessage } from "./rpc.ts";
import {
  ensureCodexThread,
  handleCodexServerRequest,
  synchronizeCodexTurnCancel,
} from "./session-helpers.ts";

export interface CodexSessionOptions {
  req: StartSessionRequest;
  fallbackSessionId: string;
  resumedThreadId?: string;
  interruptTimeoutMs: number;
  steerTimeoutMs?: number;
  goalContinuationGraceMs?: number;
  onRecycle: (child: ManagedProcess) => Promise<void>;
  recover: (
    child: ManagedProcess,
    rpc: CodexRpcClient,
    signal: AbortSignal,
  ) => Promise<{ managed: ManagedProcess; rpc: CodexRpcClient }>;
}

export class CodexPersistentSession implements AgentSessionHandle {
  private managed: ManagedProcess;
  private rpc: CodexRpcClient;
  private readonly req: StartSessionRequest;
  private readonly interruptTimeoutMs: number;
  private readonly steerTimeoutMs: number;
  private readonly goalContinuationGraceMs: number;
  private readonly onRecycle: () => Promise<void>;
  private readonly recover: CodexSessionOptions["recover"];
  private readonly eventQueue: RuntimeEvent[] = [];
  private readonly closeAbort = new AbortController();
  private readonly pendingInputs = new PendingInputTracker();
  private eventWaiter: (() => void) | null = null;
  private threadId: string;
  private sessionId: string;
  private activeTurnId = "";
  private turnDone = false;
  private interruptRequested = false;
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
    this.goalContinuationGraceMs = options.goalContinuationGraceMs ?? 90_000;
    this.onRecycle = () => options.onRecycle(this.managed);
    this.recover = options.recover;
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
    if (!this.managed.isAlive) return;
    this.interruptRequested = true;
    if (this.interruptSent || !this.threadId || !this.activeTurnId) {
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
      this.managed.isAlive &&
        this.threadId &&
        this.activeTurnId &&
        !this.interruptRequested &&
        !this.interruptSent,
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
    this.turnDone = false;
    this.interruptRequested = false;
    this.interruptSent = false;
    this.recycledForSteer = false;
    this.activeTurnId = "";
    let turnStartSent = false;

    try {
      // Reconnect only while preparing the thread. A lost turn/start reply
      // is ambiguous: the user command could already have executed.
      while (true) {
        try {
          releaseTurn = await this.managed.acquireTurn(signal);
          if (signal.aborted || this.interruptRequested) {
            this.pushEvent({ type: "canceled" });
            return;
          }
          this.rpc.drainNotifications();
          const id = await ensureCodexThread({
            rpc: this.rpc,
            req: this.req,
            threadId: this.threadId,
            signal,
            onRecycle: this.onRecycle,
            pushEvent: (ev) => this.pushEvent(ev),
          });
          if (!id) return;
          this.threadId = this.sessionId = id;
          if (this.rpc.isClosed) throw this.rpc.transportError;
          break;
        } catch (err) {
          if (signal.aborted || this.interruptRequested || !this.rpc.isClosed) throw err;
          releaseTurn?.();
          releaseTurn = undefined;
          ({ managed: this.managed, rpc: this.rpc } = await this.recover(
            this.managed,
            this.rpc,
            signal,
          ));
        }
      }
      if (signal.aborted || this.interruptRequested) {
        this.pushEvent({ type: "canceled" });
        return;
      }

      const resolvedModel = this.req.model.trim() || this.rpc.getThreadModel(this.threadId);
      const parsedGoal = parseCodexGoalPrompt(input.prompt);
      if (parsedGoal?.kind === "clear") {
        await this.rpc.call("thread/goal/clear", { threadId: this.threadId }, signal);
        this.pushEvent({ type: "completed", text: "Goal cleared." });
        return;
      }
      if (parsedGoal?.kind === "set") {
        await runCodexGoalTurn({
          rpc: this.rpc,
          threadId: this.threadId,
          resolvedModel,
          objective: parsedGoal.objective,
          input,
          signal,
          graceMs: this.goalContinuationGraceMs,
          getActiveTurnId: () => this.activeTurnId,
          setActiveTurnId: (id) => {
            this.activeTurnId = id;
          },
          getLastGoal: () => this.lastGoal,
          setLastGoal: (goal) => {
            this.lastGoal = goal;
          },
          isInterruptSent: () => this.interruptRequested || this.interruptSent,
          startTurn: async (goalInput) => {
            const turnRes = await this.rpc.call(
              "turn/start",
              buildCodexTurnParams(this.req, this.threadId, resolvedModel, goalInput),
              signal,
            );
            const startedTurn = turnRes.turn as Record<string, unknown> | undefined;
            this.activeTurnId = strField(startedTurn, "id");
            if (this.activeTurnId) this.pushEvent({ type: "steer_ready" });
          },
          handleServerRequest: (msg, foreign, aborted) =>
            this.handleServerRequest(msg, foreign, aborted),
          cancelActiveTurn: (sent) => this.cancelActiveTurnAndSynchronize(sent),
          pushEvent: (ev) => this.pushEvent(ev),
        });
        return;
      }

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
      if (signal.aborted || this.interruptRequested) {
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
          if (signal.aborted || this.recycledForSteer || this.interruptRequested) {
            this.pushEvent({ type: "canceled" });
          } else {
            this.pushEvent({ type: "failed", error: this.rpc.transportError.message });
          }
          return;
        }
        if (read.kind === "timeout") continue;

        const msg = read.msg;
        if (signal.aborted || this.interruptRequested || this.interruptSent) {
          if (msg.id !== undefined && msg.method) {
            await this.handleServerRequest(msg, true, true);
          }
          const isBoundary =
            !isForeignCodexMessage(msg.params, this.threadId, this.activeTurnId) &&
            (msg.method === "turn/completed" ||
              msg.method === "thread/closed" ||
              (msg.method === "error" && msg.params?.willRetry !== true));
          if (isBoundary) {
            this.pushEvent({ type: "canceled" });
            return;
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
      releaseTurn?.();
    }
  }

  private async handleServerRequest(
    msg: JsonRpcMessage,
    foreign: boolean,
    aborted = false,
  ): Promise<void> {
    const allow =
      !foreign &&
      !aborted &&
      !this.interruptRequested &&
      !this.interruptSent &&
      !this.closeAbort.signal.aborted;
    await handleCodexServerRequest({
      rpc: this.rpc,
      pendingInputs: this.pendingInputs,
      msg,
      allow,
      pushEvent: (ev) => this.pushEvent(ev),
    });
  }

  private async cancelActiveTurnAndSynchronize(turnStartSent: boolean): Promise<void> {
    if (this.activeTurnId) {
      await this.interrupt();
    }
    const boundaryConfirmed = await synchronizeCodexTurnCancel({
      rpc: this.rpc,
      threadId: this.threadId,
      activeTurnId: this.activeTurnId,
      turnStartSent,
      interruptTimeoutMs: this.interruptTimeoutMs,
      handleServerRequest: (msg, foreign, aborted) =>
        this.handleServerRequest(msg, foreign, aborted),
    });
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
