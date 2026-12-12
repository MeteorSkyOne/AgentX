import { realpathSync, statSync } from "node:fs";
import { BoundedUtf8HeadCollector } from "@agentx/plugin-sdk";
import { MAX_TASK_OUTPUT_BYTES } from "../schema.ts";

export interface ShellExecutionResult {
  status: "completed" | "failed";
  exitCode: number | null;
  stdout: string;
  stderr: string;
  outputTruncated: boolean;
  error: string;
}

interface StreamDrainHandle {
  done: Promise<void>;
  cancel: () => Promise<void>;
}

function startStreamDrain(
  stream: ReadableStream<Uint8Array> | number | null | undefined,
  collector: BoundedUtf8HeadCollector,
): StreamDrainHandle {
  if (!stream || typeof stream === "number") {
    return { done: Promise.resolve(), cancel: async () => {} };
  }
  const reader = stream.getReader();
  let released = false;
  const done = (async () => {
    try {
      while (true) {
        const { value, done: streamDone } = await reader.read();
        if (streamDone) break;
        if (value) collector.append(value);
      }
    } catch {
      // Stream closed or canceled during termination
    } finally {
      if (!released) {
        released = true;
        try {
          reader.releaseLock();
        } catch {
          // Ignore release errors
        }
      }
    }
  })();

  const cancel = async () => {
    try {
      await reader.cancel();
    } catch {
      // Already closed or canceled
    }
  };

  return { done, cancel };
}

function isProcessGroupAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (process.platform === "win32") return false;
  try {
    process.kill(-pid, 0);
    return true;
  } catch (err) {
    const code =
      typeof err === "object" && err !== null && "code" in err
        ? (err as { code?: unknown }).code
        : undefined;
    return code === "EPERM";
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

async function waitForGroupExit(
  pid: number,
  isMainExited: () => boolean,
  mainExitPromise: Promise<unknown>,
  timeoutMs: number,
): Promise<boolean> {
  const deadline = Date.now() + Math.max(10, timeoutMs);
  while (true) {
    if (isMainExited() && !isProcessGroupAlive(pid)) {
      return true;
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      return isMainExited() && !isProcessGroupAlive(pid);
    }
    if (!isMainExited()) {
      await Promise.race([mainExitPromise, Bun.sleep(Math.min(20, remaining))]);
    } else {
      await Bun.sleep(Math.min(20, remaining));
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
 * enforcing bounded UTF-8 stdout/stderr collection, timeout, and abort cleanup
 * (SIGTERM -> SIGKILL `-pid`) across the entire lifetime of the process group and its pipes.
 */
export async function executeShellCommand(options: {
  command: string;
  workspacePath: string;
  timeoutSeconds: number;
  signal?: AbortSignal;
  outputLimitBytes?: number;
  killGraceMs?: number;
  streamDrainGraceMs?: number;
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
  const streamDrainGraceMs = options.streamDrainGraceMs ?? 250;
  const timeoutMs = Math.max(1_000, Math.floor(options.timeoutSeconds * 1_000));
  const stdoutCollector = new BoundedUtf8HeadCollector(limit);
  const stderrCollector = new BoundedUtf8HeadCollector(limit);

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

  const stdoutHandle = startStreamDrain(proc.stdout, stdoutCollector);
  const stderrHandle = startStreamDrain(proc.stderr, stderrCollector);
  const streamsAllSettled = Promise.allSettled([stdoutHandle.done, stderrHandle.done]);

  let timedOut = false;
  let canceled = false;
  let exitSettled = false;
  let exitCode: number | null = null;
  let killPromise: Promise<void> | null = null;

  const mainExitPromise = proc.exited
    .then((code) => {
      exitCode = code;
      exitSettled = true;
    })
    .catch(() => {
      exitSettled = true;
    });

  const killGroup = (): Promise<void> => {
    if (killPromise) return killPromise;
    killPromise = (async () => {
      if (!exitSettled || isProcessGroupAlive(proc.pid)) {
        signalProcessGroup(proc.pid, "SIGTERM");
        const exitedAfterTerm = await waitForGroupExit(
          proc.pid,
          () => exitSettled,
          mainExitPromise,
          killGraceMs,
        );
        if (!exitedAfterTerm) {
          signalProcessGroup(proc.pid, "SIGKILL");
          await waitForGroupExit(proc.pid, () => exitSettled, mainExitPromise, 500);
        }
      }
      // Give pipes a brief bounded drain window; cancel if a detached descendant still holds them.
      await Promise.race([
        streamsAllSettled,
        Bun.sleep(streamDrainGraceMs).then(async () => {
          await Promise.allSettled([stdoutHandle.cancel(), stderrHandle.cancel()]);
        }),
      ]);
    })();
    return killPromise;
  };

  let triggerInterrupt!: () => void;
  const interruptPromise = new Promise<void>((resolve) => {
    triggerInterrupt = resolve;
  });

  const onAbort = () => {
    canceled = true;
    void killGroup();
    triggerInterrupt();
  };
  options.signal?.addEventListener("abort", onAbort, { once: true });

  const timeoutTimer = setTimeout(() => {
    timedOut = true;
    void killGroup();
    triggerInterrupt();
  }, timeoutMs);
  timeoutTimer.unref?.();

  const fullCompletion = Promise.all([mainExitPromise, streamsAllSettled]).then(() => undefined);

  try {
    await Promise.race([fullCompletion, interruptPromise]);
    if (timedOut || canceled) {
      await killGroup();
    } else if (isProcessGroupAlive(proc.pid)) {
      // Parent and pipes closed cleanly, but a backgrounded child in the same group survived with closed stdio.
      await killGroup();
    }
  } finally {
    clearTimeout(timeoutTimer);
    options.signal?.removeEventListener("abort", onAbort);
    if (!exitSettled || isProcessGroupAlive(proc.pid)) {
      await killGroup();
    }
  }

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
