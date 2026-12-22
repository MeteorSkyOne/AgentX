import {
  type Dirent,
  lstatSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
  unlinkSync,
} from "node:fs";
import { basename, join } from "node:path";
import {
  type CreateWorkspaceEntryInput,
  MAX_WORKSPACE_UPLOAD_FILE_BYTES,
  type WorkspaceFileResponse,
  type WorkspaceLineEnding,
  type WorkspaceTreeEntry,
  type WorkspaceTreeResponse,
} from "../schema.ts";
import {
  isErrnoCode,
  isInsideRealRoot,
  normalizeWorkspaceRelPath,
  resolveEntryForDelete,
  resolveExistingWorkspacePath,
  resolveWritableTarget,
  WorkspaceFilesError,
} from "./fs-guard.ts";
import {
  decodeWorkspaceFileBytes,
  detectLineEnding,
  encodeWorkspaceFileBytes,
  inferContentType,
  MAX_FILE_WRITE_BYTES,
  readRegularFileSafely,
  writeRegularFileBytesSafely,
  writeRegularFileSafely,
} from "./fs-io.ts";

export { type SearchWorkspaceOptions, searchWorkspace } from "./search.ts";

const MAX_TREE_ENTRIES = 1_000;

function hasVisibleChildren(dirPath: string, includeHidden: boolean): boolean {
  try {
    const items = readdirSync(dirPath, { withFileTypes: true });
    for (const item of items) {
      if (!includeHidden && item.name.startsWith(".")) continue;
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

export function listWorkspaceTree(
  rootReal: string,
  workspaceId: string,
  rawRelPath: string | undefined,
  includeHidden: boolean,
): WorkspaceTreeResponse {
  const target = resolveExistingWorkspacePath(rootReal, rawRelPath, { allowRoot: true });
  let dirStat: ReturnType<typeof statSync>;
  try {
    dirStat = statSync(target.realPath);
  } catch {
    throw new WorkspaceFilesError(404, "not_found", "Directory not found");
  }
  if (!dirStat.isDirectory()) {
    throw new WorkspaceFilesError(400, "not_directory", "Path is not a directory");
  }

  let rawEntries: Dirent[];
  try {
    rawEntries = readdirSync(target.realPath, { withFileTypes: true });
  } catch {
    throw new WorkspaceFilesError(403, "read_failed", "Cannot list directory");
  }

  const entries: WorkspaceTreeEntry[] = [];
  for (const dirent of rawEntries) {
    const name = String(dirent.name);
    if (!includeHidden && name.startsWith(".")) continue;
    const childRel = target.relPath ? `${target.relPath}/${name}` : name;
    const childFull = join(target.realPath, name);
    try {
      const lst = lstatSync(childFull);
      if (lst.isSymbolicLink()) {
        let targetType: "file" | "directory" | undefined;
        let size = lst.size;
        let hasChildren: boolean | undefined;
        try {
          const realTarget = realpathSync(childFull);
          if (isInsideRealRoot(rootReal, realTarget)) {
            const targetStat = statSync(realTarget);
            if (targetStat.isDirectory()) {
              targetType = "directory";
              size = 0;
              hasChildren = hasVisibleChildren(realTarget, includeHidden);
            } else if (targetStat.isFile()) {
              targetType = "file";
              size = targetStat.size;
            }
          }
        } catch {
          // Broken or inaccessible symlink: keep targetType undefined without leaking details.
        }
        entries.push({
          name,
          path: childRel,
          type: "symlink",
          ...(targetType ? { targetType } : {}),
          size,
          modifiedAt: Math.round(lst.mtimeMs),
          ...(hasChildren !== undefined ? { hasChildren } : {}),
        });
      } else if (lst.isDirectory()) {
        entries.push({
          name,
          path: childRel,
          type: "directory",
          size: 0,
          modifiedAt: Math.round(lst.mtimeMs),
          hasChildren: hasVisibleChildren(childFull, includeHidden),
        });
      } else if (lst.isFile()) {
        entries.push({
          name,
          path: childRel,
          type: "file",
          size: lst.size,
          modifiedAt: Math.round(lst.mtimeMs),
        });
      }
    } catch {
      // Skip entries that vanished or cannot be inspected concurrently.
    }
  }

  entries.sort((a, b) => {
    const aIsDir = a.type === "directory" || a.targetType === "directory" ? 0 : 1;
    const bIsDir = b.type === "directory" || b.targetType === "directory" ? 0 : 1;
    if (aIsDir !== bIsDir) return aIsDir - bIsDir;
    return a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
  });

  const truncated = entries.length > MAX_TREE_ENTRIES;
  return {
    workspaceId,
    path: target.relPath,
    entries: truncated ? entries.slice(0, MAX_TREE_ENTRIES) : entries,
    truncated,
  };
}

export function readWorkspaceFileContent(
  rootReal: string,
  rawRelPath: string,
): { bytes: Uint8Array; contentType: string; size: number; name: string; isBinary: boolean } {
  const target = resolveExistingWorkspacePath(rootReal, rawRelPath, { allowRoot: false });
  const file = readRegularFileSafely(target.realPath, MAX_WORKSPACE_UPLOAD_FILE_BYTES);
  const contentType = inferContentType(target.relPath, file.isBinary);
  return {
    bytes: file.bytes,
    contentType,
    size: file.size,
    name: basename(target.relPath),
    isBinary: file.isBinary,
  };
}

export function readWorkspaceFile(
  rootReal: string,
  workspaceId: string,
  rawRelPath: string,
): WorkspaceFileResponse {
  const target = resolveExistingWorkspacePath(rootReal, rawRelPath, { allowRoot: false });
  const file = readRegularFileSafely(target.realPath);
  const contentType = inferContentType(target.relPath, file.isBinary);
  const decoded = decodeWorkspaceFileBytes(file.bytes, file.isBinary);

  return {
    workspaceId,
    path: target.relPath,
    name: basename(target.relPath),
    size: file.size,
    modifiedAt: file.modifiedAt,
    contentType,
    isBinary: file.isBinary,
    editable: decoded.editable,
    encoding: decoded.encoding,
    hasBom: decoded.hasBom,
    lineEnding: decoded.lineEnding,
    content: decoded.content,
  };
}

export function writeWorkspaceFile(
  rootReal: string,
  workspaceId: string,
  rawRelPath: string,
  content: string,
  options: { hasBom?: boolean; lineEnding?: WorkspaceLineEnding } = {},
): WorkspaceFileResponse {
  const bytes = encodeWorkspaceFileBytes(content, options);
  if (bytes.length > MAX_FILE_WRITE_BYTES) {
    throw new WorkspaceFilesError(
      413,
      "file_too_large",
      `Content exceeds ${MAX_FILE_WRITE_BYTES} byte write limit`,
    );
  }
  const target = resolveWritableTarget(rootReal, rawRelPath, { createParents: true });
  const written = writeRegularFileBytesSafely(target.fullPath, bytes);
  const effectiveHasBom = Boolean(options.hasBom);
  const effectiveLineEnding = options.lineEnding ?? detectLineEnding(content);
  return {
    workspaceId,
    path: target.relPath,
    name: basename(target.relPath),
    size: written.size,
    modifiedAt: written.modifiedAt,
    contentType: inferContentType(target.relPath, false),
    isBinary: false,
    editable: effectiveLineEnding !== "mixed",
    encoding: "utf-8",
    hasBom: effectiveHasBom,
    lineEnding: effectiveLineEnding,
    content,
  };
}

export function createWorkspaceEntry(
  rootReal: string,
  input: CreateWorkspaceEntryInput,
): WorkspaceTreeEntry {
  const content = input.content ?? "";
  if (input.type === "file" && Buffer.byteLength(content, "utf8") > MAX_FILE_WRITE_BYTES) {
    throw new WorkspaceFilesError(
      413,
      "file_too_large",
      `Content exceeds ${MAX_FILE_WRITE_BYTES} byte write limit`,
    );
  }
  const target = resolveWritableTarget(rootReal, input.path, {
    createParents: true,
    forbidExisting: true,
  });

  if (input.type === "directory") {
    try {
      mkdirSync(target.fullPath);
    } catch (err) {
      if (isErrnoCode(err, "EEXIST")) {
        throw new WorkspaceFilesError(409, "already_exists", "Directory already exists");
      }
      throw new WorkspaceFilesError(500, "create_failed", "Failed to create directory");
    }
    const st = statSync(target.fullPath);
    return {
      name: basename(target.relPath),
      path: target.relPath,
      type: "directory",
      size: 0,
      modifiedAt: Math.round(st.mtimeMs),
      hasChildren: false,
    };
  }

  const written = writeRegularFileSafely(target.fullPath, content, { exclusive: true });
  return {
    name: basename(target.relPath),
    path: target.relPath,
    type: "file",
    size: written.size,
    modifiedAt: written.modifiedAt,
  };
}

export function moveWorkspaceEntry(
  rootReal: string,
  rawFromPath: string,
  rawToPath: string,
): { fromPath: string; toPath: string } {
  const from = resolveEntryForDelete(rootReal, rawFromPath);
  const toRelNorm = normalizeWorkspaceRelPath(rawToPath, { allowEmpty: false });
  if (from.relPath === toRelNorm) {
    return { fromPath: from.relPath, toPath: toRelNorm };
  }
  if (from.isDirectory && toRelNorm.startsWith(`${from.relPath}/`)) {
    throw new WorkspaceFilesError(400, "invalid_move", "Cannot move a directory into itself");
  }

  const to = resolveWritableTarget(rootReal, toRelNorm, {
    createParents: true,
    forbidExisting: true,
  });
  if (!isInsideRealRoot(rootReal, to.fullPath)) {
    throw new WorkspaceFilesError(403, "path_outside_workspace", "Target escapes workspace root");
  }

  try {
    renameSync(from.fullPath, to.fullPath);
  } catch (err) {
    if (isErrnoCode(err, "ENOENT")) {
      throw new WorkspaceFilesError(404, "not_found", "Source entry not found");
    }
    throw new WorkspaceFilesError(500, "move_failed", "Failed to move entry");
  }
  return { fromPath: from.relPath, toPath: to.relPath };
}

export function deleteWorkspaceEntry(
  rootReal: string,
  rawRelPath: string,
  recursive: boolean,
): { path: string; deleted: true } {
  const target = resolveEntryForDelete(rootReal, rawRelPath);
  try {
    if (target.isSymlink || !target.isDirectory) {
      unlinkSync(target.fullPath);
    } else if (!recursive) {
      const children = readdirSync(target.fullPath);
      if (children.length > 0) {
        throw new WorkspaceFilesError(
          409,
          "directory_not_empty",
          "Directory is not empty; pass recursive=true to delete it",
        );
      }
      rmdirSync(target.fullPath);
    } else {
      rmSync(target.fullPath, { recursive: true });
    }
  } catch (err) {
    if (err instanceof WorkspaceFilesError) throw err;
    if (isErrnoCode(err, "ENOENT")) {
      throw new WorkspaceFilesError(404, "not_found", "Entry not found");
    }
    if (isErrnoCode(err, "ENOTEMPTY")) {
      throw new WorkspaceFilesError(409, "directory_not_empty", "Directory is not empty");
    }
    throw new WorkspaceFilesError(500, "delete_failed", "Failed to delete entry");
  }
  return { path: target.relPath, deleted: true };
}
