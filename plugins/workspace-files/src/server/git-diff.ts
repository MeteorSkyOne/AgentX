import type { WorkspaceGitDiffResponse, WorkspaceGitScope } from "../schema.ts";
import {
  normalizeWorkspaceRelPath,
  resolveExistingWorkspacePath,
  WorkspaceFilesError,
} from "./fs-guard.ts";
import { readRegularFileSafely } from "./fs-io.ts";
import {
  execGit,
  execGitBytes,
  resolveDefaultBranchTarget,
  resolveGitContext,
  validateGitRef,
} from "./git.ts";

const EMPTY_TREE_SHA = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

function isBinaryBuffer(buf: Buffer): boolean {
  const len = Math.min(buf.length, 8192);
  for (let i = 0; i < len; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

async function readGitObjectBytes(
  cwd: string,
  objectSpec: string,
  signal?: AbortSignal,
): Promise<{ exists: boolean; bytes: Buffer; isBinary: boolean }> {
  const res = await execGitBytes(cwd, ["show", objectSpec], { signal });
  if (res.exitCode !== 0) {
    return { exists: false, bytes: Buffer.alloc(0), isBinary: false };
  }
  return {
    exists: true,
    bytes: res.stdout,
    isBinary: isBinaryBuffer(res.stdout),
  };
}

function readWorkingTreeBytes(
  rootReal: string,
  relPath: string,
): { exists: boolean; bytes: Buffer; isBinary: boolean } {
  try {
    const resolved = resolveExistingWorkspacePath(rootReal, relPath, { allowRoot: false });
    const file = readRegularFileSafely(resolved.realPath);
    return {
      exists: true,
      bytes: Buffer.from(file.bytes),
      isBinary: file.isBinary,
    };
  } catch {
    return { exists: false, bytes: Buffer.alloc(0), isBinary: false };
  }
}

async function detectRenameInDiff(
  rootReal: string,
  args: string[],
  relPath: string,
  signal?: AbortSignal,
): Promise<{ status: string; oldPath?: string }> {
  const res = await execGit(rootReal, args, { signal });
  if (res.exitCode !== 0) return { status: "modified" };
  const tokens = res.stdout.split("\0");
  for (let i = 0; i < tokens.length; i++) {
    const code = tokens[i];
    if (!code) continue;
    if (code.startsWith("R") || code.startsWith("C")) {
      const oldP = tokens[i + 1] ?? "";
      const newP = tokens[i + 2] ?? "";
      i += 2;
      if (newP === relPath) return { status: "renamed", oldPath: oldP || undefined };
    } else {
      const p = tokens[i + 1] ?? "";
      i += 1;
      if (p === relPath) {
        const ch = code[0] ?? "M";
        return {
          status: ch === "A" ? "added" : ch === "D" ? "deleted" : "modified",
        };
      }
    }
  }
  return { status: "modified" };
}

export interface GetWorkspaceGitDiffOptions {
  path?: string;
  staged?: boolean;
  commit?: string;
  scope?: WorkspaceGitScope;
  base?: string;
  target?: string;
  compare?: string;
}

export async function getWorkspaceGitDiff(
  rootReal: string,
  workspaceId: string,
  options: GetWorkspaceGitDiffOptions,
  signal?: AbortSignal,
): Promise<WorkspaceGitDiffResponse> {
  const relPath = normalizeWorkspaceRelPath(options.path, { allowEmpty: true });
  const commit = options.commit?.trim() ? validateGitRef(options.commit) : "";
  const staged = Boolean(options.staged);
  const scope: WorkspaceGitScope =
    options.scope ??
    (commit ? "commit" : options.target || options.compare ? "branch" : "working_tree");
  const targetRef = options.target?.trim()
    ? validateGitRef(options.target)
    : options.base?.trim()
      ? validateGitRef(options.base)
      : "";
  const compareRef = options.compare?.trim() ? validateGitRef(options.compare) : "";

  const gitCtx = await resolveGitContext(rootReal, signal);
  if (!gitCtx.isGitRepo) {
    return {
      workspaceId,
      isGitRepo: false,
      path: relPath,
      status: "unchanged",
      scope,
      staged,
      commit,
      original: "",
      modified: "",
      diff: "",
      isBinary: false,
      truncated: false,
    };
  }

  const repoPath = relPath ? (gitCtx.relPrefix ? `${gitCtx.relPrefix}/${relPath}` : relPath) : "";
  let diffArgs: string[];
  let oldPath: string | undefined;
  let status = "modified";
  let baseRef = options.base?.trim() ? validateGitRef(options.base) : "";
  let originalObj: { exists: boolean; bytes: Buffer; isBinary: boolean } = {
    exists: false,
    bytes: Buffer.alloc(0),
    isBinary: false,
  };
  let modifiedObj: { exists: boolean; bytes: Buffer; isBinary: boolean } = {
    exists: false,
    bytes: Buffer.alloc(0),
    isBinary: false,
  };

  if (scope === "commit") {
    if (!commit) {
      throw new WorkspaceFilesError(
        400,
        "invalid_git_ref",
        "Commit ref is required for commit diff",
      );
    }
    diffArgs = [
      "show",
      "--format=",
      "--patch",
      "--relative",
      "--no-color",
      commit,
      "--",
      relPath || ".",
    ];
    const parentProbe = await execGit(rootReal, ["rev-parse", "--verify", `${commit}^`], {
      signal,
    });
    baseRef = parentProbe.exitCode === 0 ? `${commit}^` : EMPTY_TREE_SHA;
    if (relPath) {
      const meta = await detectRenameInDiff(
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
          commit,
          "--",
          ".",
        ],
        relPath,
        signal,
      );
      status = meta.status;
      oldPath = meta.oldPath;
      const origRepoPath = oldPath
        ? gitCtx.relPrefix
          ? `${gitCtx.relPrefix}/${oldPath}`
          : oldPath
        : repoPath;
      originalObj =
        baseRef === EMPTY_TREE_SHA
          ? { exists: false, bytes: Buffer.alloc(0), isBinary: false }
          : await readGitObjectBytes(rootReal, `${baseRef}:${origRepoPath}`, signal);
      modifiedObj = await readGitObjectBytes(rootReal, `${commit}:${repoPath}`, signal);
    }
  } else if (scope === "branch") {
    const cRef = compareRef || "HEAD";
    const tRef = targetRef || (await resolveDefaultBranchTarget(rootReal, cRef, signal));
    if (!tRef) {
      throw new WorkspaceFilesError(
        400,
        "git_diff_failed",
        "branch diff is unavailable because no base branch was found",
      );
    }
    diffArgs = ["diff", "--relative", "--no-color", `${tRef}...${cRef}`, "--", relPath || "."];
    const mergeBaseRes = await execGit(rootReal, ["merge-base", tRef, cRef], { signal });
    baseRef =
      mergeBaseRes.exitCode === 0 && mergeBaseRes.stdout.trim() ? mergeBaseRes.stdout.trim() : tRef;
    if (relPath) {
      const meta = await detectRenameInDiff(
        rootReal,
        ["diff", "--name-status", "-M", "-z", "--relative", `${tRef}...${cRef}`, "--", "."],
        relPath,
        signal,
      );
      status = meta.status;
      oldPath = meta.oldPath;
      const origRepoPath = oldPath
        ? gitCtx.relPrefix
          ? `${gitCtx.relPrefix}/${oldPath}`
          : oldPath
        : repoPath;
      originalObj = await readGitObjectBytes(rootReal, `${baseRef}:${origRepoPath}`, signal);
      modifiedObj = await readGitObjectBytes(rootReal, `${cRef}:${repoPath}`, signal);
    }
  } else {
    diffArgs = [
      "diff",
      "--relative",
      "--no-color",
      ...(staged ? ["--cached"] : []),
      "--",
      relPath || ".",
    ];
    if (relPath) {
      if (staged) {
        originalObj = await readGitObjectBytes(rootReal, `HEAD:${repoPath}`, signal);
        modifiedObj = await readGitObjectBytes(rootReal, `:0:${repoPath}`, signal);
        if (!originalObj.exists && modifiedObj.exists) status = "added";
        else if (originalObj.exists && !modifiedObj.exists) status = "deleted";
      } else {
        const idxObj = await readGitObjectBytes(rootReal, `:0:${repoPath}`, signal);
        const wtObj = readWorkingTreeBytes(rootReal, relPath);
        if (!idxObj.exists && wtObj.exists) {
          status = "untracked";
          originalObj = { exists: false, bytes: Buffer.alloc(0), isBinary: false };
          modifiedObj = wtObj;
        } else {
          originalObj = idxObj.exists
            ? idxObj
            : await readGitObjectBytes(rootReal, `HEAD:${repoPath}`, signal);
          modifiedObj = wtObj;
          if (!wtObj.exists && originalObj.exists) status = "deleted";
        }
      }
    }
  }

  const res = await execGit(rootReal, diffArgs, { signal });
  if (res.exitCode !== 0 && !res.truncated) {
    throw new WorkspaceFilesError(
      commit ? 404 : 500,
      "git_diff_failed",
      res.stderr.trim() || "git diff failed",
    );
  }

  const isBinary =
    originalObj.isBinary || modifiedObj.isBinary || /^Binary files .+ differ$/m.test(res.stdout);

  return {
    workspaceId,
    isGitRepo: true,
    path: relPath,
    ...(oldPath ? { oldPath } : {}),
    status,
    scope,
    staged,
    commit,
    ...(baseRef ? { base: baseRef } : {}),
    ...(targetRef ? { target: targetRef } : {}),
    ...(compareRef ? { compare: compareRef } : {}),
    original: isBinary ? "" : originalObj.bytes.toString("utf8"),
    modified: isBinary ? "" : modifiedObj.bytes.toString("utf8"),
    diff: res.stdout,
    isBinary,
    truncated: res.truncated,
  };
}
