import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  realpathSync,
  statSync,
  writeSync,
} from "node:fs";
import { basename, join } from "node:path";
import {
  MAX_WORKSPACE_UPLOAD_BATCH_BYTES,
  MAX_WORKSPACE_UPLOAD_FILE_BYTES,
  MAX_WORKSPACE_UPLOAD_FILES,
  type WorkspaceTreeEntry,
  type WorkspaceUploadResponse,
} from "../schema.ts";
import {
  isErrnoCode,
  isInsideRealRoot,
  normalizeWorkspaceRelPath,
  resolveWritableTarget,
  WorkspaceFilesError,
} from "./fs-guard.ts";

export class WorkspaceUploadConflictError extends WorkspaceFilesError {
  readonly conflicts: string[];

  constructor(conflicts: string[]) {
    const label =
      conflicts.length === 1
        ? `File already exists: ${conflicts[0]}`
        : `${conflicts.length} files already exist`;
    super(409, "already_exists", label);
    this.name = "WorkspaceUploadConflictError";
    this.conflicts = conflicts;
  }
}

export interface UploadedFileInput {
  relativePath: string;
  bytes: Uint8Array;
}

export interface UploadWorkspaceFilesOptions {
  targetDir?: string;
  overwrite?: boolean;
  maxFileBytes?: number;
  maxBatchBytes?: number;
  maxFiles?: number;
}

function inspectUploadTarget(rootReal: string, relPath: string): { exists: boolean } {
  const segments = relPath.split("/");
  let current = rootReal;

  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (!seg) continue;
    const isLeaf = i === segments.length - 1;
    const next = join(current, seg);

    let lst: ReturnType<typeof lstatSync>;
    try {
      lst = lstatSync(next);
    } catch (err) {
      if (isErrnoCode(err, "ENOENT")) return { exists: false };
      throw new WorkspaceFilesError(403, "access_denied", "Cannot inspect target path");
    }

    if (isLeaf) {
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
        const targetStat = statSync(targetReal);
        if (targetStat.isDirectory()) {
          throw new WorkspaceFilesError(400, "is_directory", "Target path is a directory");
        }
        if (!targetStat.isFile()) {
          throw new WorkspaceFilesError(403, "not_regular_file", "Target is not a regular file");
        }
        return { exists: true };
      }
      if (lst.isDirectory()) {
        throw new WorkspaceFilesError(400, "is_directory", "Target path is a directory");
      }
      if (!lst.isFile()) {
        throw new WorkspaceFilesError(403, "not_regular_file", "Target is not a regular file");
      }
      return { exists: true };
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
      throw new WorkspaceFilesError(400, "parent_not_directory", "Parent path is not a directory");
    }
    current = nextReal;
  }

  return { exists: false };
}

