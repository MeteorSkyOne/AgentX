import { accessSync, constants, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { TerminalError } from "./errors.ts";

export interface PtyHandle {
  readonly pid: number;
  readonly exited: Promise<number>;
  write(data: Uint8Array): void;
  resize(cols: number, rows: number): void;
  closeTerminal(): void;
  terminate(options?: { force?: boolean; graceMs?: number }): Promise<void>;
  killSessionOrphans(): void;
}

export interface SpawnPtyOptions {
  shell: string;
  cwd: string;
  cols: number;
  rows: number;
  onData: (chunk: Uint8Array) => void;
}

function isExecutableFile(filePath: string): boolean {
  try {
    const st = statSync(filePath);
    if (!st.isFile()) return false;
    accessSync(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function resolveTerminalShell(override?: string): string {
  const candidates = [override?.trim(), process.env.SHELL?.trim(), "/bin/bash", "/bin/sh"].filter(
    (c): c is string => Boolean(c),
  );
  for (const candidate of candidates) {
    if (isExecutableFile(candidate)) return candidate;
  }
  throw new TerminalError(500, "shell_unavailable", "No executable shell found for terminal");
}

export function resolveWorkspaceCwd(rawPath: string): string {
  if (!rawPath || rawPath.includes("\0")) {
    throw new TerminalError(400, "invalid_workspace_path", "Invalid workspace path");
  }
  try {
    const real = realpathSync(rawPath);
    const st = statSync(real);
    if (!st.isDirectory()) {
      throw new TerminalError(400, "invalid_workspace_path", "Workspace path is not a directory");
    }
    return real;
  } catch (err) {
    if (err instanceof TerminalError) throw err;
    throw new TerminalError(400, "invalid_workspace_path", "Workspace directory does not exist");
  }
}

/**
 * Lists all Linux PIDs belonging to the given PTY session (`sid === sessionPid`)
 * so job-control background children placed in separate PGIDs are never leaked.
 */
export function listSessionPids(sessionPid: number): number[] {
  if (!Number.isFinite(sessionPid) || sessionPid <= 0) return [];
  const pids: number[] = [];
  try {
    for (const entry of readdirSync("/proc")) {
      if (!/^\d+$/.test(entry)) continue;
      const pid = Number(entry);
      try {
        const stat = readFileSync(`/proc/${entry}/stat`, "utf8");
        const closeParen = stat.lastIndexOf(")");
        if (closeParen < 0) continue;
        const fields = stat.slice(closeParen + 2).split(" ");
        const procSid = Number(fields[3]);
        if (procSid === sessionPid) {
          pids.push(pid);
        }
      } catch {
        // Process may have exited concurrently.
      }
    }
  } catch {
    // Non-Linux platforms without /proc fall back to process group kill.
  }
  return pids;
}

function signalPids(pids: Iterable<number>, signal: NodeJS.Signals): void {
  const unique = new Set<number>(pids);
  for (const pid of unique) {
    if (pid <= 0 || pid === process.pid) continue;
    try {
      process.kill(pid, signal);
    } catch {
      // Already exited.
    }
  }
}

function signalProcessGroupAndSession(
  rootPid: number,
  signal: NodeJS.Signals,
  extraPids: number[] = [],
  includeRoot = true,
): void {
  const sessionPids = listSessionPids(rootPid);
  const targets = includeRoot
    ? [...sessionPids, ...extraPids]
    : [...sessionPids, ...extraPids].filter((pid) => pid !== rootPid);
  signalPids(targets, signal);
  if (includeRoot && rootPid > 0 && rootPid !== process.pid) {
    try {
      process.kill(-rootPid, signal);
    } catch {
      // Process group already gone.
    }
    try {
      process.kill(rootPid, signal);
    } catch {
      // Already exited.
    }
  }
}

export function spawnPtyProcess(options: SpawnPtyOptions): PtyHandle {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined) env[k] = v;
  }
  env.TERM = "xterm-256color";
  env.COLORTERM = "truecolor";
  env.PWD = options.cwd;

  const proc = Bun.spawn([options.shell], {
    cwd: options.cwd,
    env,
    terminal: {
      cols: options.cols,
      rows: options.rows,
      name: "xterm-256color",
      data(_term, data) {
        if (data.byteLength === 0) return;
        // Copy bytes immediately because Bun may reuse the internal PTY read buffer.
        options.onData(new Uint8Array(data));
      },
    },
  });

  let closed = false;
  let exitSettled = false;
  let cleanedUp = false;
  const exited = proc.exited.finally(() => {
    exitSettled = true;
  });

  const closeTerminal = () => {
    if (closed) return;
    closed = true;
    try {
      proc.terminal?.close();
    } catch {
      // Ignore already closed terminal fd.
    }
  };

  const cleanupOrphansOnceAfterExit = () => {
    if (cleanedUp) return;
    cleanedUp = true;
    closeTerminal();
    // Root shell already exited; only terminate still-live session orphans without touching rootPid.
    const orphans = listSessionPids(proc.pid).filter(
      (pid) => pid !== proc.pid && pid !== process.pid,
    );
    if (orphans.length > 0) {
      signalPids(orphans, "SIGKILL");
    }
  };

  let activeTerminate: Promise<void> | null = null;

  return {
    pid: proc.pid,
    exited,
    write(data: Uint8Array) {
      if (closed || exitSettled || !proc.terminal) {
        throw new TerminalError(409, "terminal_exited", "Terminal session has exited");
      }
      proc.terminal.write(data);
    },
    resize(cols: number, rows: number) {
      if (closed || exitSettled || !proc.terminal) {
        throw new TerminalError(409, "terminal_exited", "Terminal session has exited");
      }
      proc.terminal.resize(cols, rows);
    },
    closeTerminal,
    killSessionOrphans() {
      if (cleanedUp) return;
      if (exitSettled) {
        cleanupOrphansOnceAfterExit();
        return;
      }
      signalProcessGroupAndSession(proc.pid, "SIGKILL");
    },
    terminate(termOpts: { force?: boolean; graceMs?: number } = {}): Promise<void> {
      if (cleanedUp) return Promise.resolve();
      if (activeTerminate) return activeTerminate;
      activeTerminate = (async () => {
        if (exitSettled) {
          cleanupOrphansOnceAfterExit();
          return;
        }
        const snapshotPids = listSessionPids(proc.pid);
        closeTerminal();
        if (!termOpts.force && !exitSettled) {
          signalProcessGroupAndSession(proc.pid, "SIGTERM", snapshotPids, true);
          const graceMs = Math.max(0, termOpts.graceMs ?? 300);
          if (graceMs > 0) {
            await Promise.race([exited.catch(() => {}), Bun.sleep(graceMs)]);
          }
        }
        const remainingBeforeKill = listSessionPids(proc.pid).filter(
          (pid) => pid !== process.pid && (!exitSettled || pid !== proc.pid),
        );
        if (!exitSettled) {
          signalProcessGroupAndSession(proc.pid, "SIGKILL", snapshotPids, true);
          await Promise.race([exited.catch(() => {}), Bun.sleep(500)]);
        } else if (remainingBeforeKill.length > 0) {
          signalPids(remainingBeforeKill, "SIGKILL");
        }
        // Final sweep catches any grandchild forked right before shell exit without re-signaling a dead rootPid.
        const finalOrphans = listSessionPids(proc.pid).filter(
          (pid) => pid !== process.pid && (!exitSettled || pid !== proc.pid),
        );
        if (!exitSettled) {
          signalProcessGroupAndSession(proc.pid, "SIGKILL", finalOrphans, true);
        } else if (finalOrphans.length > 0) {
          signalPids(finalOrphans, "SIGKILL");
        }
        cleanedUp = true;
      })();
      return activeTerminate;
    },
  };
}
