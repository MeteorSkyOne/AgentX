import type { Subprocess } from "bun";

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

export class ManagedProcess {
  readonly key: string;
  readonly signature: string;
  readonly proc: Subprocess<"pipe", "pipe", "pipe">;
  private lastActivityAt: number;
  private turnInFlight = false;
  private readonly turnQueue: Array<() => void> = [];
  private closed = false;
  private readonly gracefulKillTimeoutMs: number;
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
  }

  get pid(): number {
    return this.proc.pid;
  }

  get isAlive(): boolean {
    return !this.closed && this.proc.exitCode === null;
  }

  get isBusy(): boolean {
    return this.turnInFlight || this.turnQueue.length > 0;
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
        reject(signal.reason ?? new Error("Turn acquisition aborted"));
        return;
      }
      const onAbort = () => {
        const idx = this.turnQueue.indexOf(grant);
        if (idx >= 0) this.turnQueue.splice(idx, 1);
        reject(signal?.reason ?? new Error("Turn acquisition aborted"));
      };
      const grant = () => {
        signal?.removeEventListener("abort", onAbort);
        resolve();
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      this.turnQueue.push(grant);
    });

    this.touch();
    return this.makeReleaser();
  }

  /** Non-blocking turn claim for unprompted background wakeups; returns null if busy. */
  tryClaimTurn(): (() => void) | null {
    if (!this.isAlive || this.turnInFlight) return null;
    this.turnInFlight = true;
    this.touch();
    return this.makeReleaser();
  }

  private makeReleaser(): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.touch();
      const next = this.turnQueue.shift();
      if (next) {
        next();
      } else {
        this.turnInFlight = false;
      }
    };
  }

  /** Kills the entire process group (parent + all descendant processes) cleanly. */
  async kill(): Promise<void> {
    if (this.closed) return;
    this.closed = true;

    const pid = this.proc.pid;
    if (this.proc.exitCode !== null) return;

    killProcessGroup(pid, "SIGTERM");

    const exitedCleanly = await Promise.race([
      this.proc.exited.then(() => true),
      Bun.sleep(this.gracefulKillTimeoutMs).then(() => false),
    ]);

    if (!exitedCleanly && this.proc.exitCode === null) {
      killProcessGroup(pid, "SIGKILL");
      await this.proc.exited;
    }
  }
}

/**
 * Reusable persistent child-process pool for CLI Agent Runtimes (Claude, Codex, pi, agy).
 * Handles process-group cleanup, turn serialization, signature-based recycling, and idle reaping.
 */
export class ProcessPool {
  private readonly processes = new Map<string, ManagedProcess>();
  private readonly idleTimeoutMs: number;
  private readonly gracefulKillTimeoutMs: number;
  private reaperTimer?: ReturnType<typeof setInterval>;
  private draining = false;

  constructor(options: ProcessPoolOptions = {}) {
    this.idleTimeoutMs = options.idleTimeoutMs ?? 30 * 60 * 1000;
    this.gracefulKillTimeoutMs = options.gracefulKillTimeoutMs ?? 2_000;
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

  async getOrCreate(key: string, config: ManagedProcessConfig): Promise<ManagedProcess> {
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
      // Idle process with outdated config signature: recycle cleanly before starting next turn.
      await this.remove(key);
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
  }

  async remove(key: string): Promise<void> {
    const proc = this.processes.get(key);
    if (!proc) return;
    this.processes.delete(key);
    await proc.kill();
  }

  async reapIdle(): Promise<number> {
    let reaped = 0;
    for (const [key, proc] of Array.from(this.processes.entries())) {
      if (!proc.isAlive) {
        this.processes.delete(key);
        continue;
      }
      if (!proc.isBusy && proc.idleMs >= this.idleTimeoutMs) {
        await this.remove(key);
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
    const all = Array.from(this.processes.keys());
    await Promise.all(all.map((key) => this.remove(key)));
  }
}

function killProcessGroup(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal);
  } catch {
    try {
      process.kill(pid, signal);
    } catch {
      // Process already exited.
    }
  }
}
