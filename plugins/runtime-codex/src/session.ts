import type {
  AgentGoal,
  AgentSessionHandle,
  ManagedProcess,
  RuntimeEvent,
  RuntimeInput,
  StartSessionRequest,
} from "@agentx/plugin-sdk";
import { applyCodexNotification, createTurnNotificationState } from "./notifications.ts";
import {
  buildCodexThreadParams,
  buildCodexThreadResumeParams,
  buildCodexTurnParams,
  buildCodexUserInput,
  isStaleCodexThreadError,
  parseUserInputRequests,
  strField,
} from "./protocol.ts";
import type { CodexRpcClient, JsonRpcMessage } from "./rpc.ts";

export interface CodexSessionOptions {
  req: StartSessionRequest;
  fallbackSessionId: string;
  resumedThreadId?: string;
  interruptTimeoutMs: number;
  onRecycle: () => Promise<void>;
}

interface PendingQuestionBatch {
  rpcId: string | number;
  remainingCount: number;
  answers: Record<string, { answers: string[] }>;
}

interface PendingUserInput {
  batch: PendingQuestionBatch;
  questionRefId: string;
}

const ACCEPT_APPROVAL_METHODS = new Set([
  "item/commandExecution/requestApproval",
  "item/fileChange/requestApproval",
]);
const REVIEW_APPROVAL_METHODS = new Set(["execCommandApproval", "applyPatchApproval"]);

let questionSeq = 0;

export class CodexPersistentSession implements AgentSessionHandle {
  private readonly managed: ManagedProcess;
  private readonly rpc: CodexRpcClient;
  private readonly req: StartSessionRequest;
  private readonly interruptTimeoutMs: number;
  private readonly onRecycle: () => Promise<void>;
  private readonly eventQueue: RuntimeEvent[] = [];
  private readonly closeAbort = new AbortController();
  private readonly pendingInputs = new Map<string, PendingUserInput>();
  private eventWaiter: (() => void) | null = null;
  private threadId: string;
  private sessionId: string;
  private activeTurnId = "";
  private turnDone = false;
  private interruptSent = false;
  private activeSendPromise: Promise<void> | null = null;
  private lastGoal: AgentGoal | null = null;

  constructor(managed: ManagedProcess, rpc: CodexRpcClient, options: CodexSessionOptions) {
    this.managed = managed;
    this.rpc = rpc;
    this.req = options.req;
    this.interruptTimeoutMs = options.interruptTimeoutMs;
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

  async steer(input: RuntimeInput): Promise<void> {
    if (!this.managed.isAlive) {
      throw new Error("Codex app-server process is not alive");
    }
    if (!this.threadId || !this.activeTurnId) {
      throw new Error("No active Codex turn to steer");
    }
    await this.rpc.call("turn/steer", {
      threadId: this.threadId,
      expectedTurnId: this.activeTurnId,
      input: buildCodexUserInput(input),
    });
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
        this.rpc.recordLoadedThread(tid, strField(res, "model"));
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
      const notifState = createTurnNotificationState(this.lastGoal, resolvedModel);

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

      while (!this.turnDone) {
        const read = await this.rpc.nextNotification(signal);
        if (read.kind === "aborted") {
          await this.cancelActiveTurnAndSynchronize(turnStartSent);
          return;
        }
        if (read.kind === "eof") {
          if (signal.aborted) {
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
        const foreign = this.isForeignMessage(msg);
        if (msg.id !== undefined && msg.method) {
          await this.handleServerRequest(msg, foreign);
          if (!foreign && msg.method === "item/tool/requestUserInput") {
            notifState.sawAssistantOutput = true;
          }
          continue;
        }
        if (foreign) continue;

        const applied = applyCodexNotification(msg, notifState);
        this.lastGoal = notifState.lastGoal;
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

  private isForeignMessage(msg: JsonRpcMessage): boolean {
    const params = msg.params ?? {};
    const msgThreadId = strField(params, "threadId") || strField(params, "conversationId");
    if (msgThreadId && this.threadId && msgThreadId !== this.threadId) {
      return true;
    }
    const turnObj = params.turn as Record<string, unknown> | undefined;
    const msgTurnId = strField(params, "turnId") || strField(turnObj, "id");
    if (msgTurnId && this.activeTurnId && msgTurnId !== this.activeTurnId) {
      return true;
    }
    return false;
  }

  private async handleServerRequest(msg: JsonRpcMessage, foreign: boolean): Promise<void> {
    if (msg.id === undefined || !msg.method) return;
    if (ACCEPT_APPROVAL_METHODS.has(msg.method)) {
      await this.safeRespond(msg.id, { decision: "accept" });
      return;
    }
    if (REVIEW_APPROVAL_METHODS.has(msg.method)) {
      await this.safeRespond(msg.id, { decision: "approved" });
      return;
    }
    if (msg.method === "item/permissions/requestApproval") {
      const requested = (msg.params?.permissions as Record<string, unknown> | undefined) ?? {};
      await this.safeRespond(msg.id, { permissions: requested, scope: "turn" });
      return;
    }
    if (msg.method === "item/tool/requestUserInput") {
      if (foreign) {
        // Never leak sub-agent / foreign-thread user input requests to the main conversation.
        await this.safeRespond(msg.id, { answers: {} });
        return;
      }
      const parsed = parseUserInputRequests(
        msg.params ?? {},
        () => `codex_q_${Date.now()}_${++questionSeq}`,
      );
      const batch: PendingQuestionBatch = {
        rpcId: msg.id,
        remainingCount: parsed.length,
        answers: {},
      };
      for (const item of parsed) {
        this.pendingInputs.set(item.request.questionId, {
          batch,
          questionRefId: item.questionRefId,
        });
        this.pushEvent({ type: "input_request", request: item.request });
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
        if (this.isForeignMessage(msg)) continue;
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
    const pending = this.pendingInputs.get(questionId);
    if (!pending) {
      throw new Error(`No pending Codex input request "${questionId}"`);
    }
    if (this.rpc.isClosed) {
      throw new Error("Codex app-server process is no longer alive");
    }
    pending.batch.answers[pending.questionRefId] = { answers: [answer] };
    if (pending.batch.remainingCount > 1) {
      pending.batch.remainingCount--;
      this.pendingInputs.delete(questionId);
      return;
    }
    await this.rpc.respond(pending.batch.rpcId, {
      answers: pending.batch.answers,
    });
    pending.batch.remainingCount = 0;
    this.pendingInputs.delete(questionId);
  }
}
