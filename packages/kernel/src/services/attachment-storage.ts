import {
  existsSync,
  lstatSync,
  mkdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, relative, resolve, sep } from "node:path";
import type { Attachment, AttachmentKind, RuntimeAttachment } from "@agentx/protocol";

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
  "text/xml",
  "application/xml",
]);

function safeSegment(raw: string): string {
  const cleaned = raw.trim().replace(/[^a-zA-Z0-9._-]/g, "_");
  if (!cleaned || cleaned === "." || cleaned === "..") return "_";
  return cleaned;
}

function sanitizeFilename(raw: string): string {
  const base = basename(raw.replaceAll("\\", "/")).trim();
  const cleaned = base.replace(/[^a-zA-Z0-9._-]/g, "_");
  if (!cleaned || cleaned === "." || cleaned === "..") return "attachment";
  return cleaned.slice(0, 128);
}

function isWithinDir(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

export function detectAttachmentKind(contentType: string, filename: string): AttachmentKind {
  const ct = contentType.trim().toLowerCase().split(";")[0]?.trim() ?? "";
  if (ct.startsWith("image/") && ct !== "image/svg+xml") {
    return "image";
  }
  if (ct.startsWith("text/") || ct === "application/json" || ct === "application/yaml") {
    return "text";
  }
  const lower = filename.toLowerCase();
  if (/\.(png|jpe?g|gif|webp|bmp|ico|avif)$/i.test(lower)) return "image";
  if (/\.(txt|md|json|yaml|yml|csv|log|ts|tsx|js|jsx|py|go|rs|sh|css|html|xml|sql)$/i.test(lower)) {
    return "text";
  }
  return "file";
}

export function isInlineSafeContentType(contentType: string): boolean {
  const ct = contentType.trim().toLowerCase().split(";")[0]?.trim() ?? "";
  if (!ct || UNSAFE_INLINE_TYPES.has(ct)) return false;
  if (ct.startsWith("image/")) return true;
  if (ct === "text/plain") return true;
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
    const filename = sanitizeFilename(input.filename);
    const contentType = input.contentType.trim() || "application/octet-stream";
    const kind = detectAttachmentKind(contentType, filename);
    const relPath = [
      safeSegment(input.orgId),
      safeSegment(input.messageId),
      `${safeSegment(input.attachmentId)}-${filename}`,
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
      contentType,
      kind,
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
