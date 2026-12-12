import { closeSync, constants, fstatSync, openSync, readSync, writeSync } from "node:fs";
import { extname } from "node:path";
import { isErrnoCode, WorkspaceFilesError } from "./fs-guard.ts";

export const MAX_FILE_READ_BYTES = 2 * 1024 * 1024;
export const MAX_FILE_WRITE_BYTES = 2 * 1024 * 1024;
const BINARY_PROBE_BYTES = 8 * 1024;

const MIME_BY_EXT: Record<string, string> = {
  ".ts": "text/typescript; charset=utf-8",
  ".tsx": "text/typescript; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".jsx": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".go": "text/plain; charset=utf-8",
  ".py": "text/x-python; charset=utf-8",
  ".sh": "text/x-shellscript; charset=utf-8",
  ".yaml": "text/yaml; charset=utf-8",
  ".yml": "text/yaml; charset=utf-8",
  ".toml": "text/plain; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".pdf": "application/pdf",
};

export function inferContentType(relPath: string, isBinary: boolean): string {
  const mapped = MIME_BY_EXT[extname(relPath).toLowerCase()];
  if (mapped) return mapped;
  return isBinary ? "application/octet-stream" : "text/plain; charset=utf-8";
}

/**
 * Reads a regular file safely using `O_RDONLY | O_NONBLOCK | O_NOFOLLOW` so FIFOs never block
 * and TOCTOU symlink swaps are rejected by the kernel.
 */
export function readRegularFileSafely(
  realPath: string,
  maxBytes = MAX_FILE_READ_BYTES,
): { bytes: Uint8Array; size: number; modifiedAt: number; isBinary: boolean } {
  const flags = constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0);
  let fd: number | undefined;
  try {
    fd = openSync(realPath, flags);
    const st = fstatSync(fd);
    if (st.isDirectory()) {
      throw new WorkspaceFilesError(400, "is_directory", "Path is a directory");
    }
    if (!st.isFile()) {
      throw new WorkspaceFilesError(403, "not_regular_file", "Path must be a regular file");
    }
    if (st.size > maxBytes) {
      throw new WorkspaceFilesError(
        413,
        "file_too_large",
        `File exceeds ${maxBytes} byte read limit`,
      );
    }
    const buf = new Uint8Array(st.size);
    let offset = 0;
    while (offset < st.size) {
      const n = readSync(fd, buf, offset, st.size - offset, offset);
      if (n <= 0) break;
      offset += n;
    }
    const slice = offset === st.size ? buf : buf.subarray(0, offset);
    const probeLen = Math.min(slice.length, BINARY_PROBE_BYTES);
    let isBinary = false;
    for (let i = 0; i < probeLen; i++) {
      if (slice[i] === 0) {
        isBinary = true;
        break;
      }
    }
    return {
      bytes: slice,
      size: slice.length,
      modifiedAt: Math.round(st.mtimeMs),
      isBinary,
    };
  } catch (err) {
    if (err instanceof WorkspaceFilesError) throw err;
    if (isErrnoCode(err, "ENOENT")) {
      throw new WorkspaceFilesError(404, "not_found", "File not found");
    }
    if (isErrnoCode(err, "ELOOP")) {
      throw new WorkspaceFilesError(403, "symlink_denied", "Symlink rejected");
    }
    throw new WorkspaceFilesError(403, "read_failed", "Failed to read file");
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

/**
 * Writes UTF-8 file content safely using `O_NOFOLLOW | O_NONBLOCK`, never following symlinks or
 * blocking on FIFOs.
 */
export function writeRegularFileSafely(
  targetPath: string,
  content: string,
  options: { exclusive?: boolean } = {},
): { size: number; modifiedAt: number } {
  const bytes = Buffer.from(content, "utf8");
  if (bytes.length > MAX_FILE_WRITE_BYTES) {
    throw new WorkspaceFilesError(
      413,
      "file_too_large",
      `Content exceeds ${MAX_FILE_WRITE_BYTES} byte write limit`,
    );
  }
  const flags =
    constants.O_WRONLY |
    constants.O_CREAT |
    (options.exclusive ? constants.O_EXCL : constants.O_TRUNC) |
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
    while (written < bytes.length) {
      const n = writeSync(fd, bytes, written, bytes.length - written);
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
    if (isErrnoCode(err, "EISDIR")) {
      throw new WorkspaceFilesError(400, "is_directory", "Target is a directory");
    }
    throw new WorkspaceFilesError(500, "write_failed", "Failed to write file");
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
