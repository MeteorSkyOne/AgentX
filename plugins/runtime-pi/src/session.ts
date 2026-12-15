import {
  type AgentSessionHandle,
  type ContextUsage,
  type ManagedProcess,
  type RuntimeEvent,
  type RuntimeInput,
  RuntimeSteerUncertainError,
  type StartSessionRequest,
} from "@agentx/plugin-sdk";
import { PiDialogTracker } from "./dialogs.ts";
import { applyPiEvent, createPiTurnState, type PiTurnState } from "./events.ts";
import { type PiRecord, strVal } from "./model.ts";
import {
  awaitRpcWithEvents,
  preparePiTurn,
  runPiCompactTurn,
  synchronizePiRunningCancel,
} from "./prepare.ts";
import {
  buildPiImageContents,
  encodePiProviderSessionId,
  parseCompactPrompt,
  renderPiPrompt,
} from "./protocol.ts";
import { type PiRpcClient, PiRpcError } from "./rpc.ts";
import { contextUsageFromStats } from "./usage.ts";

export interface PiSessionOptions {
  req: StartSessionRequest;
  sessionId: string;
  needsNewSession: boolean;
  extensionEnabled: boolean;
  interruptTimeoutMs: number;
  statsTimeoutMs: number;
  steerTimeoutMs?: number;
  onRecycle: () => Promise<void>;
}

type PiTurnPhase = "idle" | "preparing" | "prompt_pending" | "running" | "compacting";

export class PiPersistentSession implements AgentSessionHandle {
  private readonly managed: ManagedProcess;
  private readonly rpc: PiRpcClient;
  private readonly opts: PiSessionOptions;
  private readonly eventQueue: RuntimeEvent[] = [];
  private readonly closeAbort = new AbortController();
  private readonly dialogs = new PiDialogTracker();
  private eventWaiter: (() => void) | null = null;
  private sessionId: string;
  private model: string;
  private needsNewSession: boolean;
  private phase: PiTurnPhase = "idle";
  private turnDone = false;
  private interruptSent = false;
  private recycledForSteer = false;
  private activeSendPromise: Promise<void> | null = null;

  constructor(managed: ManagedProcess, rpc: PiRpcClient, options: PiSessionOptions) {
    this.managed = managed;
    this.rpc = rpc;
    this.opts = options;
    this.sessionId = options.sessionId;
    this.model = rpc.model;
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
    this.interruptSent = true;
    if (this.phase === "preparing" || this.phase === "prompt_pending") {
      // An in-flight `new_session` or `prompt` RPC has not started the agent turn yet; abort would
      // be a no-op AND replying `cancelled: true` to a pending dialog could unblock an extension to
      // mutate session state or continue before SIGTERM lands. Drop local dialogs and recycle.
      this.dialogs.clear();
      await this.opts.onRecycle().catch(() => {});
      return;
    }
    if (this.phase !== "running" && this.phase !== "compacting") {
      await this.dialogs.cancelAll(this.rpc);
      return;
    }
    // Queue `abort` on stdin BEFORE unblocking pending dialogs so pi marks the turn/compaction
    // aborted first, without deadlocking if pi's `abort` awaits the in-flight tool dialog.
    const abortPromise = this.rpc
      .call({ type: "abort" }, undefined, Math.min(this.opts.interruptTimeoutMs, 1_000))
      .catch(() => {});
    await this.dialogs.cancelAll(this.rpc);
    await abortPromise;
  }

  canSteer(): boolean {
    return Boolean(this.managed.isAlive && this.phase === "running" && !this.interruptSent);
  }

  async steer(input: RuntimeInput, signal?: AbortSignal): Promise<void> {
    if (!this.managed.isAlive) throw new Error("pi process is not alive");
    if (this.phase !== "running") throw new Error("No active pi turn to steer");
    if (signal?.aborted) {
      throw signal.reason instanceof Error ? signal.reason : new Error("pi steer aborted");
    }
    const cmd: PiRecord = { type: "steer", message: renderPiPrompt(input) };
    const images = buildPiImageContents(input.attachments);
    if (images.length > 0) cmd.images = images;
    try {
      await this.rpc.call(cmd, signal, this.opts.steerTimeoutMs ?? 10_000);
    } catch (err) {
      if (err instanceof PiRpcError) {
        throw err;
      }
      this.recycledForSteer = true;
      await this.opts.onRecycle().catch(() => {});
      const detail = err instanceof Error ? err.message : String(err);
      throw new RuntimeSteerUncertainError(`pi steer delivery uncertain: ${detail}`);
    }
  }

