import type { Subprocess } from "bun";
import { isProcessGroupAlive, killProcessGroup, ProcessTrace } from "./process-kill.ts";

export interface ManagedProcessConfig {
  cmd: string[];
  cwd?: string;
  env?: Record<string, string>;
  /** Opaque signature (e.g. hash of systemPrompt + mode + env) used to recycle idle processes on config change. */
  signature?: string;
}

export interface ProcessPoolOptions {
  idleTimeoutMs?: number;
  reaperIntervalMs?: number;
  gracefulKillTimeoutMs?: number;
}

interface TurnWaiter {
  resolve: () => void;
  reject: (err: Error) => void;
  cleanup: () => void;
}

interface PendingBackgroundClaim {
  release: () => void;
  timer: ReturnType<typeof setTimeout>;
  onExpire?: () => void;
}

export class ManagedProcess {
  readonly key: string;
  readonly signature: string;
  readonly proc: Subprocess<"pipe", "pipe", "pipe">;
  private lastActivityAt: number;
  private turnInFlight = false;
  private pendingClaim: PendingBackgroundClaim | null = null;
  private readonly turnQueue: TurnWaiter[] = [];
  private closed = false;
  private killPromise?: Promise<void>;
  private readonly gracefulKillTimeoutMs: number;
  readonly trace = new ProcessTrace(this);
  readonly userData = new Map<string, unknown>();

  constructor(
    key: string,
    signature: string,
    proc: Subprocess<"pipe", "pipe", "pipe">,
    gracefulKillTimeoutMs: number,
  ) {
    this.key = key;
    this.signature = signature;
    this.proc = proc;
    this.gracefulKillTimeoutMs = gracefulKillTimeoutMs;
    this.lastActivityAt = Date.now();

    void this.proc.exited.then((status) => {
      this.trace.log("exit", { status });
      this.clearPendingClaim(false);
      this.rejectAllWaiters(new Error(`ManagedProcess "${this.key}" exited unexpectedly`));
    });
  }

  get pid(): number {
    return this.proc.pid;
  }

  get isAlive(): boolean {
    return !this.closed && this.proc.exitCode === null && !this.proc.signalCode;
  }

  get isBusy(): boolean {
    return this.turnInFlight || this.turnQueue.length > 0;
  }

  get hasPendingBackgroundClaim(): boolean {
    return this.pendingClaim !== null;
  }

  get idleMs(): number {
    return Date.now() - this.lastActivityAt;
  }

  touch(): void {
    this.lastActivityAt = Date.now();
  }

  async acquireTurn(signal?: AbortSignal): Promise<() => void> {
    if (!this.isAlive) {
      throw new Error(`ManagedProcess "${this.key}" is no longer alive`);
    }
    if (!this.turnInFlight) {
      this.turnInFlight = true;
      this.touch();
      return this.makeReleaser();
    }

    await new Promise<void>((resolve, reject) => {
      if (signal?.aborted) {
        reject(
          signal.reason instanceof Error ? signal.reason : new Error("Turn acquisition aborted"),
        );
        return;
      }
      if (!this.isAlive) {
        reject(new Error(`ManagedProcess "${this.key}" is no longer alive`));
        return;
      }

      const onAbort = () => {
        const idx = this.turnQueue.indexOf(waiter);
        if (idx >= 0) this.turnQueue.splice(idx, 1);
        reject(
          signal?.reason instanceof Error ? signal.reason : new Error("Turn acquisition aborted"),
        );
      };

      const waiter: TurnWaiter = {
        resolve: () => {
          waiter.cleanup();
          resolve();
        },
        reject: (err) => {
          waiter.cleanup();
          reject(err);
        },
        cleanup: () => {
          signal?.removeEventListener("abort", onAbort);
        },
      };

      signal?.addEventListener("abort", onAbort, { once: true });
      this.turnQueue.push(waiter);
    });

    if (!this.isAlive) {
      this.turnInFlight = false;
      throw new Error(`ManagedProcess "${this.key}" died before turn could start`);
    }

    this.touch();
    return this.makeReleaser();
  }

  /** Non-blocking turn claim for unprompted background wakeups; returns null if busy. */
  tryClaimTurn(): (() => void) | null {
    if (!this.isAlive || this.turnInFlight || this.pendingClaim !== null) return null;
    this.turnInFlight = true;
    this.touch();
    return this.makeReleaser();
  }

