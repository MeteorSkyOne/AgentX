import type {
  GitChangedFile,
  GitCommitEntry,
  WorkspaceGitChange,
  WorkspaceGitHistoryResponse,
  WorkspaceGitScope,
  WorkspaceGitStatusResponse,
} from "../schema.ts";
import { normalizeWorkspaceRelPath, WorkspaceFilesError } from "./fs-guard.ts";
import {
  ActiveOperationsTracker,
  execGit,
  execGitBytes,
  resolveGitContext,
  stripWorkspacePrefix,
  validateGitRef,
} from "./git-exec.ts";

export { getWorkspaceGitDiff } from "./git-diff.ts";
export {
  ActiveOperationsTracker,
  execGit,
  execGitBytes,
  resolveGitContext,
  stripWorkspacePrefix,
  validateGitRef,
};

const MAX_HISTORY_LIMIT = 200;

function parseNameStatusZ(raw: string): WorkspaceGitChange[] {
  const tokens = raw.split("\0");
  const changes: WorkspaceGitChange[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const code = tokens[i];
    if (!code) continue;
    if (code.startsWith("R") || code.startsWith("C")) {
      const oldPath = tokens[i + 1] ?? "";
      const newPath = tokens[i + 2] ?? "";
      i += 2;
      if (newPath) {
        changes.push({ path: newPath, oldPath: oldPath || undefined, status: code[0] ?? "R" });
      }
    } else {
      const filePath = tokens[i + 1] ?? "";
      i += 1;
      if (filePath) changes.push({ path: filePath, status: code[0] ?? "M" });
    }
  }
  return changes;
}

export async function resolveDefaultBranchTarget(
  rootReal: string,
  compareRef: string,
  signal?: AbortSignal,
): Promise<string> {
  const candidates: string[] = [];
  const upstreamRes = await execGit(
    rootReal,
    ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"],
    { signal },
  );
  if (upstreamRes.exitCode === 0) {
    const upstream = upstreamRes.stdout.trim();
    if (upstream) candidates.push(upstream);
  }
  candidates.push("origin/main", "origin/master", "main", "master");

  const refsRes = await execGit(
    rootReal,
    ["for-each-ref", "--format=%(refname:short)", "refs/heads", "refs/remotes"],
    { signal },
  );
  if (refsRes.exitCode === 0) {
    for (const line of refsRes.stdout.split(/\r?\n/)) {
      const ref = line.trim();
      if (!ref || ref === "HEAD" || ref.endsWith("/HEAD")) continue;
      candidates.push(ref);
    }
  }

  const seen = new Set<string>();
  for (const candidate of candidates) {
    if (!candidate || seen.has(candidate)) continue;
    seen.add(candidate);
    if (candidate === compareRef) continue;
    const verify = await execGit(
      rootReal,
      ["rev-parse", "--verify", "--quiet", `${candidate}^{commit}`],
      { signal },
    );
    if (verify.exitCode === 0) {
      return candidate;
    }
  }
  return "";
}

