import type { ManagedProcess } from "./process.ts";

export function killProcessGroup(pid: number, signal: NodeJS.Signals): "group" | "pid" | "none" {
  try {
    process.kill(-pid, signal);
    return "group";
  } catch {
    try {
      process.kill(pid, signal);
      return "pid";
    } catch {
      return "none";
    }
  }
}

export function isProcessGroupAlive(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Lifecycle metadata only. Never log RPC bodies, stderr, arguments or environment. */
export class ProcessTrace {
  private readonly started = performance.now();
  private runtime?: string;
  private lastRead?: number;
  private bytes = 0;
  private method?: string;

  constructor(private readonly child: ManagedProcess) {}

  attach(runtime: string): void {
    this.runtime = runtime;
    this.log("attached");
  }

  read(size: number): void {
    this.lastRead = performance.now();
    this.bytes += size;
  }

  request(method: string): void {
    this.method = method;
    if (["session/prompt", "session/cancel", "turn/start", "turn/interrupt"].includes(method)) {
      this.log("request");
    }
  }

  log(event: string, details: Record<string, unknown> = {}, cause?: unknown): void {
    if (!this.runtime) return;
    const { key, proc, isBusy, isAlive } = this.child;
    const now = performance.now();
    const error = cause instanceof Error ? cause : undefined;
    console.error(
      JSON.stringify({
        source: "runtime-process",
        at: new Date().toISOString(),
        hostPid: process.pid,
        runtime: this.runtime,
        sessionKey: key,
        pid: proc.pid,
        event,
        ageMs: Math.round(now - this.started),
        hostUptimeMs: Math.round(now),
        rssBytes: process.memoryUsage.rss(),
        busy: isBusy,
        alive: isAlive,
        exitCode: proc.exitCode,
        signalCode: proc.signalCode,
        method: this.method,
        stdoutBytes: this.bytes,
        lastReadMsAgo: this.lastRead === undefined ? null : Math.round(now - this.lastRead),
        error: error?.name,
        code: error && "code" in error ? String(error.code) : undefined,
        message: error?.message.slice(0, 240),
        ...details,
      }),
    );
  }
}
