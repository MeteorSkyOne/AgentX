import { closeSync, existsSync, openSync, readSync, realpathSync, statSync } from "node:fs";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { StoredAttachmentContract } from "@agentx/plugin-sdk";
import type { McpToolCallResult } from "../schema.ts";
import { cutUtf8Buffer, MAX_PAGE_BYTES } from "./transcript.ts";

const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const SNIFF_BYTES = 512;

export function makeToolText(text: string): McpToolCallResult {
  return { content: [{ type: "text", text }] };
}

export function makeToolError(text: string): McpToolCallResult {
  return { content: [{ type: "text", text }], isError: true };
}

function safePathSegment(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) return "_";
  const cleaned = trimmed.replace(/[^a-zA-Z0-9_.-]/g, "_");
  return cleaned || "_";
}

function isWithinDir(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function resolveSafeAttachmentPath(
  attachment: StoredAttachmentContract,
  dataDir?: string,
): string | null {
  const storagePath = attachment.storagePath.trim();
  if (!storagePath || storagePath.includes("\0")) return null;

  const trimmedDataDir = dataDir?.trim() ?? "";
  if (!trimmedDataDir || !existsSync(trimmedDataDir)) {
    return null;
  }

  let realDataRoot: string;
  let realAttachmentsRoot: string;
  try {
    realDataRoot = realpathSync(trimmedDataDir);
    const attDir = join(realDataRoot, "attachments");
    if (!existsSync(attDir)) return null;
    realAttachmentsRoot = realpathSync(attDir);
  } catch {
    return null;
  }

  const canonicalRel = join(
    safePathSegment(attachment.orgId),
    "thread",
    safePathSegment(attachment.messageId),
    basename(storagePath),
  );

  const candidates: string[] = [];
  const add = (p: string) => {
    if (p && !candidates.includes(p)) candidates.push(p);
  };

  if (isAbsolute(storagePath)) {
    add(storagePath);
    add(join(realAttachmentsRoot, canonicalRel));
  } else {
    add(join(realAttachmentsRoot, canonicalRel));
    add(resolve(realAttachmentsRoot, storagePath));
    add(resolve(realDataRoot, storagePath));
  }

  for (const candidate of candidates) {
    if (!existsSync(candidate)) continue;
    let realCandidate: string;
    try {
      realCandidate = realpathSync(candidate);
    } catch {
      continue;
    }
    // Strictly confine resolved path (after symlink resolution) within `<dataDir>/attachments`!
    if (!isWithinDir(realAttachmentsRoot, realCandidate)) {
      continue;
    }
    try {
      const st = statSync(realCandidate);
      if (st.isFile()) return realCandidate;
    } catch {}
  }
  return null;
}

function normalizeMediaType(value: string): string {
  const base = value.trim().toLowerCase().split(";")[0]?.trim() ?? "";
  return base === "image/jpg" ? "image/jpeg" : base;
}

const SUPPORTED_IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);

function isSupportedImageType(contentType: string): boolean {
  return SUPPORTED_IMAGE_TYPES.has(contentType);
}

function sniffImageMimeType(bytes: Uint8Array): string | null {
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    bytes.byteLength >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return "image/png";
  }
  // JPEG: FF D8 FF
  if (bytes.byteLength >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  // GIF: GIF87a / GIF89a
  if (
    bytes.byteLength >= 6 &&
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x38 &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) &&
    bytes[5] === 0x61
  ) {
    return "image/gif";
  }
  // WebP: RIFF....WEBP
  if (
    bytes.byteLength >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return "image/webp";
  }
  return null;
}

function isValidUtf8Text(bytes: Uint8Array): boolean {
  for (let i = 0; i < bytes.byteLength; i++) {
    if (bytes[i] === 0) return false;
  }
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return true;
  } catch {
    return false;
  }
}