  /**
   * Claims an idle process turn with a bounded timeout for host adoption via `adoptBackgroundClaim`.
   * If not adopted before `timeoutMs`, releases the turn lock and runs `onExpire`.
   */
  claimBackgroundTurn(timeoutMs: number, onExpire?: () => void): boolean {
    const release = this.tryClaimTurn();
    if (!release) return false;
    const claim: PendingBackgroundClaim = {
      release,
      onExpire,
      timer: setTimeout(
        () => {
          if (this.pendingClaim !== claim) return;
          this.pendingClaim = null;
          try {
            claim.onExpire?.();
          } finally {
            claim.release();
          }
        },
        Math.max(1, timeoutMs),
      ),
    };
    claim.timer.unref?.();
    this.pendingClaim = claim;
    return true;
  }

  /** Adopts a pending background turn claim, returning its turn releaser or null if lapsed. */
  adoptBackgroundClaim(): (() => void) | null {
    const claim = this.pendingClaim;
    if (!claim) return null;
    clearTimeout(claim.timer);
    this.pendingClaim = null;
    if (!this.isAlive) {
      claim.release();
      return null;
    }
    return claim.release;
  }

  /** Abandons a pending unadopted background turn claim immediately. */
  abandonBackgroundClaim(): void {
    this.clearPendingClaim(true);
  }

  private clearPendingClaim(releaseTurn: boolean): void {
    const claim = this.pendingClaim;
    if (!claim) return;
    clearTimeout(claim.timer);
    this.pendingClaim = null;
    if (releaseTurn) {
      claim.release();
    } else {
      this.turnInFlight = false;
    }
  }

  private rejectAllWaiters(error: Error): void {
    while (this.turnQueue.length > 0) {
      const waiter = this.turnQueue.shift();
      waiter?.reject(error);
    }
  }

  private makeReleaser(): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.touch();

      if (!this.isAlive) {
        this.turnInFlight = false;
        this.rejectAllWaiters(new Error(`ManagedProcess "${this.key}" is no longer alive`));
        return;
      }

      const next = this.turnQueue.shift();
      if (next) {
        next.resolve();
      } else {
        this.turnInFlight = false;
      }
    };
  }

  /**
   * Kills the entire process group (parent + all descendant processes), including
   * descendants that trap/ignore SIGTERM after the parent exits.
   */
  kill(reason = "requested"): Promise<void> {
    if (this.killPromise) return this.killPromise;
    this.trace.log("retire", { reason, caller: new Error().stack?.split("\n").slice(2, 8) });
    this.closed = true;
    this.clearPendingClaim(false);
    this.rejectAllWaiters(new Error(`ManagedProcess "${this.key}" is closing`));
    this.killPromise = this.doKill();
    return this.killPromise;
  }

  private async doKill(): Promise<void> {
    const pid = this.proc.pid;
    const deadline = Date.now() + this.gracefulKillTimeoutMs;

    this.trace.log("signal", { signal: "SIGTERM", target: killProcessGroup(pid, "SIGTERM") });

    if (this.proc.exitCode === null) {
      const remaining = Math.max(0, deadline - Date.now());
      await Promise.race([this.proc.exited, Bun.sleep(remaining)]);
    }

    // Even if the parent exited on SIGTERM, descendants may ignore SIGTERM and remain in -pid.
    while (isProcessGroupAlive(pid) && Date.now() < deadline) {
      await Bun.sleep(15);
    }

    if ((this.proc.exitCode === null && !this.proc.signalCode) || isProcessGroupAlive(pid)) {
      this.trace.log("signal", { signal: "SIGKILL", target: killProcessGroup(pid, "SIGKILL") });
      if (this.proc.exitCode === null) {
        await this.proc.exited;
      }
      // Give kernel a brief tick to reap SIGKILLed group members.
      const killDeadline = Date.now() + 250;
      while (isProcessGroupAlive(pid) && Date.now() < killDeadline) {
        await Bun.sleep(10);
      }
    }
  }
}

/**
 * Reusable persistent child-process pool for CLI Agent Runtimes (Claude, Codex, pi, agy).
 * Serializes per-key lifecycle mutations so concurrent restarts never leak duplicate processes.
 */
export class ProcessPool {
  private readonly processes = new Map<string, ManagedProcess>();
  private readonly keyLocks = new Map<string, Promise<void>>();
  private readonly idleTimeoutMs: number;
  private readonly gracefulKillTimeoutMs: number;
  private reaperTimer?: ReturnType<typeof setInterval>;
  private draining = false;