export async function getWorkspaceGitStatus(
  rootReal: string,
  workspaceId: string,
  signal?: AbortSignal,
  options: { scope?: WorkspaceGitScope; target?: string; compare?: string; commit?: string } = {},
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

  const [res, branchRes] = await Promise.all([
    execGit(rootReal, ["status", "--porcelain=v2", "--branch", "-z", "--", "."], { signal }),
    execGit(rootReal, ["branch", "--format=%(refname:short)"], { signal }),
  ]);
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
      const scoped = stripWorkspacePrefix(entry.split(" ").slice(8).join(" "), gitCtx.relPrefix);
      if (!scoped) continue;
      if ((xy[0] ?? ".") !== ".") staged.push({ path: scoped, status: xy[0] ?? "." });
      if ((xy[1] ?? ".") !== ".") unstaged.push({ path: scoped, status: xy[1] ?? "." });
    } else if (entry.startsWith("2 ")) {
      const xy = entry.slice(2, 4);
      const scoped = stripWorkspacePrefix(entry.split(" ").slice(9).join(" "), gitCtx.relPrefix);
      const rawOrig = tokens[i + 1] ?? "";
      i += 1;
      if (!scoped) continue;
      const origPath =
        (rawOrig ? stripWorkspacePrefix(rawOrig, gitCtx.relPrefix) : null) ?? undefined;
      if ((xy[0] ?? ".") !== ".") staged.push({ path: scoped, status: xy[0] ?? ".", origPath });
      if ((xy[1] ?? ".") !== ".") unstaged.push({ path: scoped, status: xy[1] ?? ".", origPath });
    } else if (entry.startsWith("u ")) {
      const scoped = stripWorkspacePrefix(entry.split(" ").slice(10).join(" "), gitCtx.relPrefix);
      if (scoped) unstaged.push({ path: scoped, status: entry.slice(2, 4) });
    }
  }

  const branches =
    branchRes.exitCode === 0
      ? branchRes.stdout
          .split(/\r?\n/)
          .map((b) => b.trim())
          .filter(Boolean)
      : [];

  let changes: WorkspaceGitChange[] | undefined;
  let resolvedTarget: string | undefined = options.target;
  let resolvedCompare: string | undefined = options.compare;
  let resolvedBase: string | undefined;

  if (options.scope === "commit" && options.commit?.trim()) {
    const ref = validateGitRef(options.commit);
    const chRes = await execGit(
      rootReal,
      [
        "diff-tree",
        "--no-commit-id",
        "--name-status",
        "-r",
        "-M",
        "-z",
        "--relative",
        "--root",
        ref,
        "--",
        ".",
      ],
      { signal },
    );
    if (chRes.exitCode === 0) changes = parseNameStatusZ(chRes.stdout);
  } else if (options.scope === "branch") {
    const compareRef = validateGitRef(options.compare?.trim() || branch || "HEAD");
    const targetRef = options.target?.trim()
      ? validateGitRef(options.target)
      : await resolveDefaultBranchTarget(rootReal, compareRef, signal);
    resolvedCompare = compareRef;
    if (targetRef) {
      resolvedTarget = targetRef;
      resolvedBase = targetRef;
      const chRes = await execGit(
        rootReal,
        [
          "diff",
          "--name-status",
          "-M",
          "-z",
          "--relative",
          `${targetRef}...${compareRef}`,
          "--",
          ".",
        ],
        { signal },
      );
      if (chRes.exitCode === 0) changes = parseNameStatusZ(chRes.stdout);
    } else {
      resolvedTarget = undefined;
      changes = [];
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
    branches,
    ...(options.scope ? { scope: options.scope } : {}),
    ...(resolvedBase ? { base: resolvedBase } : {}),
    ...(resolvedTarget ? { target: resolvedTarget } : {}),
    ...(resolvedCompare ? { compare: resolvedCompare } : {}),
    ...(options.commit ? { commit: options.commit } : {}),
    ...(changes ? { changes } : {}),
  };
}

export async function getWorkspaceGitHistory(
  rootReal: string,
  workspaceId: string,
  options: { limit?: number; offset?: number; path?: string; query?: string },
  signal?: AbortSignal,
): Promise<WorkspaceGitHistoryResponse> {
  const relPath = normalizeWorkspaceRelPath(options.path, { allowEmpty: true });
  const limit = Math.min(Math.max(1, options.limit ?? 30), MAX_HISTORY_LIMIT);
  const offset = Math.max(0, options.offset ?? 0);

  const gitCtx = await resolveGitContext(rootReal, signal);
  if (!gitCtx.isGitRepo) {
    return { workspaceId, isGitRepo: false, commits: [], offset, hasMore: false };
  }

  const args = [
    "log",
    `--skip=${offset}`,
    "-n",
    String(limit + 1),
    "--format=%H%x1f%h%x1f%an%x1f%aI%x1f%s%x1e",
  ];
  const q = options.query?.trim();
  if (q) {
    args.push("--regexp-ignore-case", "--fixed-strings", `--grep=${q}`);
  }
  args.push("--", relPath || ".");

  const res = await execGit(rootReal, args, { signal });
  if (res.exitCode !== 0) {
    if (/does not have any commits yet/i.test(res.stderr)) {
      return { workspaceId, isGitRepo: true, commits: [], offset, hasMore: false };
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

  const hasMore = commits.length > limit;
  return {
    workspaceId,
    isGitRepo: true,
    commits: hasMore ? commits.slice(0, limit) : commits,
    offset,
    hasMore,
  };
}
