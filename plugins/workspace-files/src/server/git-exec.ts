import { realpathSync } from "node:fs";
import { relative } from "node:path";
import { isInsideRealRoot, WorkspaceFilesError } from "./fs-guard.ts";

const DEFAULT_GIT_TIMEOUT_MS = 5_000;
const MAX_GIT_STDOUT_BYTES = 1024 * 1024;
const SAFE_GIT_REF_RE = /^[A-Za-z0-9][A-Za-z0-9._/~^-]{0,127}$/;

export class ActiveOperationsTracker {
  private readonly controllers = new Set<AbortController>();
  private readonly inflight = new Set<Promise<unknown>>();
  private quiesced = false;

  get isQuiesced(): boolean {
    return this.quiesced;
  }

  quiesce(): void {
    this.quiesced = true;
    for (const ctrl of Array.from(this.controllers)) {
      ctrl.abort(new WorkspaceFilesError(503, "plugin_draining", "Plugin is draining"));
    }
  }

  async drain(): Promise<void> {
    this.quiesce();
    await Promise.allSettled(Array.from(this.inflight));
  }

  run<T>(fn: (signal: AbortSignal) => Promise<T>): Promise<T> {
    if (this.quiesced) {
      return Promise.reject(new WorkspaceFilesError(503, "plugin_draining", "Plugin is draining"));
    }
    const ctrl = new AbortController();
    this.controllers.add(ctrl);
    const task = fn(ctrl.signal).finally(() => {
      this.controllers.delete(ctrl);
      this.inflight.delete(task);
    });
    this.inflight.add(task);
    return task;
  }
}

function killProcessGroup(pid: number | undefined): void {
  if (!pid || pid <= 0) return;
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Process already exited.
    }
  }
}

export function validateGitRef(raw: string): string {
  const ref = raw.trim();
  if (
    !ref ||
    ref.startsWith("-") ||
    ref.includes("..") ||
    ref.includes("@{") ||
    ref.endsWith(".lock") ||
    !SAFE_GIT_REF_RE.test(ref)
  ) {
    throw new WorkspaceFilesError(400, "invalid_git_ref", "Invalid git ref or commit hash");
  }
  return ref;
}

export interface GitExecBytesResult {
  exitCode: number;
  stdout: Buffer;
  stderr: string;
  truncated: boolean;
}

export async function execGitBytes(
  cwd: string,
  args: string[],
  options: { timeoutMs?: number; maxBytes?: number; signal?: AbortSignal } = {},
): Promise<GitExecBytesResult> {
  if (options.signal?.aborted) {
    throw new WorkspaceFilesError(503, "aborted", "Git operation aborted");
  }
  const timeoutMs = options.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS;
  const maxBytes = options.maxBytes ?? MAX_GIT_STDOUT_BYTES;
  const proc = Bun.spawn(["git", "--literal-pathspecs", ...args], {
    cwd,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" },
    stdout: "pipe",
    stderr: "pipe",
    detached: true,
  });

  let timedOut = false;
  let aborted = false;
  let truncated = false;
  const onAbort = () => {
    aborted = true;
    killProcessGroup(proc.pid);
  };
  options.signal?.addEventListener("abort", onAbort, { once: true });
  const timer = setTimeout(() => {
    timedOut = true;
    killProcessGroup(proc.pid);
  }, timeoutMs);
  timer.unref?.();

  const readCapped = async (
    stream: ReadableStream<Uint8Array>,
    cap: number,
    killOnCap: boolean,
  ): Promise<Buffer> => {
    const reader = stream.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.length === 0) continue;
        if (total + value.length > cap) {
          const remain = Math.max(0, cap - total);
          if (remain > 0) chunks.push(value.subarray(0, remain));
          if (killOnCap) {
            truncated = true;
            killProcessGroup(proc.pid);
          }
          break;
        }
        chunks.push(value);
        total += value.length;
      }
    } catch {
      // Stream closed when process killed.
    } finally {
      reader.releaseLock();
    }
    return Buffer.concat(chunks);
  };

  try {
    const [stdout, stderrBuf, exitCode] = await Promise.all([
      readCapped(proc.stdout, maxBytes, true),
      readCapped(proc.stderr, 32 * 1024, false),
      proc.exited,
    ]);
    if (aborted) throw new WorkspaceFilesError(503, "aborted", "Git operation aborted");
    if (timedOut) throw new WorkspaceFilesError(504, "git_timeout", "Git command timed out");
    return { exitCode, stdout, stderr: stderrBuf.toString("utf8"), truncated };
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", onAbort);
  }
}

export async function execGit(
  cwd: string,
  args: string[],
  options: { timeoutMs?: number; maxBytes?: number; signal?: AbortSignal } = {},
) {
  const res = await execGitBytes(cwd, args, options);
  return { ...res, stdout: res.stdout.toString("utf8") };
}

export async function resolveGitContext(
  rootReal: string,
  signal?: AbortSignal,
): Promise<{ isGitRepo: false } | { isGitRepo: true; relPrefix: string }> {
  const probe = await execGit(rootReal, ["rev-parse", "--show-toplevel"], {
    timeoutMs: 2_000,
    signal,
  });
  if (probe.exitCode !== 0) return { isGitRepo: false };
  const topRaw = probe.stdout.trim();
  if (!topRaw) return { isGitRepo: false };
  let topReal: string;
  try {
    topReal = realpathSync(topRaw);
  } catch {
    return { isGitRepo: false };
  }
  if (!isInsideRealRoot(topReal, rootReal)) return { isGitRepo: false };
  const relPrefix = topReal === rootReal ? "" : relative(topReal, rootReal).replaceAll("\\", "/");
  return { isGitRepo: true, relPrefix };
}

export function stripWorkspacePrefix(repoRelPath: string, relPrefix: string): string | null {
  if (!relPrefix) return repoRelPath;
  const prefix = `${relPrefix}/`;
  if (!repoRelPath.startsWith(prefix)) return null;
  return repoRelPath.slice(prefix.length);
}
