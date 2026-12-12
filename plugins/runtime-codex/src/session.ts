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
  buildCodexTurnParams,
  buildCodexUserInput,
  isStaleCodexThreadError,
  parseUserInputRequest,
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

interface PendingUserInput {
  rpcId: string | number;
  questionRefId: string;
}

const AUTO_APPROVE_METHODS = new Set([
  "item/commandExecution/requestApproval",
  "item/fileChange/requestApproval",
  "item/permissions/requestApproval",
  "execCommandApproval",
  "applyPatchApproval",
]);

let questionSeq = 0;

export class CodexPersistentSession implements AgentSessionHandle {
  private readonly managed: ManagedProcess;
  private readonly rpc: CodexRpcClient;
  private readonly req: StartSessionRequest;
  private readonly interruptTimeoutMs: number;
  private readonly onRecycle: () => Promise<void>;
  private readonly resumedThreadId?: string;
  private readonly eventQueue: RuntimeEvent[] = [];
  private readonly closeAbort = new AbortController();
  private readonly pendingInputs = new Map<string, PendingUserInput>();

  private eventWaiter: (() => void) | null = null;
  private threadId: string;
  private sessionId: string;
  private serverModel = "";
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
    this.resumedThreadId = options.resumedThreadId;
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
    const usedResumedThread = Boolean(this.resumedThreadId);
    const notifState = createTurnNotificationState(this.lastGoal);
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
        this.serverModel = strField(res, "model");
      }

      turnStartSent = true;
      const turnRes = await this.rpc.call(
        "turn/start",
        buildCodexTurnParams(this.req, this.threadId, this.serverModel, input),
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
        if (msg.id !== undefined && msg.method) {
          await this.handleServerRequest(msg);
          if (msg.method === "item/tool/requestUserInput") {
            notifState.sawAssistantOutput = true;
          }
          continue;
        }

        const msgThreadId = strField(msg.params, "threadId");
        if (msgThreadId && this.threadId && msgThreadId !== this.threadId) {
          // Ignore sub-agent / foreign thread notifications sharing this connection.
          continue;
        }

        const applied = applyCodexNotification(msg, notifState, usedResumedThread);
        this.lastGoal = notifState.lastGoal;
        if (applied.activeTurnId) this.activeTurnId = applied.activeTurnId;
        if (applied.clearActiveTurn) this.activeTurnId = "";
        if (applied.shouldRecycle) await this.onRecycle();
        for (const ev of applied.events) {
          this.pushEvent(ev);
        }
      }
    } catch (err) {
      if (signal.aborted) {
        await this.cancelActiveTurnAndSynchronize(turnStartSent);
      } else {
        const message = err instanceof Error ? err.message : String(err);
        const stale =
          usedResumedThread && !notifState.sawAssistantOutput && isStaleCodexThreadError(message);
        if (stale) {
          await this.onRecycle();
        }
        this.pushEvent({
          type: "failed",
          error: message,
          staleSession: stale || undefined,
        });
      }
    } finally {
      this.activeTurnId = "";
      this.pendingInputs.clear();
      releaseTurn();
    }
  }

  private async handleServerRequest(msg: JsonRpcMessage): Promise<void> {
    if (msg.id === undefined || !msg.method) return;
    if (AUTO_APPROVE_METHODS.has(msg.method)) {
      try {
        await this.rpc.respond(msg.id, { decision: "accept" });
      } catch {
        // ignore if process exited
      }
      return;
    }
    if (msg.method === "item/tool/requestUserInput") {
      const qid = `codex_q_${Date.now()}_${++questionSeq}`;
      const { request, questionRefId } = parseUserInputRequest(msg.params ?? {}, qid);
      this.pendingInputs.set(qid, { rpcId: msg.id, questionRefId });
      this.pushEvent({ type: "input_request", request });
      return;
    }
    try {
      await this.rpc.respond(msg.id, {});
    } catch {
      // ignore if process exited
    }
  }

  /**
   * Sends `turn/interrupt`, drains notifications until `turn/completed` / `error` / `thread/closed`
   * confirms the turn boundary, and recycles the process if unresponsive within `interruptTimeoutMs`.
   * Must complete BEFORE releasing the Turn lock so stale output never leaks into a queued turn.
   */
  private async cancelActiveTurnAndSynchronize(turnStartSent: boolean): Promise<void> {
    if (this.activeTurnId) {
      await this.interrupt();
    }
    const deadline = Date.now() + this.interruptTimeoutMs;
    // If turn/start was never sent, no server-side turn exists. If turn/start WAS sent
    // without receiving a turnId, we cannot safely interrupt and must recycle the process.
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
        const msgThreadId = strField(msg.params, "threadId");
        if (msgThreadId && this.threadId && msgThreadId !== this.threadId) {
          continue;
        }
        if (
          msg.method === "turn/completed" ||
          msg.method === "error" ||
          msg.method === "thread/closed"
        ) {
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
    await this.rpc.respond(pending.rpcId, {
      answers: {
        [pending.questionRefId]: { answers: [answer] },
      },
    });
    this.pendingInputs.delete(questionId);
  }
}