export function readAttachmentForMcp(
  postId: string,
  attachment: StoredAttachmentContract,
  options: { dataDir?: string; offset?: number },
): McpToolCallResult {
  const filePath = resolveSafeAttachmentPath(attachment, options.dataDir);
  if (!filePath) {
    return makeToolError(
      `attachment "${attachment.id}" (${attachment.filename}) content file is missing or outside allowed attachment root`,
    );
  }

  let fd: number | null = null;
  try {
    fd = openSync(filePath, "r");
    const st = statSync(filePath);
    const totalSize = st.size;

    const sniffBuf = new Uint8Array(Math.min(SNIFF_BYTES, totalSize));
    if (sniffBuf.byteLength > 0) {
      readSync(fd, sniffBuf, 0, sniffBuf.byteLength, 0);
    }

    const detectedImage = sniffImageMimeType(sniffBuf);
    const storedType = normalizeMediaType(attachment.contentType);
    const resolvedImageMime =
      detectedImage ??
      (sniffBuf.byteLength > 0 && !isValidUtf8Text(sniffBuf) && isSupportedImageType(storedType)
        ? storedType
        : null);

    if (resolvedImageMime) {
      if (totalSize > MAX_IMAGE_BYTES) {
        return makeToolError(
          `image attachment "${attachment.id}" (${attachment.filename}) is ${totalSize} bytes, exceeding the ${MAX_IMAGE_BYTES}-byte MCP limit`,
        );
      }
      const data = new Uint8Array(totalSize);
      let readTotal = 0;
      while (readTotal < totalSize) {
        const n = readSync(fd, data, readTotal, totalSize - readTotal, readTotal);
        if (n <= 0) break;
        readTotal += n;
      }
      const exact = data.subarray(0, readTotal);
      return {
        content: [
          {
            type: "text",
            text: `Attachment \`${attachment.id}\`: ${attachment.filename} (${resolvedImageMime}, ${exact.byteLength} bytes)`,
          },
          {
            type: "image",
            data: Buffer.from(exact).toString("base64"),
            mimeType: resolvedImageMime,
          },
        ],
      };
    }

    const displayType = storedType || "application/octet-stream";
    if (attachment.kind !== "text" && storedType !== "image/svg+xml") {
      return makeToolError(
        `attachment "${attachment.id}" (${attachment.filename}, ${displayType}, ${totalSize} bytes) is a binary file; get_attachment only supports image and text attachments`,
      );
    }

    const textDisplayType = displayType === "application/octet-stream" ? "text/plain" : displayType;
    if (totalSize === 0) {
      return makeToolText(
        `Attachment \`${attachment.id}\`: ${attachment.filename} (${textDisplayType}, 0 bytes)\n`,
      );
    }

    let offset = Math.max(0, Math.floor(options.offset ?? 0));
    if (offset >= totalSize) {
      return makeToolText(
        `Attachment \`${attachment.id}\`: ${attachment.filename} (${textDisplayType}, ${totalSize} bytes)\n\n(offset ${offset} is at or past the end of the ${totalSize}-byte attachment.)\n`,
      );
    }

    const toRead = Math.min(totalSize - offset, MAX_PAGE_BYTES + 8);
    const raw = new Uint8Array(toRead);
    const n = readSync(fd, raw, 0, toRead, offset);
    let slice = raw.subarray(0, n);

    if (offset > 0) {
      let skip = 0;
      while (skip < slice.byteLength && skip < 3 && ((slice[skip] ?? 0) & 0xc0) === 0x80) {
        skip += 1;
      }
      offset += skip;
      slice = slice.subarray(skip);
    }
    if (slice.byteLength === 0) {
      return makeToolText(
        `Attachment \`${attachment.id}\`: ${attachment.filename} (${textDisplayType}, ${totalSize} bytes)\n\n(offset ${offset} is at or past the end of the ${totalSize}-byte attachment.)\n`,
      );
    }

    const chunk = cutUtf8Buffer(slice, MAX_PAGE_BYTES);
    if (!isValidUtf8Text(chunk)) {
      return makeToolError(
        `attachment "${attachment.id}" (${attachment.filename}, ${displayType}, ${totalSize} bytes) is a binary file; get_attachment only supports image and text attachments`,
      );
    }

    const decoded = new TextDecoder("utf-8").decode(chunk);
    const nextOffset = offset + chunk.byteLength;
    const header =
      offset > 0 || nextOffset < totalSize
        ? `Attachment \`${attachment.id}\`: ${attachment.filename} (${textDisplayType}, bytes ${offset}-${nextOffset} of ${totalSize})\n\n`
        : `Attachment \`${attachment.id}\`: ${attachment.filename} (${textDisplayType}, ${totalSize} bytes)\n\n`;
    const footer =
      nextOffset < totalSize
        ? `${decoded.endsWith("\n") ? "" : "\n"}\n---\n\n(Attachment truncated at byte ${nextOffset} of ${totalSize}. Call get_attachment with post_id="${postId}", attachment_id="${attachment.id}", offset=${nextOffset} to read the rest.)\n`
        : "";
    return makeToolText(`${header}${decoded}${footer}`);
  } catch (err) {
    return makeToolError(`read attachment: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // ignore close errors
      }
    }
  }
}
