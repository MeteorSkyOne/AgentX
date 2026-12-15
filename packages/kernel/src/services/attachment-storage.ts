import {
  existsSync,
  lstatSync,
  mkdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, extname, isAbsolute, relative, resolve, sep } from "node:path";
import type { Attachment, AttachmentKind, RuntimeAttachment } from "@agentx/protocol";

export const MAX_MESSAGE_ATTACHMENTS = 5;

export interface SavedAttachmentFile extends Attachment {
  orgId: string;
  storagePath: string;
}

const UNSAFE_INLINE_TYPES = new Set([
  "text/html",
  "application/xhtml+xml",
  "image/svg+xml",
  "application/javascript",
  "text/javascript",
  "application/x-javascript",
  "text/ecmascript",
  "application/ecmascript",
  "text/xml",
  "application/xml",
]);

const ALLOWED_IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);

const KNOWN_TEXT_CONTENT_TYPES = new Set([
  "application/json",
  "application/x-ndjson",
  "application/xml",
  "application/yaml",
  "application/x-yaml",
  "application/toml",
  "application/javascript",
]);

const KNOWN_TEXT_EXTENSIONS = new Set([
  ".txt",
  ".md",
  ".markdown",
  ".json",
  ".jsonl",
  ".csv",
  ".log",
  ".yaml",
  ".yml",
  ".toml",
  ".xml",
  ".html",
  ".css",
  ".js",
  ".jsx",
  ".ts",
  ".tsx",
  ".go",
  ".py",
  ".rs",
  ".java",
  ".c",
  ".cc",
  ".cpp",
  ".h",
  ".hpp",
  ".sh",
  ".sql",
  ".env",
  ".ini",
  ".conf",
  ".gitignore",
]);

const EXT_CONTENT_TYPE: Record<string, string> = {
  ".md": "text/markdown",
  ".markdown": "text/markdown",
  ".json": "application/json",
  ".jsonl": "application/x-ndjson",
  ".csv": "text/csv",
  ".yaml": "application/yaml",
  ".yml": "application/yaml",
  ".toml": "application/toml",
  ".css": "text/css",
  ".html": "text/html",
  ".xml": "application/xml",
};

function safeSegment(raw: string): string {
  const cleaned = raw.trim().replace(/[^a-zA-Z0-9._-]/g, "_");
  if (!cleaned || cleaned === "." || cleaned === "..") return "_";
  return cleaned;
}

function sanitizeFilename(raw: string): string {
  const base = basename(raw.replaceAll("\\", "/")).trim();
  let cleaned = "";
  for (const ch of base) {
    const code = ch.codePointAt(0) ?? 0;
    if (code < 32 || code === 127) continue;
    cleaned += ch === "/" || ch === "\\" ? "_" : ch;
  }
  cleaned = cleaned.trim();
  if (!cleaned || cleaned === "." || cleaned === "..") return "attachment";
  const chars = Array.from(cleaned);
  if (chars.length <= 180) return cleaned;
  const ext = extname(cleaned);
  const extChars = Array.from(ext);
  const maxBase = Math.max(1, 180 - extChars.length);
  return `${chars.slice(0, maxBase).join("")}${ext}`;
}

function mediaType(raw: string): string {
  return raw.trim().toLowerCase().split(";")[0]?.trim() ?? "";
}

function isValidUtf8Text(data: Uint8Array): boolean {
  if (data.byteLength === 0 || data.includes(0)) return false;
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(data);
    return true;
  } catch {
    return false;
  }
}

