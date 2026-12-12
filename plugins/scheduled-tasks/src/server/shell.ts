import { realpathSync, statSync } from "node:fs";
import { MAX_TASK_OUTPUT_BYTES } from "../schema.ts";

export interface ShellExecutionResult {
  status: "completed" | "failed";
  exitCode: number | null;
  stdout: string;
  stderr: string;
  outputTruncated: boolean;
  error: string;
}

class BoundedTextCollector {
  private readonly limitBytes: number;
  private readonly chunks: Buffer[] = [];
  private collectedBytes = 0;
  truncated = false;

  constructor(limitBytes: number) {
    this.limitBytes = Math.max(1, limitBytes);
  }

  append(chunk: Uint8Array): void {
    if (chunk.byteLength === 0) return;
    if (this.collectedBytes >= this.limitBytes) {
      this.truncated = true;
      return;
    }
    const remaining = this.limitBytes - this.collectedBytes;
    if (chunk.byteLength > remaining) {
      this.chunks.push(Buffer.from(chunk.subarray(0, remaining)));
      this.collectedBytes += remaining;
      this.truncated = true;
      return;
    }
    this.chunks.push(Buffer.from(chunk));
    this.collectedBytes += chunk.byteLength;
  }

  toString(): string {
    if (this.chunks.length === 0) return "";
    const combined = Buffer.concat(this.chunks);
    return new TextDecoder("utf-8", { fatal: false }).decode(combined, { stream: true });
  }
}

async function drainReadableInto(
  stream: ReadableStream<Uint8Array> | number | null | undefined,
  collector: BoundedTextCollector,
): Promise<void> {
  if (!stream || typeof stream === "number") return;
  const reader = stream.getReader();
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value) collector.append(value);
    }
  } catch {
    // Stream closed on termination
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // Ignore release errors
    }
  }
}

function signalProcessGroup(pid: number, signal: NodeJS.Signals): void {
  if (!Number.isInteger(pid) || pid <= 0) return;
  try {
    process.kill(-pid, signal);
  } catch {
    try {
      process.kill(pid, signal);
    } catch {
      // Already exited
    }
  }
}

function resolveWorkspaceDir(workspacePath: string): string {
  const real = realpathSync(workspacePath);
  const st = statSync(real);
  if (!st.isDirectory()) {
    throw new Error(`Workspace path is not a directory: "${workspacePath}"`);
  }
  return real;
}

/**
 * Executes a shell command inside a detached process group rooted at `workspacePath`,
 * enforcing bounded stdout/stderr collection, timeout, and abort cleanup (SIGTERM -> SIGKILL `-pid`).
 */
export async function executeShellCommand(options: {
  command: string;
  workspacePath: string;
  timeoutSeconds: number;
  signal?: AbortSignal;
  outputLimitBytes?: number;
  killGraceMs?: number;
}): Promise<ShellExecutionResult> {
  let cwd: string;
  try {
    cwd = resolveWorkspaceDir(options.workspacePath);
  } catch (err) {
    return {
      status: "failed",
      exitCode: null,
      stdout: "",
      stderr: "",
      outputTruncated: false,
      error: `Workspace unavailable: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  if (options.signal?.aborted) {
    return {
      status: "failed",
      exitCode: null,
      stdout: "",
      stderr: "",
      outputTruncated: false,
      error: "command canceled",
    };
  }

  const limit = options.outputLimitBytes ?? MAX_TASK_OUTPUT_BYTES;
  const killGraceMs = options.killGraceMs ?? 300;
  const timeoutMs = Math.max(1_000, Math.floor(options.timeoutSeconds * 1_000));
  const stdoutCollector = new BoundedTextCollector(limit);
  const stderrCollector = new BoundedTextCollector(limit);

  const shellCmd =
    process.platform === "win32"
      ? ["cmd.exe", "/C", options.command]
      : ["/bin/sh", "-lc", options.command];

  const proc = Bun.spawn(shellCmd, {
    cwd,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    detached: process.platform !== "win32",
  });

  let timedOut = false;
  let canceled = false;
  let killing = false;
  let exitSettled = false;

  const killGroup = async () => {
    if (killing || exitSettled) return;
    killing = true;
    signalProcessGroup(proc.pid, "SIGTERM");
    await Promise.race([proc.exited.catch(() => {}), Bun.sleep(killGraceMs)]);
    if (!exitSettled) {
      signalProcessGroup(proc.pid, "SIGKILL");
      await Promise.race([proc.exited.catch(() => {}), Bun.sleep(500)]);
    }
  };

  const onAbort = () => {
    canceled = true;
    void killGroup();
  };
  options.signal?.addEventListener("abort", onAbort, { once: true });

  const timeoutTimer = setTimeout(() => {
    timedOut = true;
    void killGroup();
  }, timeoutMs);
  timeoutTimer.unref?.();

  const stdoutDone = drainReadableInto(proc.stdout, stdoutCollector);
  const stderrDone = drainReadableInto(proc.stderr, stderrCollector);

  let exitCode: number | null = null;
  try {
    exitCode = await proc.exited;
    exitSettled = true;
  } finally {
    clearTimeout(timeoutTimer);
    options.signal?.removeEventListener("abort", onAbort);
    if (!exitSettled) {
      await killGroup();
    }
  }

  await Promise.allSettled([stdoutDone, stderrDone]);

  const stdout = stdoutCollector.toString();
  const stderr = stderrCollector.toString();
  const outputTruncated = stdoutCollector.truncated || stderrCollector.truncated;

  if (timedOut) {
    return {
      status: "failed",
      exitCode: null,
      stdout,
      stderr,
      outputTruncated,
      error: "command timed out",
    };
  }
  if (canceled) {
    return {
      status: "failed",
      exitCode: null,
      stdout,
      stderr,
      outputTruncated,
      error: "command canceled",
    };
  }
  if (exitCode === 0) {
    return {
      status: "completed",
      exitCode: 0,
      stdout,
      stderr,
      outputTruncated,
      error: "",
    };
  }
  return {
    status: "failed",
    exitCode,
    stdout,
    stderr,
    outputTruncated,
    error: `command exited with status ${exitCode ?? "unknown"}`,
  };
}
