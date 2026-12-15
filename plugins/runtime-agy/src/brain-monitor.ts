import { statSync } from "node:fs";
import {
  type BackgroundTask,
  isSafeBackgroundTaskId,
  type ManagedProcess,
} from "@agentx/plugin-sdk";
import {
  type AgyBgTurnStream,
  AgyBgTurnStream as BgTurnStream,
  DEFAULT_AGY_BG_CLAIM_TIMEOUT_MS,
  isTerminalAgyBackgroundStep,
  startsAgyBackgroundTurn,
} from "./background-turns.ts";
import {
  type AgyBrainFileCursor,
  createAgyBrainFileCursor,
  listAgyMessageFiles,
  readLastAgyStepIndex,
  readNewAgyTranscriptSteps,
  resolveAgyTranscriptPath,
  scanAgyMessageFiles,
} from "./brain-files.ts";
import { AgyTaskRegistry } from "./tasks.ts";
import type { AgyTranscriptStep } from "./tasks-parse.ts";

const BRAIN_MONITOR_KEY = "agy.brainMonitor";
const DEFAULT_BRAIN_POLL_INTERVAL_MS = 250;

export interface AgyBrainMonitorOptions {
  sessionKey: string;
  agentId: string;
  appDataDir: string;
  pollIntervalMs?: number;
  claimTimeoutMs?: number;
  onTouch?: () => void;
  offerBackgroundTurn?: (sessionKey: string) => boolean;
  claimTurn?: (timeoutMs: number, onExpire: () => void) => boolean;
  adoptClaim?: () => (() => void) | null;
  abandonClaim?: () => void;
  report: (sessionKey: string, tasks: BackgroundTask[]) => void;
}

/**
 * Polls Antigravity's per-session brain directory (`transcript_full.jsonl`, `messages/*.json`,
 * and `steps/<N>/output.txt`) for one pooled `agy acp` process to report accurate live tasks
 * and claim unprompted background wakeup turns.
 */
export class AgyBrainMonitor {
  readonly registry: AgyTaskRegistry;
  private readonly sessionKey: string;
  private readonly appDataDir: string;
  private readonly onTouch?: () => void;
  private readonly claimTurnFn?: (timeoutMs: number, onExpire: () => void) => boolean;
  private readonly adoptClaimFn?: () => (() => void) | null;
  private readonly abandonClaimFn?: () => void;
  private offerBackgroundTurnFn?: (sessionKey: string) => boolean;
  private claimTimeoutMs: number;
  private timer: ReturnType<typeof setInterval> | null = null;
  private sessionId = "";
  private cursor: AgyBrainFileCursor = createAgyBrainFileCursor();
  private foregroundActive = false;
  private discardUntilTurnEnd = false;
  private bgTurn: AgyBgTurnStream | null = null;
  private claimExpiresAt = 0;
  private pendingSteps: AgyTranscriptStep[] = [];
  private disposed = false;

  constructor(options: AgyBrainMonitorOptions) {
    this.sessionKey = options.sessionKey;
    this.appDataDir = options.appDataDir;
    this.onTouch = options.onTouch;
    this.claimTurnFn = options.claimTurn;
    this.adoptClaimFn = options.adoptClaim;
    this.abandonClaimFn = options.abandonClaim;
    this.offerBackgroundTurnFn = options.offerBackgroundTurn;
    this.claimTimeoutMs = options.claimTimeoutMs ?? DEFAULT_AGY_BG_CLAIM_TIMEOUT_MS;
    this.registry = new AgyTaskRegistry({
      sessionKey: options.sessionKey,
      agentId: options.agentId,
      appDataDir: options.appDataDir,
      report: options.report,
    });
    const interval = options.pollIntervalMs ?? DEFAULT_BRAIN_POLL_INTERVAL_MS;
    if (interval > 0) {
      this.timer = setInterval(() => this.pollNow(), interval);
      this.timer.unref?.();
    }
  }

  updateTurnHooks(offer?: (sessionKey: string) => boolean, claimTimeoutMs?: number): void {
    if (offer !== undefined) this.offerBackgroundTurnFn = offer;
    if (claimTimeoutMs !== undefined) this.claimTimeoutMs = claimTimeoutMs;
  }

  activeSessionId(): string {
    return this.sessionId;
  }

  activateSession(sessionId: string, resumed: boolean): void {
    const sid = sessionId.trim();
    if (!sid || this.disposed || this.sessionId === sid) return;
    if (this.sessionId) {
      this.registry.closeSession();
    }
    this.sessionId = sid;
    this.cursor = createAgyBrainFileCursor();
    this.pendingSteps = [];
    this.discardUntilTurnEnd = false;

    if (resumed && this.appDataDir && isSafeBackgroundTaskId(sid)) {
      const path = resolveAgyTranscriptPath(this.appDataDir, sid, this.cursor);
      if (path) {
        try {
          this.cursor.offset = statSync(path).size;
          this.cursor.lastStepIndex = readLastAgyStepIndex(path);
        } catch {
          // ignore unreadable transcript
        }
      }
      for (const name of listAgyMessageFiles(this.appDataDir, sid)) {
        this.cursor.seenMessages.add(name);
      }
    }
    this.registry.setSession(sid);
  }

  closeSession(): void {
    const hadClaim = this.claimExpiresAt > 0;
    this.sessionId = "";
    this.cursor = createAgyBrainFileCursor();
    this.pendingSteps = [];
    this.discardUntilTurnEnd = false;
    if (this.bgTurn) {
      this.bgTurn.closeInput();
      this.bgTurn = null;
    }
    this.claimExpiresAt = 0;
    if (hadClaim) {
      this.abandonClaimFn?.();
    }
    this.registry.closeSession();
  }

