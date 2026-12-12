import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
  statSync,
} from "node:fs";
import { isAbsolute, resolve, sep } from "node:path";
import { type BackgroundTaskOutput, BackgroundTaskOutputAccessError } from "@agentx/protocol";

export const DEFAULT_BACKGROUND_TASK_OUTPUT_LIMIT_BYTES = 64 * 1024;

export interface ReadTaskOutputOptions {
  /**
   * Allowed root directories for task output files. The target file's resolved `realpath`
   * MUST reside strictly inside at least one existing root (fail-closed against `..` traversal
   * and symlinks escaping outside the task output boundary).
   */
  allowedRoots: readonly string[];
  /** Maximum number of trailing bytes returned (defaults to 64 KiB). */
  maxBytes?: number;
}

/**
 * Validates that a runtime-reported background task ID cannot traverse filesystem paths when
 * used in default output path construction (e.g. `<base>/<sessionId>/tasks/<taskId>.output`).
 */
export function isSafeBackgroundTaskId(taskId: string): boolean {
  const trimmed = taskId.trim();
  if (!trimmed || trimmed === "." || trimmed === "..") return false;
  if (trimmed.includes("/") || trimmed.includes("\\") || trimmed.includes("\0")) return false;
  if (trimmed.includes("..")) return false;
  return true;
}

function normalizeRootPrefix(root: string): string {
  const normalized = resolve(root);
  return normalized.endsWith(sep) ? normalized : `${normalized}${sep}`;
}

function resolveExistingRealRoots(allowedRoots: readonly string[]): string[] {
  const resolved: string[] = [];
  for (const root of allowedRoots) {
    const trimmed = root.trim();
    if (!trimmed || !isAbsolute(trimmed) || trimmed.includes("\0")) continue;
    try {
      const real = realpathSync(trimmed);
      resolved.push(real.endsWith(sep) ? real : `${real}${sep}`);
    } catch {
      // Root directory does not exist yet on disk.
    }
  }
  return resolved;
}

function hasLexicalContainment(filePath: string, allowedRoots: readonly string[]): boolean {
  const normalizedFile = resolve(filePath);
  for (const root of allowedRoots) {
    const trimmed = root.trim();
    if (!trimmed || !isAbsolute(trimmed) || trimmed.includes("\0")) continue;
    if (normalizedFile.startsWith(normalizeRootPrefix(trimmed))) {
      return true;
    }
    try {
      const realRoot = realpathSync(trimmed);
      if (normalizedFile.startsWith(realRoot.endsWith(sep) ? realRoot : `${realRoot}${sep}`)) {
        return true;
      }
    } catch {
      // Ignore non-existent root.
    }
  }
  return false;
}

/**
 * Checks whether an existing file's realpath stays strictly inside one of `allowedRoots`
 * and refers to a regular file (not a directory, FIFO, or device).
 */
export function isPathWithinAllowedRoots(
  filePath: string,
  allowedRoots: readonly string[],
): boolean {
  if (!filePath || !isAbsolute(filePath) || filePath.includes("\0")) return false;
  const realRoots = resolveExistingRealRoots(allowedRoots);
  if (realRoots.length === 0) return false;
  let realTarget: string;
  try {
    realTarget = realpathSync(filePath);
    if (!statSync(realTarget).isFile()) return false;
  } catch {
    return false;
  }
  return realRoots.some((rootPrefix) => realTarget.startsWith(rootPrefix));
}

function decodeBoundedUtf8Tail(
  bytes: Uint8Array,
  limit: number,
  truncated: boolean,
): BackgroundTaskOutput {
  // `{ stream: true }` drops any incomplete multi-byte UTF-8 sequence at EOF of an actively
  // written file instead of expanding it into a 3-byte replacement character.
  const text = new TextDecoder("utf-8", { fatal: false }).decode(bytes, { stream: true });
  const encoded = Buffer.from(text, "utf8");
  if (encoded.length <= limit) {
    return { output: text, truncated };
  }
  let start = encoded.length - limit;
  while (start < encoded.length && ((encoded[start] ?? 0) & 0xc0) === 0x80) {
    start += 1;
  }
  return {
    output: encoded.subarray(start).toString("utf8"),
    truncated: true,
  };
}

