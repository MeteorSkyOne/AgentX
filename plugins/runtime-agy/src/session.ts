import type {
  AgentSessionHandle,
  ContextUsage,
  ManagedProcess,
  RuntimeEvent,
  RuntimeInput,
  StartSessionRequest,
} from "@agentx/plugin-sdk";
import { adoptAgyBackgroundTurn, finishAgyTurn } from "./adopt-turn.ts";
import type { AgyBrainMonitor } from "./brain-monitor.ts";
import { type AgyRecord, mapVal, strVal } from "./model.ts";
import { AgyPermissionTracker } from "./permissions.ts";
import {
  awaitAgyRpcWithMessages,
  ensureAgySession,
  probeAgyContextUsage,
  StaleAgySessionError,
  synchronizeAgyPromptCancel,
} from "./prepare.ts";
import {
  type AgyRuntimeOptions,
  buildAgyPromptBlocks,
  effectiveAgySkipPermissions,
  encodeAgyProviderSessionId,
} from "./protocol.ts";
import { assertAgyPermissionMode, reconcileAgyConfig } from "./reconcile.ts";
import type { AgyRpcClient, AgyRpcMessage } from "./rpc.ts";
import {
  type AgyTurnState,
  applyAgyUpdate,
  createAgyTurnState,
  initialAgyTurnEvents,
} from "./updates.ts";

export interface AgySessionOptions {
  req: StartSessionRequest;
  runtimeOptions: AgyRuntimeOptions;
  providerSessionId: string;
  desiredRawSessionId: string;
  needsNewSession: boolean;
  startupTimeoutMs: number;
  interruptTimeoutMs: number;
  closeSessionTimeoutMs: number;
  monitor?: AgyBrainMonitor;
  onRecycle: () => Promise<void>;
}

type AgyTurnPhase = "idle" | "preparing" | "running";

export class AgyPersistentSession implements AgentSessionHandle {
  private readonly managed: ManagedProcess;
  private readonly rpc: AgyRpcClient;
  private readonly opts: AgySessionOptions;
  private readonly eventQueue: RuntimeEvent[] = [];
  private readonly closeAbort = new AbortController();
  private readonly permissions = new AgyPermissionTracker();
  private eventWaiter: (() => void) | null = null;
  private providerSessionId: string;
  private activeRawSessionId: string;
  private needsNewSession: boolean;
  private phase: AgyTurnPhase = "idle";
  private turnDone = false;
  private interruptSent = false;
  private turnInterruptAbort: AbortController | null = null;
  private activeSendPromise: Promise<void> | null = null;

  constructor(managed: ManagedProcess, rpc: AgyRpcClient, options: AgySessionOptions) {
    this.managed = managed;
    this.rpc = rpc;
    this.opts = options;
    this.providerSessionId = options.providerSessionId;
    this.activeRawSessionId = options.desiredRawSessionId;
    this.needsNewSession = options.needsNewSession;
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
    // Synchronously latch cancellation and claim pending permissions BEFORE any `await` so a
    // concurrent `respondToInputRequest()` can never send `selected` after `session/cancel`.
    this.interruptSent = true;
    this.permissions.beginCancel();
    this.turnInterruptAbort?.abort(new Error("agy turn interrupted"));
    if (this.phase === "preparing") {
      this.permissions.clear();
      await this.opts.onRecycle().catch(() => {});
      return;
    }
    if (this.phase !== "running") {
      await this.permissions.flushCancels(this.rpc);
      return;
    }
    // Queue `session/cancel` notification BEFORE replying `cancelled` to pending permissions so
    // agy marks the turn canceled first instead of continuing after a rejected tool prompt.
    const sid = this.activeRawSessionId || this.rpc.sessionState().activeSessionId;
    if (sid) {
      await this.rpc.notify("session/cancel", { sessionId: sid }).catch(() => {});
    }
    await this.permissions.flushCancels(this.rpc);
  }

  getContextUsage(signal?: AbortSignal): Promise<ContextUsage | null> {
    return probeAgyContextUsage({
      managed: this.managed,
      rpc: this.rpc,
      req: this.opts.req,
      options: this.opts.runtimeOptions,
      startupTimeoutMs: this.opts.startupTimeoutMs,
      closeSessionTimeoutMs: this.opts.closeSessionTimeoutMs,
      closeSignal: this.closeAbort.signal,
      signal,
      onMessage: (msg) => this.handleSetupMessage(msg),
      onSessionActivated: (sid, resumed) => this.opts.monitor?.activateSession(sid, resumed),
      onSessionClosed: () => this.opts.monitor?.closeSession(),
    });
  }

  send(input: RuntimeInput, signal?: AbortSignal): Promise<void> {
    const turnAbort = new AbortController();
    this.turnInterruptAbort = turnAbort;
    const signals = signal
      ? [signal, this.closeAbort.signal, turnAbort.signal]
      : [this.closeAbort.signal, turnAbort.signal];
    const combinedSignal = AbortSignal.any(signals);
    const promise = this.runTurn(input, combinedSignal).finally(() => {
      if (this.turnInterruptAbort === turnAbort) this.turnInterruptAbort = null;
      if (this.activeSendPromise === promise) this.activeSendPromise = null;
    });
    this.activeSendPromise = promise;
    return promise;
  }

