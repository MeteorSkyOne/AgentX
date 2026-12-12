import type {
  AgentSessionHandle,
  ContextUsage,
  ManagedProcess,
  RuntimeEvent,
  RuntimeInput,
  StartSessionRequest,
} from "@agentx/plugin-sdk";
import { applyPiEvent, createPiTurnState, type PiTurnState } from "./events.ts";
import { type PiRecord, strVal } from "./model.ts";
import { preparePiTurn, runPiCompact } from "./prepare.ts";
import {
  buildCancelledExtensionUIResponse,
  buildExtensionUIResponse,
  buildPiImageContents,
  DIALOG_UI_METHODS,
  parseCompactPrompt,
  parseExtensionUIQuestion,
  renderPiPrompt,
} from "./protocol.ts";
import type { PiRpcClient } from "./rpc.ts";
import { contextUsageFromStats } from "./usage.ts";

export interface PiSessionOptions {
  req: StartSessionRequest;
  sessionId: string;
  needsNewSession: boolean;
  extensionEnabled: boolean;
  interruptTimeoutMs: number;
  statsTimeoutMs: number;
  onRecycle: () => Promise<void>;
}

interface PendingDialog {
  requestId: string;
  method: string;
}

let piQuestionSeq = 0;

export class PiPersistentSession implements AgentSessionHandle {
  private readonly managed: ManagedProcess;
  private readonly rpc: PiRpcClient;
  private readonly req: StartSessionRequest;
  private readonly extensionEnabled: boolean;
  private readonly interruptTimeoutMs: number;
  private readonly statsTimeoutMs: number;
  private readonly onRecycle: () => Promise<void>;
  private readonly eventQueue: RuntimeEvent[] = [];
  private readonly closeAbort = new AbortController();
  private readonly pendingDialogs = new Map<string, PendingDialog>();
  private eventWaiter: (() => void) | null = null;
  private sessionId: string;
  private model: string;
  private needsNewSession: boolean;
  private running = false;
  private turnDone = false;
  private interruptSent = false;
  private activeSendPromise: Promise<void> | null = null;

  constructor(managed: ManagedProcess, rpc: PiRpcClient, options: PiSessionOptions) {
    this.managed = managed;
    this.rpc = rpc;
    this.req = options.req;
    this.sessionId = options.sessionId;
    this.model = rpc.model;
    this.needsNewSession = options.needsNewSession;
    this.extensionEnabled = options.extensionEnabled;
    this.interruptTimeoutMs = options.interruptTimeoutMs;
    this.statsTimeoutMs = options.statsTimeoutMs;
    this.onRecycle = options.onRecycle;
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
    await this.cancelAllPendingDialogs();
    if (!this.running) return;
    try {
      await this.rpc.call({ type: "abort" }, undefined, Math.min(this.interruptTimeoutMs, 1_000));
    } catch {
      // Process may have exited or ignored abort; cancel synchronization will recycle if needed.
    }
  }

  async steer(input: RuntimeInput): Promise<void> {
    if (!this.managed.isAlive) {
      throw new Error("pi process is not alive");
    }
    if (!this.running) {
      throw new Error("No active pi turn to steer");
    }
    const cmd: PiRecord = { type: "steer", message: renderPiPrompt(input) };
    const images = buildPiImageContents(input.attachments);
    if (images.length > 0) cmd.images = images;
    await this.rpc.call(cmd);
  }