function sniffMagicContentType(data: Uint8Array): string {
  if (
    data.length >= 8 &&
    data[0] === 0x89 &&
    data[1] === 0x50 &&
    data[2] === 0x4e &&
    data[3] === 0x47 &&
    data[4] === 0x0d &&
    data[5] === 0x0a &&
    data[6] === 0x1a &&
    data[7] === 0x0a
  ) {
    return "image/png";
  }
  if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) {
    return "image/jpeg";
  }
  if (
    data.length >= 6 &&
    data[0] === 0x47 &&
    data[1] === 0x49 &&
    data[2] === 0x46 &&
    data[3] === 0x38 &&
    (data[4] === 0x37 || data[4] === 0x39) &&
    data[5] === 0x61
  ) {
    return "image/gif";
  }
  if (
    data.length >= 12 &&
    data[0] === 0x52 &&
    data[1] === 0x49 &&
    data[2] === 0x46 &&
    data[3] === 0x46 &&
    data[8] === 0x57 &&
    data[9] === 0x45 &&
    data[10] === 0x42 &&
    data[11] === 0x50
  ) {
    return "image/webp";
  }
  if (
    data.length >= 5 &&
    data[0] === 0x25 &&
    data[1] === 0x50 &&
    data[2] === 0x44 &&
    data[3] === 0x46 &&
    data[4] === 0x2d
  ) {
    return "application/pdf";
  }
  if (isValidUtf8Text(data)) {
    const head = new TextDecoder("utf-8", { fatal: false })
      .decode(data.subarray(0, 512))
      .trimStart()
      .toLowerCase();
    if (head.startsWith("<svg") || (head.startsWith("<?xml") && head.includes("<svg"))) {
      return "image/svg+xml";
    }
    if (
      head.startsWith("<!doctype html") ||
      head.startsWith("<html") ||
      head.startsWith("<script")
    ) {
      return "text/html";
    }
    if (head.startsWith("<?xml")) {
      return "text/xml";
    }
    return "text/plain";
  }
  return "application/octet-stream";
}

function classifyAttachment(
  filename: string,
  uploadContentType: string,
  data: Uint8Array,
): { contentType: string; kind: AttachmentKind } {
  const headerType = mediaType(uploadContentType);
  const detectedType = sniffMagicContentType(data);
  const ext = extname(filename).toLowerCase();

  if (
    ALLOWED_IMAGE_TYPES.has(detectedType) ||
    (ALLOWED_IMAGE_TYPES.has(headerType) && detectedType === "application/octet-stream")
  ) {
    return {
      contentType: ALLOWED_IMAGE_TYPES.has(detectedType) ? detectedType : headerType,
      kind: "image",
    };
  }

  if (
    detectedType !== "image/svg+xml" &&
    headerType !== "image/svg+xml" &&
    isValidUtf8Text(data) &&
    (headerType.startsWith("text/") ||
      detectedType.startsWith("text/") ||
      KNOWN_TEXT_CONTENT_TYPES.has(headerType) ||
      KNOWN_TEXT_EXTENSIONS.has(ext))
  ) {
    let contentType = headerType;
    if (!contentType || contentType === "application/octet-stream") {
      contentType = EXT_CONTENT_TYPE[ext] ?? detectedType;
    }
    if (!contentType) contentType = "text/plain";
    return { contentType, kind: "text" };
  }

  let contentType = headerType;
  if (
    !contentType ||
    contentType === "application/octet-stream" ||
    (!isValidUtf8Text(data) &&
      (contentType.startsWith("text/") || KNOWN_TEXT_CONTENT_TYPES.has(contentType)))
  ) {
    contentType = detectedType;
  }
  if (!contentType) contentType = "application/octet-stream";
  return { contentType, kind: "file" };
}