  async adoptBackgroundTurn(signal?: AbortSignal): Promise<void> {
    let localTurnAbort: AbortController | null = null;
    adoptAgyBackgroundTurn({
      monitor: this.opts.monitor,
      managed: this.managed,
      rpc: this.rpc,
      req: this.opts.req,
      runtimeOptions: this.opts.runtimeOptions,
      permissions: this.permissions,
      closeSignal: this.closeAbort.signal,
      signal,
      setTurnAbort: (ac) => {
        if (ac) {
          localTurnAbort = ac;
          this.turnInterruptAbort = ac;
        } else if (this.turnInterruptAbort === localTurnAbort) {
          this.turnInterruptAbort = null;
        }
      },
      resetTurnState: () => {
        this.turnDone = false;
        this.interruptSent = false;
        this.permissions.reset();
      },
      setSessionIds: (rawSid, providerSid) => {
        this.activeRawSessionId = rawSid;
        this.providerSessionId = providerSid;
        this.needsNewSession = false;
      },
      isInterrupted: () => this.interruptSent,
      onPhaseChange: (phase) => {
        this.phase = phase;
      },
      pushEvent: (ev) => this.pushEvent(ev),
      trackActiveSend: (p) => {
        const tracked = p.finally(() => {
          if (this.activeSendPromise === tracked) this.activeSendPromise = null;
        });
        this.activeSendPromise = tracked;
      },
    });
  }