function writeUploadedBytesSafely(
  targetPath: string,
  bytes: Uint8Array,
  exclusive: boolean,
): { size: number; modifiedAt: number } {
  const flags =
    constants.O_WRONLY |
    constants.O_CREAT |
    (exclusive ? constants.O_EXCL : constants.O_TRUNC) |
    (constants.O_NOFOLLOW ?? 0) |
    (constants.O_NONBLOCK ?? 0);

  let fd: number | undefined;
  try {
    fd = openSync(targetPath, flags, 0o644);
    const stBefore = fstatSync(fd);
    if (!stBefore.isFile()) {
      throw new WorkspaceFilesError(403, "not_regular_file", "Target is not a regular file");
    }
    let written = 0;
    while (written < bytes.byteLength) {
      const n = writeSync(fd, bytes, written, bytes.byteLength - written);
      if (n <= 0) break;
      written += n;
    }
    const stAfter = fstatSync(fd);
    return { size: stAfter.size, modifiedAt: Math.round(stAfter.mtimeMs) };
  } catch (err) {
    if (err instanceof WorkspaceFilesError) throw err;
    if (isErrnoCode(err, "EEXIST")) {
      throw new WorkspaceFilesError(409, "already_exists", "File already exists");
    }
    if (isErrnoCode(err, "ELOOP")) {
      throw new WorkspaceFilesError(403, "symlink_write_denied", "Cannot write through symlink");
    }
    throw new WorkspaceFilesError(500, "write_failed", "Failed to write uploaded file");
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}

export function uploadWorkspaceFiles(
  rootReal: string,
  workspaceId: string,
  files: ReadonlyArray<UploadedFileInput>,
  options: UploadWorkspaceFilesOptions = {},
): WorkspaceUploadResponse {
  const maxFileBytes = options.maxFileBytes ?? MAX_WORKSPACE_UPLOAD_FILE_BYTES;
  const maxBatchBytes = options.maxBatchBytes ?? MAX_WORKSPACE_UPLOAD_BATCH_BYTES;
  const maxFiles = options.maxFiles ?? MAX_WORKSPACE_UPLOAD_FILES;
  const overwrite = Boolean(options.overwrite);
  const targetDir = normalizeWorkspaceRelPath(options.targetDir, { allowEmpty: true });

  if (files.length === 0) {
    throw new WorkspaceFilesError(400, "no_files", "At least one file is required");
  }
  if (files.length > maxFiles) {
    throw new WorkspaceFilesError(
      400,
      "too_many_files",
      `Cannot upload more than ${maxFiles} files at once`,
    );
  }

  const seenPaths = new Set<string>();
  const conflicts: string[] = [];
  const prepared: Array<{ relPath: string; bytes: Uint8Array }> = [];
  let totalBytes = 0;

  for (const item of files) {
    const itemRel = normalizeWorkspaceRelPath(item.relativePath, { allowEmpty: false });
    if (item.bytes.byteLength > maxFileBytes) {
      throw new WorkspaceFilesError(
        413,
        "file_too_large",
        `File "${itemRel}" exceeds ${maxFileBytes} byte upload limit`,
      );
    }
    totalBytes += item.bytes.byteLength;
    if (totalBytes > maxBatchBytes) {
      throw new WorkspaceFilesError(
        413,
        "file_too_large",
        `Upload batch exceeds ${maxBatchBytes} byte limit`,
      );
    }
    const relPath = targetDir ? `${targetDir}/${itemRel}` : itemRel;
    if (seenPaths.has(relPath)) {
      throw new WorkspaceFilesError(
        400,
        "duplicate_path",
        `Duplicate upload target path: ${relPath}`,
      );
    }
    seenPaths.add(relPath);

    const inspected = inspectUploadTarget(rootReal, relPath);
    if (inspected.exists && !overwrite) {
      conflicts.push(relPath);
    }
    prepared.push({ relPath, bytes: item.bytes });
  }

  if (conflicts.length > 0) {
    throw new WorkspaceUploadConflictError(conflicts);
  }

  const entries: WorkspaceTreeEntry[] = [];
  for (const item of prepared) {
    const resolved = resolveWritableTarget(rootReal, item.relPath, {
      createParents: true,
      forbidExisting: !overwrite,
    });
    const exclusive = !overwrite;
    const written = writeUploadedBytesSafely(resolved.fullPath, item.bytes, exclusive);
    entries.push({
      name: basename(resolved.relPath),
      path: resolved.relPath,
      type: "file",
      size: written.size,
      modifiedAt: written.modifiedAt,
    });
  }

  return {
    workspaceId,
    targetDir,
    entries,
  };
}

export async function parseMultipartUploadRequest(
  req: Request,
  limits: { maxFileBytes?: number; maxBatchBytes?: number; maxFiles?: number } = {},
): Promise<{ targetDir: string; overwrite: boolean; files: UploadedFileInput[] }> {
  const ct = req.headers.get("content-type")?.toLowerCase() ?? "";
  if (!ct.includes("multipart/form-data")) {
    throw new WorkspaceFilesError(400, "invalid_multipart", "Expected multipart/form-data upload");
  }

  const maxFileBytes = limits.maxFileBytes ?? MAX_WORKSPACE_UPLOAD_FILE_BYTES;
  const maxBatchBytes = limits.maxBatchBytes ?? MAX_WORKSPACE_UPLOAD_BATCH_BYTES;
  const maxFiles = limits.maxFiles ?? MAX_WORKSPACE_UPLOAD_FILES;

  const contentLength = Number.parseInt(req.headers.get("content-length") ?? "", 10);
  if (Number.isFinite(contentLength) && contentLength > maxBatchBytes + 1024 * 1024) {
    throw new WorkspaceFilesError(
      413,
      "file_too_large",
      `Upload batch exceeds ${maxBatchBytes} byte limit`,
    );
  }

  let form: FormData;
  try {
    form = await req.formData();
  } catch {
    throw new WorkspaceFilesError(400, "invalid_multipart", "Malformed multipart/form-data body");
  }

  const rawDir = form.get("targetDir");
  const targetDir = typeof rawDir === "string" ? rawDir : "";
  const rawOverwrite = form.get("overwrite");
  const overwrite = rawOverwrite === "true" || rawOverwrite === "1";

  const rawFiles = form.getAll("files");
  const rawPaths = form.getAll("paths");

  if (rawFiles.length === 0) {
    throw new WorkspaceFilesError(400, "no_files", "At least one file is required");
  }
  if (rawFiles.length > maxFiles) {
    throw new WorkspaceFilesError(
      400,
      "too_many_files",
      `Cannot upload more than ${maxFiles} files at once`,
    );
  }

  const files: UploadedFileInput[] = [];
  let totalBytes = 0;

  for (let i = 0; i < rawFiles.length; i++) {
    const entry = rawFiles[i];
    if (typeof entry !== "object" || entry === null || !("arrayBuffer" in entry)) {
      throw new WorkspaceFilesError(400, "invalid_file", "Multipart 'files' field must be a File");
    }
    const blob = entry as Blob & { name?: string };
    const explicitPath = rawPaths[i];
    const relativePath =
      typeof explicitPath === "string" && explicitPath.length > 0
        ? explicitPath
        : typeof blob.name === "string"
          ? blob.name
          : "";

    if (blob.size > maxFileBytes) {
      throw new WorkspaceFilesError(
        413,
        "file_too_large",
        `File "${relativePath || "upload"}" exceeds ${maxFileBytes} byte upload limit`,
      );
    }
    totalBytes += blob.size;
    if (totalBytes > maxBatchBytes) {
      throw new WorkspaceFilesError(
        413,
        "file_too_large",
        `Upload batch exceeds ${maxBatchBytes} byte limit`,
      );
    }

    const bytes = new Uint8Array(await blob.arrayBuffer());
    files.push({ relativePath, bytes });
  }

  return { targetDir, overwrite, files };
}