  constructor(options: ProcessPoolOptions = {}) {
    this.idleTimeoutMs = options.idleTimeoutMs ?? 30 * 60 * 1000;
    this.gracefulKillTimeoutMs = options.gracefulKillTimeoutMs ?? 500;
    const reaperIntervalMs = options.reaperIntervalMs ?? 60 * 1000;
    if (reaperIntervalMs > 0) {
      this.reaperTimer = setInterval(() => {
        void this.reapIdle();
      }, reaperIntervalMs);
      this.reaperTimer.unref?.();
    }
  }

  get size(): number {
    return this.processes.size;
  }

  get(key: string): ManagedProcess | undefined {
    const proc = this.processes.get(key);
    if (proc && !proc.isAlive) {
      this.processes.delete(key);
      return undefined;
    }
    return proc;
  }

  getOrCreate(key: string, config: ManagedProcessConfig): Promise<ManagedProcess> {
    return this.withKeyLock(key, async () => {
      if (this.draining) {
        throw new Error(`ProcessPool is draining; refusing new process for "${key}"`);
      }

      const signature = config.signature ?? "";
      const existing = this.get(key);

      if (existing) {
        if (existing.signature === signature || existing.isBusy) {
          existing.touch();
          return existing;
        }
        // Idle process with outdated config signature: recycle atomically under key lock.
        this.processes.delete(key);
        await existing.kill("configuration changed");
      }

      // Re-check draining after async kill before spawning a replacement.
      if (this.draining) {
        throw new Error(`ProcessPool entered draining while recycling "${key}"`);
      }

      const sub = Bun.spawn(config.cmd, {
        cwd: config.cwd,
        env: config.env ? { ...process.env, ...config.env } : process.env,
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
        detached: true,
      });

      const managed = new ManagedProcess(key, signature, sub, this.gracefulKillTimeoutMs);
      this.processes.set(key, managed);
      void sub.exited.then(() => {
        if (this.processes.get(key) === managed) {
          this.processes.delete(key);
        }
      });
      return managed;
    });
  }

  remove(key: string, expected?: ManagedProcess, reason = "pool removal"): Promise<void> {
    return this.withKeyLock(key, async () => {
      const proc = this.processes.get(key);
      if (!proc || (expected && proc !== expected)) return;
      this.processes.delete(key);
      await proc.kill(reason);
    });
  }

  async reapIdle(): Promise<number> {
    let reaped = 0;
    for (const key of Array.from(this.processes.keys())) {
      const proc = this.processes.get(key);
      if (!proc) continue;
      if (!proc.isAlive) {
        this.processes.delete(key);
        continue;
      }
      if (!proc.isBusy && proc.idleMs >= this.idleTimeoutMs) {
        await this.remove(key, proc, "idle timeout");
        reaped++;
      }
    }
    return reaped;
  }

  /** Stops accepting new processes and waits for busy turns to finish unless force=true. */
  async drain(options: { force?: boolean; signal?: AbortSignal } = {}): Promise<void> {
    this.draining = true;
    if (options.force) {
      await this.shutdown();
      return;
    }
    while (this.hasBusyProcesses() && !options.signal?.aborted) {
      await Bun.sleep(25);
    }
  }

  hasBusyProcesses(): boolean {
    for (const proc of this.processes.values()) {
      if (proc.isAlive && proc.isBusy) return true;
    }
    return false;
  }

  async shutdown(): Promise<void> {
    this.draining = true;
    if (this.reaperTimer !== undefined) {
      clearInterval(this.reaperTimer);
      this.reaperTimer = undefined;
    }
    // Wait for any in-flight per-key creations/removals to finish before final cleanup.
    await Promise.allSettled(Array.from(this.keyLocks.values()));
    const all = Array.from(this.processes.keys());
    await Promise.all(all.map((key) => this.remove(key, undefined, "shutdown")));
  }

  private withKeyLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.keyLocks.get(key) ?? Promise.resolve();
    const run = prev.then(fn, fn);
    const cleanup = run.then(
      () => undefined,
      () => undefined,
    );
    const tracked = cleanup.finally(() => {
      if (this.keyLocks.get(key) === tracked) {
        this.keyLocks.delete(key);
      }
    });
    this.keyLocks.set(key, tracked);
    return run;
  }
}
