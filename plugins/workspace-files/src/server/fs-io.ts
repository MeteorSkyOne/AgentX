import { closeSync, constants, fstatSync, openSync, readSync, writeSync } from "node:fs";
import { extname } from "node:path";
import type { WorkspaceFileEncoding, WorkspaceLineEnding } from "../schema.ts";
import { isErrnoCode, WorkspaceFilesError } from "./fs-guard.ts";

export const MAX_FILE_READ_BYTES = 2 * 1024 * 1024;
export const MAX_FILE_WRITE_BYTES = 2 * 1024 * 1024;
const BINARY_PROBE_BYTES = 8 * 1024;

export interface DecodedWorkspaceText {
  editable: boolean;
  encoding: WorkspaceFileEncoding;
  hasBom: boolean;
  lineEnding: WorkspaceLineEnding;
  content: string;
}

export function detectLineEnding(text: string): WorkspaceLineEnding {
  let crlf = 0;
  let bareLf = 0;
  let bareCr = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    if (ch === 0x0a) {
      if (i > 0 && text.charCodeAt(i - 1) === 0x0d) crlf += 1;
      else bareLf += 1;
    } else if (ch === 0x0d && text.charCodeAt(i + 1) !== 0x0a) {
      bareCr += 1;
    }
  }
  if ((crlf > 0 && bareLf > 0) || bareCr > 0) return "mixed";
  return crlf > 0 ? "crlf" : "lf";
}

/**
 * Decodes workspace file bytes strictly as UTF-8, preserving UTF-8 BOM and CRLF metadata,
 * and flagging non-UTF-8 files as non-editable so they are never silently transcoded.
 */
export function decodeWorkspaceFileBytes(
  bytes: Uint8Array,
  isBinary: boolean,
): DecodedWorkspaceText {
  if (isBinary) {
    return { editable: false, encoding: "binary", hasBom: false, lineEnding: "lf", content: "" };
  }
  let decoded: string;
  try {
    decoded = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return {
      editable: false,
      encoding: "unsupported",
      hasBom: false,
      lineEnding: "lf",
      content: "",
    };
  }
  const hasBom = bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;
  const content = hasBom && decoded.startsWith("\uFEFF") ? decoded.slice(1) : decoded;
  const lineEnding = detectLineEnding(content);
  return {
    editable: lineEnding !== "mixed",
    encoding: "utf-8",
    hasBom,
    lineEnding,
    content,
  };
}

/**
 * Serializes UTF-8 text while optionally restoring original CRLF line endings and UTF-8 BOM.
 * `hasBom` is strictly independent of `content` so bodies starting with U+FEFF are never stripped.
 */
export function encodeWorkspaceFileBytes(
  content: string,
  options: { hasBom?: boolean; lineEnding?: WorkspaceLineEnding } = {},
): Buffer {
  const normalized = options.lineEnding === "crlf" ? content.replace(/\r?\n/g, "\r\n") : content;
  const withBom = options.hasBom ? `\uFEFF${normalized}` : normalized;
  return Buffer.from(withBom, "utf8");
}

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
 * Writes raw bytes safely using `O_NOFOLLOW | O_NONBLOCK`, never following symlinks or
 * blocking on FIFOs.
 */
export function writeRegularFileBytesSafely(
  targetPath: string,
  bytes: Uint8Array,
  options: { exclusive?: boolean } = {},
): { size: number; modifiedAt: number } {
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

export function writeRegularFileSafely(
  targetPath: string,
  content: string,
  options: { exclusive?: boolean } = {},
): { size: number; modifiedAt: number } {
  return writeRegularFileBytesSafely(targetPath, Buffer.from(content, "utf8"), options);
}
