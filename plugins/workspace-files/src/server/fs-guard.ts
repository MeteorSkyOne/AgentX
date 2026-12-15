import { lstatSync, mkdirSync, realpathSync, statSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";

const WINDOWS_DRIVE_RE = /^[a-zA-Z]:/;

export class WorkspaceFilesError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "WorkspaceFilesError";
    this.status = status;
    this.code = code;
  }
}

export function isErrnoCode(err: unknown, code: string): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    "code" in err &&
    (err as { code?: unknown }).code === code
  );
}

export function isInsideRealRoot(rootReal: string, targetReal: string): boolean {
  const prefix = rootReal.endsWith(sep) ? rootReal : `${rootReal}${sep}`;
  return targetReal === rootReal || targetReal.startsWith(prefix);
}

export function resolveWorkspaceRoot(rawRoot: string): string {
  const trimmed = rawRoot.trim();
  if (!trimmed) {
    throw new WorkspaceFilesError(404, "workspace_root_missing", "Workspace path is empty");
  }
  let rootReal: string;
  try {
    rootReal = realpathSync(trimmed);
  } catch (err) {
    if (isErrnoCode(err, "ENOENT")) {
      throw new WorkspaceFilesError(404, "workspace_root_missing", "Workspace directory not found");
    }
    throw new WorkspaceFilesError(403, "workspace_root_denied", "Cannot access workspace root");
  }
  try {
    if (!statSync(rootReal).isDirectory()) {
      throw new WorkspaceFilesError(
        400,
        "workspace_root_not_directory",
        "Workspace path is not a directory",
      );
    }
  } catch (err) {
    if (err instanceof WorkspaceFilesError) throw err;
    throw new WorkspaceFilesError(403, "workspace_root_denied", "Cannot inspect workspace root");
  }
  return rootReal;
}

/**
 * Normalizes a workspace-relative POSIX path and rejects NUL bytes, absolute paths, backslashes,
 * Windows drive prefixes, and any `..` traversal segment.
 */
export function normalizeWorkspaceRelPath(
  rawPath: string | undefined,
  options: { allowEmpty?: boolean } = {},
): string {
  const raw = rawPath ?? "";
  if (raw.includes("\0")) {
    throw new WorkspaceFilesError(400, "invalid_path", "Path must not contain NUL bytes");
  }
  if (raw.includes("\\") || raw.startsWith("/") || WINDOWS_DRIVE_RE.test(raw)) {
    throw new WorkspaceFilesError(403, "path_outside_workspace", "Absolute or invalid path");
  }

  // Preserve leading/trailing whitespace in POSIX filenames; never silently `.trim()` to a sibling!
  if (raw === "" || raw === ".") {
    if (options.allowEmpty) return "";
    throw new WorkspaceFilesError(400, "invalid_path", "Path is required");
  }

  const parts: string[] = [];
  for (const seg of raw.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      throw new WorkspaceFilesError(403, "path_outside_workspace", "Path traversal is forbidden");
    }
    parts.push(seg);
  }

  if (parts.length === 0) {
    if (options.allowEmpty) return "";
    throw new WorkspaceFilesError(400, "invalid_path", "Path is required");
  }
  return parts.join("/");
}

export interface ResolvedWorkspacePath {
  relPath: string;
  fullPath: string;
  realPath: string;
}

/**
 * Resolves an existing path strictly inside `rootReal`, blocking symlink escapes and broken symlinks.
 */
export function resolveExistingWorkspacePath(
  rootReal: string,
  rawRelPath: string | undefined,
  options: { allowRoot?: boolean } = {},
): ResolvedWorkspacePath {
  const relPath = normalizeWorkspaceRelPath(rawRelPath, { allowEmpty: options.allowRoot });
  const fullPath = relPath ? join(rootReal, relPath) : rootReal;
  if (!isInsideRealRoot(rootReal, resolve(fullPath))) {
    throw new WorkspaceFilesError(403, "path_outside_workspace", "Path escapes workspace root");
  }

  let lstat: ReturnType<typeof lstatSync>;
  try {
    lstat = lstatSync(fullPath);
  } catch (err) {
    if (isErrnoCode(err, "ENOENT")) {
      throw new WorkspaceFilesError(404, "not_found", "Entry not found");
    }
    throw new WorkspaceFilesError(403, "access_denied", "Cannot inspect workspace entry");
  }

  let realPath: string;
  try {
    realPath = realpathSync(fullPath);
  } catch (err) {
    if (lstat.isSymbolicLink()) {
      throw new WorkspaceFilesError(403, "symlink_escape", "Symlink target is inaccessible");
    }
    if (isErrnoCode(err, "ENOENT")) {
      throw new WorkspaceFilesError(404, "not_found", "Entry not found");
    }
    throw new WorkspaceFilesError(403, "access_denied", "Cannot resolve workspace entry");
  }

  if (!isInsideRealRoot(rootReal, realPath)) {
    throw new WorkspaceFilesError(403, "symlink_escape", "Path resolves outside workspace root");
  }

  return { relPath, fullPath, realPath };
}