/**
 * Streaming collector that retains at most `limitBytes` of valid final UTF-8 bytes from the
 * head of an arbitrary byte stream in O(limitBytes) memory and linear time.
 * Handles invalid byte sequences (whose U+FFFD replacement expands 1 byte -> 3 UTF-8 bytes)
 * without ever exceeding `limitBytes` or splitting a UTF-8 codepoint.
 */
export class BoundedUtf8HeadCollector {
  private readonly limitBytes: number;
  private readonly decoder = new TextDecoder("utf-8", { fatal: false, ignoreBOM: true });
  private readonly chunks: Buffer[] = [];
  private collectedBytes = 0;
  private finished = false;
  truncated = false;

  constructor(limitBytes: number) {
    this.limitBytes = Math.max(1, Math.floor(limitBytes));
  }

  append(chunk: Uint8Array): void {
    if (chunk.byteLength === 0) return;
    if (this.truncated) return;

    const remaining = this.limitBytes - this.collectedBytes;
    if (remaining <= 0) {
      this.truncated = true;
      return;
    }

    // Because every valid or invalid byte sequence decodes to >= 1 UTF-8 byte per consumed byte
    // (with at most 3 trailing bytes held in TextDecoder's stream buffer), slicing to
    // `remaining + 8` bounds per-chunk work to O(limitBytes) while still guaranteeing overflow
    // detection if the chunk is larger than our remaining budget.
    const rawLimit = remaining + 8;
    const rawDropped = chunk.byteLength > rawLimit;
    const slice = rawDropped ? chunk.subarray(0, rawLimit) : chunk;
    const decoded = this.decoder.decode(slice, { stream: true });
    this.appendDecoded(decoded, rawDropped);
  }

  toString(): string {
    if (!this.finished) {
      this.finished = true;
      if (!this.truncated) {
        const tail = this.decoder.decode();
        this.appendDecoded(tail, false);
      }
    }
    if (this.chunks.length === 0) return "";
    return Buffer.concat(this.chunks).toString("utf8");
  }

  private appendDecoded(decoded: string, rawDropped: boolean): void {
    if (decoded.length > 0) {
      const encoded = Buffer.from(decoded, "utf8");
      const remaining = this.limitBytes - this.collectedBytes;
      if (encoded.length <= remaining) {
        this.chunks.push(encoded);
        this.collectedBytes += encoded.length;
      } else {
        let end = remaining;
        while (end > 0 && ((encoded[end] ?? 0) & 0xc0) === 0x80) {
          end -= 1;
        }
        if (end > 0) {
          this.chunks.push(Buffer.from(encoded.subarray(0, end)));
          this.collectedBytes += end;
        }
        this.truncated = true;
        return;
      }
    }
    if (rawDropped) {
      this.truncated = true;
    }
  }
}

function isEnoent(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    "code" in err &&
    (err as { code?: unknown }).code === "ENOENT"
  );
}

/**
 * Safely reads up to `maxBytes` (default 64 KiB) from the tail of a background task output file.
 * - Rejects relative paths, NUL bytes, lexical escapes, symlinks escaping `allowedRoots`, and
 *   non-regular files (FIFOs, devices, directories) with `BackgroundTaskOutputAccessError`.
 * - Opens with `O_RDONLY | O_NONBLOCK | O_NOFOLLOW` + `fstatSync` so a FIFO or TOCTOU swap
 *   can never block the event loop or escape the boundary.
 * - Returns `{ output: "", truncated: false }` if an in-bounds file does not exist (`ENOENT`).
 * - Trims to the first whole line when truncated so callers never see a mid-line or mid-UTF-8 cut.
 */