  async getContextUsage(signal?: AbortSignal): Promise<ContextUsage | null> {
    if (this.rpc.isClosed) return null;
    try {
      const stats = await this.rpc.callMap(
        { type: "get_session_stats" },
        signal,
        this.opts.statsTimeoutMs,
      );
      return contextUsageFromStats(stats, this.model || this.rpc.model) ?? null;
    } catch {
      return null;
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
    this.phase = "preparing";

    try {
      if (signal.aborted) {
        this.pushEvent({ type: "canceled" });
        return;
      }

      // Drop stale events from any prior turn ONLY after holding the Turn lock.
      this.rpc.drainEvents();

      const needsNew = this.needsNewSession;
      this.needsNewSession = false;
      const prepared = await preparePiTurn({
        rpc: this.rpc,
        req: this.opts.req,
        needsNewSession: needsNew,
        extensionEnabled: this.opts.extensionEnabled,
        signal,
        pushEvent: (ev) => this.pushEvent(ev),
        onUIRequest: (rec, aborted) => this.handleUI(rec, aborted),
      });
      if (prepared.sessionId) {
        this.sessionId = encodePiProviderSessionId(prepared.sessionId, this.opts.req.workspacePath);
      }
      if (prepared.model) this.model = prepared.model;
      if (signal.aborted || this.interruptSent) {
        await this.cancelPromptPending();
        return;
      }

      const compact = parseCompactPrompt(input.prompt);
      if (compact.isCompact) {
        await this.executeCompact(compact.instructions, signal);
        return;
      }

      await this.executePrompt(input, signal);
    } catch (err) {
      if (signal.aborted || this.interruptSent) {
        await this.handleAbortForCurrentPhase();
      } else {
        const message = err instanceof Error ? err.message : String(err);
        this.pushEvent({ type: "failed", error: message });
      }
    } finally {
      this.phase = "idle";
      this.dialogs.clear();
      releaseTurn();
    }
  }

  private async executeCompact(instructions: string, signal: AbortSignal): Promise<void> {
    this.phase = "compacting";
    await runPiCompactTurn({
      rpc: this.rpc,
      instructions,
      signal,
      interruptTimeoutMs: this.opts.interruptTimeoutMs,
      isInterrupted: () => this.interruptSent,
      interrupt: () => this.interrupt(),
      cancelDialogs: () => this.dialogs.cancelAll(this.rpc),
      declineDialog: (rec) => this.dialogs.decline(rec, this.rpc),
      onUIRequest: (rec, aborted) => this.handleUI(rec, aborted),
      onRecycle: () => this.opts.onRecycle(),
      getContextUsage: () => this.getContextUsage(),
      pushEvent: (ev) => this.pushEvent(ev),
    });
  }

  private async executePrompt(input: RuntimeInput, signal: AbortSignal): Promise<void> {
    const cmd: PiRecord = { type: "prompt", message: renderPiPrompt(input) };
    const images = buildPiImageContents(input.attachments);
    if (images.length > 0) cmd.images = images;

    const state = createPiTurnState();
    let earlySettled: { aborted: boolean } | undefined;
    this.phase = "prompt_pending";
    const promptPromise = this.rpc.callMap(cmd);

    const waitRes = await awaitRpcWithEvents({
      rpc: this.rpc,
      rpcPromise: promptPromise,
      signal,
      onEvent: async (rec) => {
        if (strVal(rec, "type") === "extension_ui_request") {
          await this.handleUI(rec, signal.aborted);
          return;
        }
        const applied = applyPiEvent(rec, state);
        for (const ev of applied.events) this.pushEvent(ev);
        if (applied.settled) earlySettled = applied.settled;
      },
    });

    if (waitRes.kind === "aborted" || signal.aborted || this.interruptSent) {
      await this.cancelPromptPending();
      return;
    }
    if (waitRes.kind === "eof") {
      this.pushEvent({ type: "failed", error: this.exitDetail("pi exited before starting turn") });
      return;
    }
    if (waitRes.kind === "error") throw waitRes.error;

    if (strVal(waitRes.value, "disposition") === "handled") {
      this.phase = "idle";
      this.pushEvent({ type: "completed", text: "" });
      return;
    }

    this.phase = "running";
    if (earlySettled) {
      await this.finishTurn(state, earlySettled.aborted);
      return;
    }
    this.pushEvent({ type: "steer_ready" });

    while (!this.turnDone) {
      const read = await this.rpc.nextEvent(signal);
      if (read.kind === "aborted") {
        await this.cancelRunningTurn();
        return;
      }
      if (read.kind === "eof") {
        this.pushEvent(
          signal.aborted || this.recycledForSteer
            ? { type: "canceled" }
            : { type: "failed", error: this.exitDetail("pi exited before completing turn") },
        );
        return;
      }
      if (read.kind === "timeout") continue;

      const rec = read.rec;
      if (signal.aborted || this.interruptSent) {
        const recType = strVal(rec, "type");
        if (recType === "extension_ui_request") {
          await this.dialogs.decline(rec, this.rpc);
        }
        if (recType === "agent_settled") {
          await this.dialogs.cancelAll(this.rpc);
          this.pushEvent({ type: "canceled" });
          return;
        }
        await this.cancelRunningTurn();
        return;
      }
      if (strVal(rec, "type") === "extension_ui_request") {
        await this.handleUI(rec, signal.aborted);
        continue;
      }
      const applied = applyPiEvent(rec, state);
      for (const ev of applied.events) this.pushEvent(ev);
      if (applied.settled) {
        await this.finishTurn(state, applied.settled.aborted);
        return;
      }
    }
  }

  private exitDetail(fallback: string): string {
    return this.rpc.stderrText ? `pi exited: ${this.rpc.stderrText}` : fallback;
  }

  private async cancelPromptPending(): Promise<void> {
    this.dialogs.clear();
    await this.opts.onRecycle().catch(() => {});
    this.pushEvent({ type: "canceled" });
  }

  private async handleUI(rec: PiRecord, aborted: boolean): Promise<void> {
    const allow = !aborted && !this.interruptSent && !this.closeAbort.signal.aborted;
    if (!allow && (this.phase === "preparing" || this.phase === "prompt_pending")) return;
    await this.dialogs.handleRequest({
      rec,
      allow,
      rpc: this.rpc,
      pushEvent: (ev) => this.pushEvent(ev),
    });
  }

  private async cancelRunningTurn(): Promise<void> {
    await this.interrupt();
    await this.dialogs.cancelAll(this.rpc);
    const confirmed = await synchronizePiRunningCancel({
      rpc: this.rpc,
      timeoutMs: this.opts.interruptTimeoutMs,
      declineDialog: (rec) => this.dialogs.decline(rec, this.rpc),
    });
    if (!confirmed) await this.opts.onRecycle().catch(() => {});
    this.pushEvent({ type: "canceled" });
  }

  private async handleAbortForCurrentPhase(): Promise<void> {
    if (this.phase === "running") {
      await this.cancelRunningTurn();
      return;
    }
    if (this.phase === "preparing" || this.phase === "prompt_pending") {
      await this.cancelPromptPending();
      return;
    }
    await this.dialogs.cancelAll(this.rpc);
    if (this.phase === "compacting") await this.opts.onRecycle().catch(() => {});
    this.pushEvent({ type: "canceled" });
  }

  private async finishTurn(state: PiTurnState, aborted: boolean): Promise<void> {
    this.phase = "idle";
    const durationMs = Math.max(0, Date.now() - state.startedAtMs);
    if (aborted || this.interruptSent || state.lastStop === "aborted") {
      this.pushEvent({ type: "canceled" });
      return;
    }
    const context = (await this.getContextUsage()) ?? undefined;
    const usage = state.usage.toRuntimeUsage(durationMs, context);
    if (state.lastStop === "error" && !state.text.trim()) {
      this.pushEvent({ type: "failed", error: state.lastError || "pi reported an error" });
      return;
    }
    this.pushEvent({ type: "completed", text: state.text, usage });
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
      this.closeAbort.abort(new Error("pi session closed"));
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
    await this.dialogs.answer(questionId, answer, this.rpc);
  }
}