  beginForegroundTurn(): void {
    if (this.disposed) return;
    this.foregroundActive = true;
    this.discardUntilTurnEnd = false;
  }

  endForegroundTurn(): void {
    if (this.disposed) return;
    this.pollInternal(true);
    this.foregroundActive = false;
  }

  pollNow(): void {
    this.pollInternal(false);
  }

  private pollInternal(foregroundFlush: boolean): void {
    if (this.disposed || !this.sessionId || !this.appDataDir) return;
    if (!isSafeBackgroundTaskId(this.sessionId)) return;

    let expiredClaim = false;
    if (!foregroundFlush && this.claimExpiresAt > 0 && Date.now() >= this.claimExpiresAt) {
      this.expireUnadoptedClaim();
      expiredClaim = true;
    }

    let steps: AgyTranscriptStep[] = [];
    this.registry.runBatch(() => {
      steps = readNewAgyTranscriptSteps(this.appDataDir, this.sessionId, this.cursor);
      for (const step of steps) {
        this.registry.observeStep(step);
      }
      scanAgyMessageFiles(this.appDataDir, this.sessionId, this.cursor, (msg) =>
        this.registry.observeMessageFile(msg),
      );
      this.registry.reconcileStepOutputs();
    });
    if (this.registry.hasRunning()) {
      this.onTouch?.();
    }
    if (expiredClaim) {
      this.abandonClaimFn?.();
    }
    if (
      foregroundFlush ||
      this.foregroundActive ||
      !this.claimTurnFn ||
      !this.offerBackgroundTurnFn
    ) {
      return;
    }

    if (this.pendingSteps.length > 0) {
      steps = [...this.pendingSteps, ...steps];
      this.pendingSteps = [];
    }

    let offerTurn = false;
    for (let i = 0; i < steps.length; i += 1) {
      const step = steps[i];
      if (!step) continue;
      if (this.bgTurn) {
        if (this.bgTurn.push(step)) continue;
        this.pendingSteps.push(...steps.slice(i));
        break;
      }
      if (this.discardUntilTurnEnd) {
        if (isTerminalAgyBackgroundStep(step)) {
          this.discardUntilTurnEnd = false;
        }
        continue;
      }
      if (!startsAgyBackgroundTurn(step)) continue;
      const claimed = this.claimTurnFn(this.claimTimeoutMs, () => {
        this.expireUnadoptedClaim();
      });
      if (!claimed) {
        this.pendingSteps.push(...steps.slice(i));
        break;
      }
      const stream = new BgTurnStream();
      stream.push(step);
      this.bgTurn = stream;
      this.claimExpiresAt = Date.now() + this.claimTimeoutMs;
      offerTurn = true;
    }

    if (offerTurn) {
      let accepted = false;
      try {
        accepted = this.offerBackgroundTurnFn(this.sessionKey);
      } catch {
        accepted = false;
      }
      if (!accepted) {
        this.abandonUnadoptedClaim();
      }
    }
  }

  adoptTurn(): { stream: AgyBgTurnStream; releaseTurn: () => void } | null {
    if (!this.bgTurn || !this.adoptClaimFn) return null;
    const releaseTurn = this.adoptClaimFn();
    if (!releaseTurn) {
      this.expireUnadoptedClaim();
      return null;
    }
    this.claimExpiresAt = 0;
    return { stream: this.bgTurn, releaseTurn };
  }

  abandonUnadoptedClaim(): void {
    if (this.claimExpiresAt <= 0) return;
    this.expireUnadoptedClaim();
    this.abandonClaimFn?.();
  }

  finishBackgroundTurn(stream: AgyBgTurnStream): void {
    if (this.bgTurn === stream) {
      this.bgTurn = null;
      this.claimExpiresAt = 0;
    }
  }

  kickPending(): void {
    if (this.pendingSteps.length > 0) {
      this.pollNow();
    }
  }

  private expireUnadoptedClaim(): void {
    this.claimExpiresAt = 0;
    if (this.bgTurn) {
      if (!this.bgTurn.isClosed) {
        this.discardUntilTurnEnd = true;
      }
      this.bgTurn.closeInput();
      this.bgTurn = null;
    }
  }

  processExited(): void {
    this.stopTimer();
    this.bgTurn?.closeInput();
    this.registry.processExited();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.stopTimer();
  }

  private stopTimer(): void {
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}

export function getExistingAgyBrainMonitor(managed: ManagedProcess): AgyBrainMonitor | undefined {
  return managed.userData.get(BRAIN_MONITOR_KEY) as AgyBrainMonitor | undefined;
}

export function getOrAttachAgyBrainMonitor(
  managed: ManagedProcess,
  options: AgyBrainMonitorOptions,
): { monitor: AgyBrainMonitor; attached: boolean } {
  const existing = getExistingAgyBrainMonitor(managed);
  if (existing) {
    existing.updateTurnHooks(options.offerBackgroundTurn, options.claimTimeoutMs);
    return { monitor: existing, attached: false };
  }
  const monitor = new AgyBrainMonitor({
    ...options,
    claimTurn: options.claimTurn ?? ((ms, onExpire) => managed.claimBackgroundTurn(ms, onExpire)),
    adoptClaim: options.adoptClaim ?? (() => managed.adoptBackgroundClaim()),
    abandonClaim: options.abandonClaim ?? (() => managed.abandonBackgroundClaim()),
  });
  managed.userData.set(BRAIN_MONITOR_KEY, monitor);
  return { monitor, attached: true };
}