function isWithinDir(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

export function detectAttachmentKind(contentType: string, filename: string): AttachmentKind {
  const ct = mediaType(contentType);
  if (ct.startsWith("image/") && ct !== "image/svg+xml") {
    return "image";
  }
  if (ct.startsWith("text/") || KNOWN_TEXT_CONTENT_TYPES.has(ct)) {
    return "text";
  }
  const lower = filename.toLowerCase();
  if (/\.(png|jpe?g|gif|webp|bmp|ico|avif)$/i.test(lower)) return "image";
  if (KNOWN_TEXT_EXTENSIONS.has(extname(lower))) {
    return "text";
  }
  return "file";
}

export function isInlineSafeContentType(contentType: string): boolean {
  const ct = mediaType(contentType);
  if (!ct || UNSAFE_INLINE_TYPES.has(ct)) return false;
  if (ct.startsWith("image/")) return true;
  if (ct.startsWith("text/")) return true;
  if (
    ct === "application/json" ||
    ct === "application/x-ndjson" ||
    ct === "application/yaml" ||
    ct === "application/x-yaml" ||
    ct === "application/toml"
  ) {
    return true;
  }
  return false;
}

export class AttachmentStorageService {
  readonly rootDir: string;

  constructor(attachmentsDir: string) {
    this.rootDir = resolve(attachmentsDir);
  }

  saveBuffer(input: {
    orgId: string;
    messageId: string;
    attachmentId: string;
    filename: string;
    contentType: string;
    data: Uint8Array;
    createdAt?: number;
  }): SavedAttachmentFile {
    if (input.data.byteLength === 0) {
      throw new Error("Invalid attachment: empty attachment is not allowed");
    }
    const filename = sanitizeFilename(input.filename);
    const classified = classifyAttachment(filename, input.contentType, input.data);
    const relPath = [
      safeSegment(input.orgId),
      safeSegment(input.messageId),
      `${safeSegment(input.attachmentId)}-${safeSegment(filename)}`,
    ].join("/");

    mkdirSync(this.rootDir, { recursive: true });
    const realRoot = realpathSync(this.rootDir);
    const absTarget = resolve(realRoot, relPath);
    if (!isWithinDir(realRoot, absTarget)) {
      throw new Error("Unsafe attachment storage path");
    }
    mkdirSync(dirname(absTarget), { recursive: true });
    writeFileSync(absTarget, input.data);

    return {
      id: input.attachmentId,
      messageId: input.messageId,
      orgId: input.orgId,
      filename,
      contentType: classified.contentType,
      kind: classified.kind,
      sizeBytes: input.data.byteLength,
      storagePath: relPath,
      createdAt: input.createdAt ?? Date.now(),
    };
  }

  async saveUploadedFile(input: {
    orgId: string;
    messageId: string;
    attachmentId: string;
    file: File;
    createdAt?: number;
  }): Promise<SavedAttachmentFile> {
    const bytes = new Uint8Array(await input.file.arrayBuffer());
    return this.saveBuffer({
      orgId: input.orgId,
      messageId: input.messageId,
      attachmentId: input.attachmentId,
      filename: input.file.name || "upload",
      contentType: input.file.type || "application/octet-stream",
      data: bytes,
      createdAt: input.createdAt,
    });
  }

  resolveConfinedPath(storagePath: string): string | null {
    const trimmed = storagePath.trim().replaceAll("\\", "/");
    if (!trimmed || trimmed.includes("\0") || isAbsolute(trimmed)) return null;
    if (trimmed.split("/").includes("..")) return null;
    if (!existsSync(this.rootDir)) return null;

    let realRoot: string;
    try {
      realRoot = realpathSync(this.rootDir);
    } catch {
      return null;
    }

    const candidate = resolve(realRoot, trimmed);
    if (!isWithinDir(realRoot, candidate)) return null;
    try {
      lstatSync(candidate);
      const realCandidate = realpathSync(candidate);
      if (!isWithinDir(realRoot, realCandidate)) return null;
      const st = statSync(realCandidate);
      return st.isFile() ? realCandidate : null;
    } catch {
      return null;
    }
  }

  deleteFile(storagePath: string): void {
    const resolved = this.resolveConfinedPath(storagePath);
    if (!resolved) return;
    try {
      rmSync(resolved, { force: true });
    } catch {
      // ignore unlink errors
    }
  }

  resolveRuntimeAttachments(
    msgAttachments: ReadonlyArray<Attachment>,
    lookupStoragePath: (attachmentId: string) => string | null,
  ): RuntimeAttachment[] {
    const resolved: RuntimeAttachment[] = [];
    for (const att of msgAttachments) {
      const storagePath = lookupStoragePath(att.id);
      if (!storagePath) continue;
      const localPath = this.resolveConfinedPath(storagePath);
      if (!localPath) continue;
      resolved.push({
        id: att.id,
        filename: att.filename,
        contentType: att.contentType,
        kind: att.kind,
        sizeBytes: att.sizeBytes,
        localPath,
      });
    }
    return resolved;
  }
}