  private async runTurn(input: RuntimeInput, signal: AbortSignal): Promise<void> {
    if (signal.aborted || this.interruptSent) {
      this.pushEvent({ type: "canceled" });
      return;
    }

    let releaseTurn: (() => void) | undefined;
    try {
      releaseTurn = await this.managed.acquireTurn(signal);
    } catch (err) {
      if (signal.aborted || this.interruptSent) {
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
    this.permissions.reset();
    this.phase = "preparing";
    this.opts.monitor?.beginForegroundTurn();
    const onSignalAbort = () => this.permissions.beginCancel();
    signal.addEventListener("abort", onSignalAbort, { once: true });

    try {
      if (signal.aborted || this.interruptSent) {
        this.pushEvent({ type: "canceled" });
        return;
      }

      // Discard leftover notifications from prior turns ONLY after acquiring the Turn lock.
      this.rpc.discardStaleMessages();

      const needsNew = this.needsNewSession;
      this.needsNewSession = false;
      const rawSid = await ensureAgySession({
        rpc: this.rpc,
        req: this.opts.req,
        options: this.opts.runtimeOptions,
        needsNewSession: needsNew,
        desiredRawSessionId: this.activeRawSessionId,
        startupTimeoutMs: this.opts.startupTimeoutMs,
        closeSessionTimeoutMs: this.opts.closeSessionTimeoutMs,
        signal,
        onMessage: (msg) => this.handleSetupMessage(msg),
        onSessionActivated: (sid, resumed) => this.opts.monitor?.activateSession(sid, resumed),
        onSessionClosed: () => this.opts.monitor?.closeSession(),
      });
      this.activeRawSessionId = rawSid;
      this.providerSessionId = encodeAgyProviderSessionId(rawSid, this.opts.req.workspacePath);

      await reconcileAgyConfig({
        rpc: this.rpc,
        req: this.opts.req,
        options: this.opts.runtimeOptions,
        signal,
        pushEvent: (ev) => this.pushEvent(ev),
      });

      if (signal.aborted || this.interruptSent) {
        await this.cancelPreparingTurn();
        return;
      }

      // Drain config/usage notifications emitted during setup before starting the prompt.
      this.rpc.discardStaleMessages();
      assertAgyPermissionMode(this.rpc, this.opts.req, this.opts.runtimeOptions);

      await this.executePrompt(rawSid, input, signal);
    } catch (err) {
      if (signal.aborted || this.interruptSent) {
        await this.cancelPreparingTurn();
      } else if (err instanceof StaleAgySessionError) {
        await this.opts.onRecycle().catch(() => {});
        this.pushEvent({ type: "failed", error: err.message, staleSession: true });
      } else {
        const detail = this.rpc.isClosed && this.rpc.stderrText ? `: ${this.rpc.stderrText}` : "";
        const message = err instanceof Error ? err.message : String(err);
        this.pushEvent({
          type: "failed",
          error: detail && !message.includes(this.rpc.stderrText) ? `${message}${detail}` : message,
        });
      }
    } finally {
      signal.removeEventListener("abort", onSignalAbort);
      this.phase = "idle";
      this.permissions.clear();
      this.opts.monitor?.endForegroundTurn();
      releaseTurn();
    }
  }

  private async executePrompt(
    rawSid: string,
    input: RuntimeInput,
    signal: AbortSignal,
  ): Promise<void> {
    const state = createAgyTurnState(input.prompt);
    state.contextUsage = this.rpc.contextUsage();
    for (const ev of initialAgyTurnEvents(state)) this.pushEvent(ev);

    const blocks = buildAgyPromptBlocks(input);
    this.phase = "running";
    const promptPromise = this.rpc.callMap("session/prompt", {
      sessionId: rawSid,
      prompt: blocks,
    });

    const waitRes = await awaitAgyRpcWithMessages({
      rpc: this.rpc,
      rpcPromise: promptPromise,
      signal,
      onMessage: (msg) => this.handleTurnMessage(rawSid, state, msg, signal.aborted),
    });

    if (waitRes.kind === "aborted" || signal.aborted || this.interruptSent) {
      await this.cancelRunningTurn(promptPromise);
      return;
    }
    if (waitRes.kind === "eof") {
      const detail = this.rpc.stderrText
        ? `agy acp exited: ${this.rpc.stderrText}`
        : "agy acp exited before completing turn";
      this.pushEvent({ type: "failed", error: detail });
      return;
    }

    // Process any trailing same-batch notifications queued right alongside the prompt response.
    for (const msg of this.rpc.drainPendingMessages()) {
      await this.handleTurnMessage(rawSid, state, msg, true);
    }

    finishAgyTurn({
      state,
      result: waitRes.kind === "error" ? undefined : waitRes.value,
      err: waitRes.kind === "error" ? waitRes.error : undefined,
      interruptSent: this.interruptSent,
      rpc: this.rpc,
      fallbackModel: this.opts.req.model,
      pushEvent: (ev) => this.pushEvent(ev),
    });
  }

  private async handleSetupMessage(msg: AgyRpcMessage): Promise<void> {
    if (msg.method === "session/request_permission" && msg.idPresent && msg.id !== undefined) {
      await this.permissions.decline(msg.id, this.rpc);
      return;
    }
    if (msg.idPresent && msg.id !== undefined) {
      await this.rpc
        .respondError(msg.id, -32601, `Method not found: ${msg.method}`)
        .catch(() => {});
    }
  }

  private async handleTurnMessage(
    rawSid: string,
    state: AgyTurnState,
    msg: AgyRpcMessage,
    drainingOrAborted: boolean,
  ): Promise<void> {
    if (msg.method === "session/update") {
      const msgSid = strVal(msg.params, "sessionId");
      if (msgSid && rawSid && msgSid !== rawSid) return;
      const update = mapVal(msg.params, "update");
      this.opts.monitor?.registry.observeAcpToolUpdate(update);
      for (const ev of applyAgyUpdate(update, state)) this.pushEvent(ev);
      return;
    }
    if (msg.method === "session/request_permission") {
      if (!msg.idPresent || msg.id === undefined) return;
      const allow = !drainingOrAborted && !this.interruptSent && !this.closeAbort.signal.aborted;
      await this.permissions.handleRequest({
        reqId: msg.id,
        reqParams: msg.params,
        activeSessionId: rawSid,
        allow,
        autoApprove: effectiveAgySkipPermissions(this.opts.req, this.opts.runtimeOptions),
        rpc: this.rpc,
        pushEvent: (ev) => this.pushEvent(ev),
      });
      return;
    }
    if (msg.idPresent && msg.id !== undefined) {
      await this.rpc
        .respondError(msg.id, -32601, `Method not found: ${msg.method}`)
        .catch(() => {});
    }
  }

  private async cancelPreparingTurn(): Promise<void> {
    this.permissions.clear();
    await this.opts.onRecycle().catch(() => {});
    this.pushEvent({ type: "canceled" });
  }

  private async cancelRunningTurn(promptPromise: Promise<AgyRecord | undefined>): Promise<void> {
    await this.interrupt();
    await this.permissions.flushCancels(this.rpc);
    const confirmed = await synchronizeAgyPromptCancel({
      rpc: this.rpc,
      promptPromise,
      timeoutMs: this.opts.interruptTimeoutMs,
      declinePermission: (reqId) => this.permissions.decline(reqId, this.rpc),
    });
    if (!confirmed) await this.opts.onRecycle().catch(() => {});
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
    return this.providerSessionId;
  }

  isAlive(): boolean {
    return this.managed.isAlive;
  }

  async close(): Promise<void> {
    this.permissions.beginCancel();
    if (!this.closeAbort.signal.aborted) {
      this.closeAbort.abort(new Error("agy session closed"));
    }
    this.turnDone = true;
    const w = this.eventWaiter;
    this.eventWaiter = null;
    w?.();
    if (this.activeSendPromise) {
      await Promise.race([
        this.activeSendPromise.catch(() => {}),
        Bun.sleep(this.opts.interruptTimeoutMs + 500),
      ]);
    }
  }

  async respondToInputRequest(questionId: string, answer: string): Promise<void> {
    await this.permissions.answer(questionId, answer, this.rpc);
  }
}
