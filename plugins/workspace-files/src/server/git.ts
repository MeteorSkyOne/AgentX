import { realpathSync } from "node:fs";
import { relative } from "node:path";
import type {
  GitChangedFile,
  GitCommitEntry,
  WorkspaceGitDiffResponse,
  WorkspaceGitHistoryResponse,
  WorkspaceGitStatusResponse,
} from "../schema.ts";
import { isInsideRealRoot, normalizeWorkspaceRelPath, WorkspaceFilesError } from "./fs-guard.ts";

const DEFAULT_GIT_TIMEOUT_MS = 5_000;
const MAX_GIT_STDOUT_BYTES = 1024 * 1024;
const MAX_HISTORY_LIMIT = 200;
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

function validateGitRef(raw: string): string {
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

interface GitExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  truncated: boolean;
}

async function execGit(
  cwd: string,
  args: string[],
  options: { timeoutMs?: number; maxBytes?: number; signal?: AbortSignal } = {},
): Promise<GitExecResult> {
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
  ): Promise<string> => {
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
    return Buffer.concat(chunks).toString("utf8");
  };

  try {
    const [stdout, stderr, exitCode] = await Promise.all([
      readCapped(proc.stdout, maxBytes, true),
      readCapped(proc.stderr, 32 * 1024, false),
      proc.exited,
    ]);
    if (aborted) {
      throw new WorkspaceFilesError(503, "aborted", "Git operation aborted");
    }
    if (timedOut) {
      throw new WorkspaceFilesError(504, "git_timeout", "Git command timed out");
    }
    return { exitCode, stdout, stderr, truncated };
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", onAbort);
  }
}

async function resolveGitContext(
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
  if (!isInsideRealRoot(topReal, rootReal)) {
    return { isGitRepo: false };
  }
  const relPrefix = topReal === rootReal ? "" : relative(topReal, rootReal).replaceAll("\\", "/");
  return { isGitRepo: true, relPrefix };
}

function stripWorkspacePrefix(repoRelPath: string, relPrefix: string): string | null {
  if (!relPrefix) return repoRelPath;
  const prefix = `${relPrefix}/`;
  if (!repoRelPath.startsWith(prefix)) return null;
  return repoRelPath.slice(prefix.length);
}

export async function getWorkspaceGitStatus(
  rootReal: string,
  workspaceId: string,
  signal?: AbortSignal,
): Promise<WorkspaceGitStatusResponse> {
  const gitCtx = await resolveGitContext(rootReal, signal);
  if (!gitCtx.isGitRepo) {
    return {
      workspaceId,
      isGitRepo: false,
      branch: "",
      ahead: 0,
      behind: 0,
      staged: [],
      unstaged: [],
      untracked: [],
    };
  }

  const res = await execGit(rootReal, ["status", "--porcelain=v2", "--branch", "-z", "--", "."], {
    signal,
  });
  if (res.exitCode !== 0) {
    throw new WorkspaceFilesError(500, "git_failed", res.stderr.trim() || "git status failed");
  }

  let branch = "";
  let ahead = 0;
  let behind = 0;
  const staged: GitChangedFile[] = [];
  const unstaged: GitChangedFile[] = [];
  const untracked: string[] = [];

  const tokens = res.stdout.split("\0");
  for (let i = 0; i < tokens.length; i++) {
    const entry = tokens[i];
    if (!entry) continue;

    if (entry.startsWith("# branch.head ")) {
      branch = entry.slice("# branch.head ".length).trim();
    } else if (entry.startsWith("# branch.ab ")) {
      const m = entry.match(/\+(\d+)\s+-(\d+)/);
      if (m) {
        ahead = Number(m[1] ?? 0);
        behind = Number(m[2] ?? 0);
      }
    } else if (entry.startsWith("? ")) {
      const scoped = stripWorkspacePrefix(entry.slice(2), gitCtx.relPrefix);
      if (scoped) untracked.push(scoped);
    } else if (entry.startsWith("1 ")) {
      const xy = entry.slice(2, 4);
      const parts = entry.split(" ");
      const scoped = stripWorkspacePrefix(parts.slice(8).join(" "), gitCtx.relPrefix);
      if (!scoped) continue;
      const x = xy[0] ?? ".";
      const y = xy[1] ?? ".";
      if (x !== ".") staged.push({ path: scoped, status: x });
      if (y !== ".") unstaged.push({ path: scoped, status: y });
    } else if (entry.startsWith("2 ")) {
      const xy = entry.slice(2, 4);
      const parts = entry.split(" ");
      const scoped = stripWorkspacePrefix(parts.slice(9).join(" "), gitCtx.relPrefix);
      const rawOrig = tokens[i + 1] ?? "";
      i += 1;
      if (!scoped) continue;
      const origPath =
        (rawOrig ? stripWorkspacePrefix(rawOrig, gitCtx.relPrefix) : null) ?? undefined;
      const x = xy[0] ?? ".";
      const y = xy[1] ?? ".";
      if (x !== ".") staged.push({ path: scoped, status: x, origPath });
      if (y !== ".") unstaged.push({ path: scoped, status: y, origPath });
    } else if (entry.startsWith("u ")) {
      const xy = entry.slice(2, 4);
      const parts = entry.split(" ");
      const scoped = stripWorkspacePrefix(parts.slice(10).join(" "), gitCtx.relPrefix);
      if (scoped) unstaged.push({ path: scoped, status: xy });
    }
  }

  return {
    workspaceId,
    isGitRepo: true,
    branch,
    ahead,
    behind,
    staged,
    unstaged,
    untracked,
  };
}