  async getContextUsage(): Promise<ContextUsage | null> {
    if (this.rpc.isClosed) return null;
    try {
      const stats = await this.rpc.callMap(
        { type: "get_session_stats" },
        undefined,
        this.statsTimeoutMs,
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
    this.running = false;
    let promptStarted = false;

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
        req: this.req,
        needsNewSession: needsNew,
        extensionEnabled: this.extensionEnabled,
        signal,
        pushEvent: (ev) => this.pushEvent(ev),
      });
      if (prepared.sessionId) this.sessionId = prepared.sessionId;
      if (prepared.model) this.model = prepared.model;
      if (signal.aborted) {
        this.pushEvent({ type: "canceled" });
        return;
      }

      const compact = parseCompactPrompt(input.prompt);
      if (compact.isCompact) {
        await runPiCompact({
          rpc: this.rpc,
          instructions: compact.instructions,
          signal,
          getContextUsage: () => this.getContextUsage(),
          pushEvent: (ev) => this.pushEvent(ev),
        });
        return;
      }

      const cmd: PiRecord = { type: "prompt", message: renderPiPrompt(input) };
      const images = buildPiImageContents(input.attachments);
      if (images.length > 0) cmd.images = images;

      this.running = true;
      promptStarted = true;
      const resp = await this.rpc.callMap(cmd, signal);
      if (strVal(resp, "disposition") === "handled") {
        this.running = false;
        this.pushEvent({ type: "completed", text: "" });
        return;
      }

      if (signal.aborted || this.interruptSent) {
        await this.cancelActiveTurnAndSynchronize(promptStarted);
        return;
      }

      const state = createPiTurnState();
      while (!this.turnDone) {
        const read = await this.rpc.nextEvent(signal);
        if (read.kind === "aborted") {
          await this.cancelActiveTurnAndSynchronize(promptStarted);
          return;
        }
        if (read.kind === "eof") {
          if (signal.aborted) {
            this.pushEvent({ type: "canceled" });
          } else {
            const detail = this.rpc.stderrText
              ? `pi exited: ${this.rpc.stderrText}`
              : "pi exited before completing turn";
            this.pushEvent({ type: "failed", error: detail });
          }
          return;
        }
        if (read.kind === "timeout") continue;

        const rec = read.rec;
        if (signal.aborted || this.interruptSent) {
          if (strVal(rec, "type") === "extension_ui_request") {
            await this.declineExtensionUIRequest(rec);
          }
          await this.cancelActiveTurnAndSynchronize(promptStarted);
          return;
        }

        if (strVal(rec, "type") === "extension_ui_request") {
          await this.handleExtensionUIRequest(rec, signal.aborted);
          continue;
        }

        const applied = applyPiEvent(rec, state);
        for (const ev of applied.events) {
          this.pushEvent(ev);
        }
        if (applied.settled) {
          await this.finishTurn(state, applied.settled.aborted);
          return;
        }
      }
    } catch (err) {
      if (signal.aborted) {
        await this.cancelActiveTurnAndSynchronize(promptStarted);
      } else {
        const message = err instanceof Error ? err.message : String(err);
        this.pushEvent({ type: "failed", error: message });
      }
    } finally {
      this.running = false;
      this.pendingDialogs.clear();
      releaseTurn();
    }
  }

  private async finishTurn(state: PiTurnState, aborted: boolean): Promise<void> {
    this.running = false;
    const durationMs = Math.max(0, Date.now() - state.startedAtMs);
    if (aborted || this.interruptSent || state.lastStop === "aborted") {
      this.pushEvent({ type: "canceled" });
      return;
    }
    const context = (await this.getContextUsage()) ?? undefined;
    const usage = state.usage.toRuntimeUsage(durationMs, context);
    if (state.lastStop === "error" && !state.text.trim()) {
      this.pushEvent({
        type: "failed",
        error: state.lastError || "pi reported an error",
      });
      return;
    }
    this.pushEvent({ type: "completed", text: state.text, usage });
  }

  private async handleExtensionUIRequest(rec: PiRecord, aborted: boolean): Promise<void> {
    const method = strVal(rec, "method");
    if (method === "notify") {
      const level = strVal(rec, "notifyType");
      const prefix =
        level && level !== "info" ? `${level[0]?.toUpperCase() ?? ""}${level.slice(1)}: ` : "";
      const text = `${prefix}${strVal(rec, "message")}`.trim();
      if (text) {
        this.pushEvent({ type: "delta", text: "", process: [{ type: "thinking", text }] });
      }
      return;
    }
    if (!DIALOG_UI_METHODS.has(method)) return;

    const allow = !aborted && !this.interruptSent && !this.closeAbort.signal.aborted;
    if (!allow) {
      await this.declineExtensionUIRequest(rec);
      return;
    }

    const parsed = parseExtensionUIQuestion(rec, `pi_q_${Date.now()}_${++piQuestionSeq}`);
    if (!parsed) return;
    this.pendingDialogs.set(parsed.request.questionId, {
      requestId: parsed.requestId,
      method: parsed.method,
    });
    this.pushEvent({ type: "input_request", request: parsed.request });
  }

  private async declineExtensionUIRequest(rec: PiRecord): Promise<void> {
    const method = strVal(rec, "method");
    if (!DIALOG_UI_METHODS.has(method)) return;
    const requestId = strVal(rec, "id");
    if (!requestId) return;
    try {
      await this.rpc.send(buildCancelledExtensionUIResponse(requestId));
    } catch {
      // ignore if process exited
    }
  }

  private async cancelAllPendingDialogs(): Promise<void> {
    if (this.pendingDialogs.size === 0) return;
    const entries = Array.from(this.pendingDialogs.values());
    this.pendingDialogs.clear();
    for (const entry of entries) {
      try {
        await this.rpc.send(buildCancelledExtensionUIResponse(entry.requestId));
      } catch {
        // ignore if process exited
      }
    }
  }

  /**
   * Cancels pending dialogs, sends `abort`, drains events until `agent_settled`
   * confirms the turn boundary (declining any queued/late dialog requests), and
   * recycles the process if unresponsive before releasing the Turn lock.
   */
  private async cancelActiveTurnAndSynchronize(promptStarted: boolean): Promise<void> {
    await this.cancelAllPendingDialogs();
    if (promptStarted) {
      await this.interrupt();
    }
    const deadline = Date.now() + this.interruptTimeoutMs;
    let boundaryConfirmed = this.rpc.isClosed || !promptStarted;

    while (!boundaryConfirmed) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;

      const read = await this.rpc.nextEvent(undefined, remaining);
      if (read.kind === "eof") {
        boundaryConfirmed = true;
        break;
      }
      if (read.kind === "timeout") break;
      if (read.kind === "event") {
        const type = strVal(read.rec, "type");
        if (type === "extension_ui_request") {
          await this.declineExtensionUIRequest(read.rec);
          continue;
        }
        if (type === "agent_settled") {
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
      this.closeAbort.abort(new Error("pi session closed"));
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
    const entry = this.pendingDialogs.get(questionId);
    if (!entry) {
      throw new Error(`No pending pi input request "${questionId}"`);
    }
    if (this.rpc.isClosed) {
      throw new Error("pi process is no longer alive");
    }
    await this.rpc.send(buildExtensionUIResponse(entry.requestId, entry.method, answer));
    this.pendingDialogs.delete(questionId);
  }
}