export async function readBoundedTaskOutputFile(
  filePath: string,
  options: ReadTaskOutputOptions,
): Promise<BackgroundTaskOutput> {
  if (!filePath || !isAbsolute(filePath) || filePath.includes("\0")) {
    throw new BackgroundTaskOutputAccessError("Invalid background task output path");
  }
  if (options.allowedRoots.length === 0) {
    throw new BackgroundTaskOutputAccessError("No allowed output roots configured");
  }

  // First check lexical containment so non-existent paths outside allowedRoots fail closed (403)
  // rather than acting as an existence oracle returning empty output.
  if (!hasLexicalContainment(filePath, options.allowedRoots)) {
    throw new BackgroundTaskOutputAccessError("Background task output path outside allowed root");
  }

  try {
    lstatSync(filePath);
  } catch (err) {
    if (isEnoent(err)) {
      return { output: "", truncated: false };
    }
    throw new BackgroundTaskOutputAccessError("Cannot access background task output");
  }

  let realTarget: string;
  try {
    realTarget = realpathSync(filePath);
  } catch (err) {
    if (isEnoent(err)) {
      return { output: "", truncated: false };
    }
    throw new BackgroundTaskOutputAccessError("Cannot resolve background task output path");
  }

  const realRoots = resolveExistingRealRoots(options.allowedRoots);
  if (realRoots.length === 0 || !realRoots.some((prefix) => realTarget.startsWith(prefix))) {
    throw new BackgroundTaskOutputAccessError("Background task output path outside allowed root");
  }

  try {
    if (!statSync(realTarget).isFile()) {
      throw new BackgroundTaskOutputAccessError("Background task output must be a regular file");
    }
  } catch (err) {
    if (err instanceof BackgroundTaskOutputAccessError) throw err;
    if (isEnoent(err)) return { output: "", truncated: false };
    throw new BackgroundTaskOutputAccessError("Cannot inspect background task output");
  }

  const limit = Math.max(1, options.maxBytes ?? DEFAULT_BACKGROUND_TASK_OUTPUT_LIMIT_BYTES);
  const openFlags = constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0);
  let fd: number | undefined;
  try {
    fd = openSync(realTarget, openFlags);
    const st = fstatSync(fd);
    if (!st.isFile()) {
      throw new BackgroundTaskOutputAccessError("Background task output must be a regular file");
    }
    const size = st.size;
    if (size <= 0) {
      return { output: "", truncated: false };
    }
    const offset = size > limit ? size - limit : 0;
    const readStart = offset > 0 ? offset - 1 : 0;
    const toRead = size - readStart;
    const buf = new Uint8Array(toRead);
    let totalRead = 0;
    while (totalRead < toRead) {
      const n = readSync(fd, buf, totalRead, toRead - totalRead, readStart + totalRead);
      if (n <= 0) break;
      totalRead += n;
    }
    const rawSlice = totalRead === toRead ? buf : buf.subarray(0, totalRead);
    if (offset === 0) {
      return decodeBoundedUtf8Tail(rawSlice, limit, false);
    }

    const prevByte = rawSlice[0];
    let tailBytes = rawSlice.subarray(1);
    if (prevByte !== 0x0a) {
      const nlIdx = tailBytes.indexOf(0x0a);
      if (nlIdx >= 0 && nlIdx < tailBytes.length - 1) {
        // Skip the partial leading line to start cleanly on the next whole line.
        tailBytes = tailBytes.subarray(nlIdx + 1);
      } else {
        // Single giant line (> limit) with no following whole line: skip leading UTF-8
        // continuation bytes (10xxxxxx) so we start on a valid codepoint boundary.
        let start = 0;
        while (start < tailBytes.length) {
          const byte = tailBytes[start];
          if (byte === undefined || (byte & 0xc0) !== 0x80) break;
          start += 1;
        }
        tailBytes = tailBytes.subarray(start);
      }
    }

    return decodeBoundedUtf8Tail(tailBytes, limit, true);
  } catch (err) {
    if (err instanceof BackgroundTaskOutputAccessError) throw err;
    if (isEnoent(err)) return { output: "", truncated: false };
    throw new BackgroundTaskOutputAccessError("Failed to read background task output");
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close errors.
      }
    }
  }
}