export async function getWorkspaceGitDiff(
  rootReal: string,
  workspaceId: string,
  options: { path?: string; staged?: boolean; commit?: string },
  signal?: AbortSignal,
): Promise<WorkspaceGitDiffResponse> {
  const relPath = normalizeWorkspaceRelPath(options.path, { allowEmpty: true });
  const commit = options.commit?.trim() ? validateGitRef(options.commit) : "";
  const staged = Boolean(options.staged);

  const gitCtx = await resolveGitContext(rootReal, signal);
  if (!gitCtx.isGitRepo) {
    return {
      workspaceId,
      isGitRepo: false,
      path: relPath,
      staged,
      commit,
      diff: "",
      truncated: false,
    };
  }

  const args = commit
    ? ["show", "--format=", "--patch", "--relative", "--no-color", commit, "--", relPath || "."]
    : ["diff", "--relative", "--no-color", ...(staged ? ["--cached"] : []), "--", relPath || "."];

  const res = await execGit(rootReal, args, { signal });
  if (res.exitCode !== 0 && !res.truncated) {
    throw new WorkspaceFilesError(
      commit ? 404 : 500,
      "git_diff_failed",
      res.stderr.trim() || "git diff failed",
    );
  }

  return {
    workspaceId,
    isGitRepo: true,
    path: relPath,
    staged,
    commit,
    diff: res.stdout,
    truncated: res.truncated,
  };
}

export async function getWorkspaceGitHistory(
  rootReal: string,
  workspaceId: string,
  options: { limit?: number; path?: string },
  signal?: AbortSignal,
): Promise<WorkspaceGitHistoryResponse> {
  const relPath = normalizeWorkspaceRelPath(options.path, { allowEmpty: true });
  const limit = Math.min(Math.max(1, options.limit ?? 30), MAX_HISTORY_LIMIT);

  const gitCtx = await resolveGitContext(rootReal, signal);
  if (!gitCtx.isGitRepo) {
    return { workspaceId, isGitRepo: false, commits: [] };
  }

  const args = [
    "log",
    "-n",
    String(limit),
    "--format=%H%x1f%h%x1f%an%x1f%aI%x1f%s%x1e",
    "--",
    relPath || ".",
  ];

  const res = await execGit(rootReal, args, { signal });
  if (res.exitCode !== 0) {
    // Empty repository with zero commits yet
    if (/does not have any commits yet/i.test(res.stderr)) {
      return { workspaceId, isGitRepo: true, commits: [] };
    }
    throw new WorkspaceFilesError(500, "git_log_failed", res.stderr.trim() || "git log failed");
  }

  const commits: GitCommitEntry[] = [];
  for (const rawRecord of res.stdout.split("\x1e")) {
    const trimmed = rawRecord.trim();
    if (!trimmed) continue;
    const [hash = "", shortHash = "", author = "", date = "", subject = ""] = trimmed.split("\x1f");
    if (!hash) continue;
    commits.push({ hash, shortHash, author, date, subject });
  }

  return { workspaceId, isGitRepo: true, commits };
}