/**
 * Resolves an existing entry for deletion without following a leaf symlink outside the workspace.
 * Ancestor directories MUST resolve strictly inside `rootReal`.
 */
export function resolveEntryForDelete(
  rootReal: string,
  rawRelPath: string,
): { relPath: string; fullPath: string; isSymlink: boolean; isDirectory: boolean } {
  const relPath = normalizeWorkspaceRelPath(rawRelPath, { allowEmpty: false });
  const fullPath = join(rootReal, relPath);
  const parentDir = dirname(fullPath);

  let parentReal: string;
  try {
    parentReal = realpathSync(parentDir);
  } catch (err) {
    if (isErrnoCode(err, "ENOENT")) {
      throw new WorkspaceFilesError(404, "not_found", "Entry not found");
    }
    throw new WorkspaceFilesError(403, "access_denied", "Cannot access parent directory");
  }
  if (!isInsideRealRoot(rootReal, parentReal)) {
    throw new WorkspaceFilesError(403, "symlink_escape", "Parent resolves outside workspace root");
  }

  let lst: ReturnType<typeof lstatSync>;
  try {
    lst = lstatSync(fullPath);
  } catch (err) {
    if (isErrnoCode(err, "ENOENT")) {
      throw new WorkspaceFilesError(404, "not_found", "Entry not found");
    }
    throw new WorkspaceFilesError(403, "access_denied", "Cannot inspect entry");
  }

  return {
    relPath,
    fullPath: join(parentReal, relPath.slice(relPath.lastIndexOf("/") + 1)),
    isSymlink: lst.isSymbolicLink(),
    isDirectory: lst.isDirectory(),
  };
}

/**
 * Resolves a target path for write/create/move, verifying every existing ancestor resolves inside
 * `rootReal` and forbidding writing through a leaf symlink.
 */
export function resolveWritableTarget(
  rootReal: string,
  rawRelPath: string,
  options: { createParents?: boolean; forbidExisting?: boolean } = {},
): { relPath: string; fullPath: string } {
  const relPath = normalizeWorkspaceRelPath(rawRelPath, { allowEmpty: false });
  const segments = relPath.split("/");
  let current = rootReal;

  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (!seg) continue;
    const isLeaf = i === segments.length - 1;
    const next = join(current, seg);

    let lst: ReturnType<typeof lstatSync> | null = null;
    try {
      lst = lstatSync(next);
    } catch (err) {
      if (!isErrnoCode(err, "ENOENT")) {
        throw new WorkspaceFilesError(403, "access_denied", "Cannot inspect target path");
      }
    }

    if (lst) {
      if (isLeaf) {
        if (options.forbidExisting) {
          throw new WorkspaceFilesError(409, "already_exists", "Target entry already exists");
        }
        if (lst.isSymbolicLink()) {
          let targetReal: string;
          try {
            targetReal = realpathSync(next);
          } catch {
            throw new WorkspaceFilesError(403, "symlink_escape", "Symlink target is inaccessible");
          }
          if (!isInsideRealRoot(rootReal, targetReal)) {
            throw new WorkspaceFilesError(
              403,
              "symlink_escape",
              "Cannot write through symlink outside workspace root",
            );
          }
          let targetStat: ReturnType<typeof lstatSync>;
          try {
            targetStat = lstatSync(targetReal);
          } catch {
            throw new WorkspaceFilesError(403, "access_denied", "Cannot inspect symlink target");
          }
          if (targetStat.isDirectory()) {
            throw new WorkspaceFilesError(400, "is_directory", "Target path is a directory");
          }
          if (!targetStat.isFile()) {
            throw new WorkspaceFilesError(403, "not_regular_file", "Target is not a regular file");
          }
          return { relPath, fullPath: targetReal };
        }
        if (lst.isDirectory()) {
          throw new WorkspaceFilesError(400, "is_directory", "Target path is a directory");
        }
        if (!lst.isFile()) {
          throw new WorkspaceFilesError(403, "not_regular_file", "Target is not a regular file");
        }
        return { relPath, fullPath: next };
      }

      let nextReal: string;
      try {
        nextReal = realpathSync(next);
      } catch {
        throw new WorkspaceFilesError(403, "symlink_escape", "Parent symlink is inaccessible");
      }
      if (!isInsideRealRoot(rootReal, nextReal)) {
        throw new WorkspaceFilesError(
          403,
          "symlink_escape",
          "Parent directory resolves outside workspace root",
        );
      }
      if (!statSync(nextReal).isDirectory()) {
        throw new WorkspaceFilesError(
          400,
          "parent_not_directory",
          "Parent path is not a directory",
        );
      }
      current = nextReal;
      continue;
    }

    if (isLeaf) {
      return { relPath, fullPath: next };
    }
    if (!options.createParents) {
      throw new WorkspaceFilesError(404, "parent_not_found", "Parent directory does not exist");
    }
    mkdirSync(next);
    current = next;
  }

  return { relPath, fullPath: current };
}
