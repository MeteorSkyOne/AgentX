import { statSync } from "node:fs";
import type { PluginEngine } from "@agentx/core";
import { ConversationTypeSchema, IdPrefix, type Message, newId } from "@agentx/protocol";
import { Hono } from "hono";
import {
  createAccessGuards,
  formatContentDisposition,
  HttpError,
  isMultipartContentType,
  type KernelEnv,
  MessageCreateSchema,
  MessagePatchSchema,
  MessageQuerySchema,
  parseMultipartFiles,
  validateUploadedFiles,
  zJson,
  zJsonOrMultipart,
  zQuery,
} from "./http-helpers.ts";
import {
  type AttachmentStorageService,
  isInlineSafeContentType,
  type SavedAttachmentFile,
} from "./services/attachment-storage.ts";
import type { AuthService } from "./services/auth.ts";
import type { ChatService } from "./services/chat.ts";
import type { OrchestratorService } from "./services/orchestrator.ts";
import {
  lookupMessageProcessItem,
  redactMessageProcessDetails,
  redactMessagesProcessDetails,
} from "./services/orchestrator-metadata.ts";

export interface HttpMessagesDeps {
  engine: PluginEngine;
  auth: AuthService;
  chat: ChatService;
  orchestrator: OrchestratorService;
  attachmentStorage: AttachmentStorageService;
}

function parseByteRange(
  header: string | undefined,
  totalSize: number,
): { start: number; end: number } | "invalid" | null {
  if (!header) return null;
  const trimmed = header.trim();
  if (!trimmed.toLowerCase().startsWith("bytes=")) return null;
  const spec = trimmed.slice(6).trim();
  if (!spec || spec.includes(",")) return null;
  const dashIdx = spec.indexOf("-");
  if (dashIdx < 0) return "invalid";
  const startRaw = spec.slice(0, dashIdx).trim();
  const endRaw = spec.slice(dashIdx + 1).trim();
  if (!startRaw && !endRaw) return "invalid";

  if (!startRaw) {
    if (!/^\d+$/.test(endRaw)) return "invalid";
    const suffix = Number.parseInt(endRaw, 10);
    if (suffix <= 0 || totalSize === 0) return "invalid";
    return { start: Math.max(0, totalSize - suffix), end: totalSize - 1 };
  }
  if (!/^\d+$/.test(startRaw)) return "invalid";
  const start = Number.parseInt(startRaw, 10);
  if (start >= totalSize) return "invalid";
  if (!endRaw) return { start, end: totalSize - 1 };
  if (!/^\d+$/.test(endRaw)) return "invalid";
  const end = Math.min(Number.parseInt(endRaw, 10), totalSize - 1);
  if (end < start) return "invalid";
  return { start, end };
}

export function createMessageRoutes(deps: HttpMessagesDeps) {
  const { engine, auth, chat, orchestrator, attachmentStorage } = deps;
  const { requireOrgMember } = createAccessGuards(auth, chat);

  return new Hono<KernelEnv>()
    .get("/conversations/:type/:id/messages", zQuery(MessageQuerySchema), (c) => {
      const type = ConversationTypeSchema.parse(c.req.param("type"));
      const convId = c.req.param("id");
      const orgId = chat.resolveConversationOrgId(type, convId);
      if (!orgId) throw new HttpError(404, "conversation_not_found");
      requireOrgMember(c.get("user").id, orgId);
      const q = c.req.valid("query");
      const msgs = chat.listMessages(type, convId, { limit: q.limit, before: q.before });
      return c.json(redactMessagesProcessDetails(msgs));
    })
    .post("/conversations/:type/:id/messages", zJsonOrMultipart(MessageCreateSchema), async (c) => {
      const type = ConversationTypeSchema.parse(c.req.param("type"));
      const convId = c.req.param("id");
      const orgId = chat.resolveConversationOrgId(type, convId);
      if (!orgId) throw new HttpError(404, "conversation_not_found");
      requireOrgMember(c.get("user").id, orgId);

      let bodyText = "";
      let replyToId: string | null | undefined;
      let uploadedFiles: Array<{ filename: string; contentType: string; data: Uint8Array }> = [];

      if (isMultipartContentType(c)) {
        const form = await c.req.formData();
        const rawBody = form.get("body");
        bodyText = typeof rawBody === "string" ? rawBody.trim() : "";
        const rawReply = form.get("replyToId") ?? form.get("reply_to_message_id");
        replyToId = typeof rawReply === "string" && rawReply.trim() ? rawReply.trim() : null;
        uploadedFiles = await parseMultipartFiles(form);
        if (!bodyText && uploadedFiles.length === 0) {
          throw new HttpError(400, "empty_message");
        }
        validateUploadedFiles(uploadedFiles);
      } else {
        const json = c.req.valid("json");
        bodyText = json.body;
        replyToId = json.replyToId?.trim() || null;
      }

      if (replyToId) {
        const ref = chat.getMessage(replyToId);
        if (
          !ref ||
          ref.orgId !== orgId ||
          ref.conversationType !== type ||
          ref.conversationId !== convId
        ) {
          throw new HttpError(400, "Invalid replyToId for conversation");
        }
      }

      let attachmentsPersisted = false;
      const persistAttachments = (created: Message) => {
        if (attachmentsPersisted || uploadedFiles.length === 0) return;
        attachmentsPersisted = true;
        const saved: SavedAttachmentFile[] = [];
        try {
          for (const f of uploadedFiles) {
            saved.push(
              attachmentStorage.saveBuffer({
                orgId,
                messageId: created.id,
                attachmentId: newId(IdPrefix.attachment),
                filename: f.filename,
                contentType: f.contentType,
                data: f.data,
                createdAt: created.createdAt,
              }),
            );
          }
          const atts = chat.addMessageAttachments(saved);
          created.attachments.push(...atts);
        } catch (err) {
          for (const item of saved) {
            attachmentStorage.deleteFile(item.storagePath);
          }
          throw err;
        }
      };

      const msg = await orchestrator.sendMessage({
        orgId,
        conversationType: type,
        conversationId: convId,
        senderId: c.get("user").id,
        body: bodyText,
        replyToId,
        hasAttachments: uploadedFiles.length > 0,
        beforeMessageEmit: persistAttachments,
        onMessageCreated: persistAttachments,
      });
      return c.json(redactMessageProcessDetails(msg), 201);
    })
    .patch("/messages/:messageId", zJson(MessagePatchSchema), async (c) => {
      const msg = chat.getMessage(c.req.param("messageId"));
      if (!msg) throw new HttpError(404, "message_not_found");
      requireOrgMember(c.get("user").id, msg.orgId);
      if (msg.senderType !== "user" || msg.senderId !== c.get("user").id) {
        throw new HttpError(403, "forbidden");
      }
      const trimmed = c.req.valid("json").body.trim();
      if (!trimmed && msg.attachments.length === 0) {
        throw new HttpError(400, "Message body cannot be empty");
      }
      orchestrator.assertMessageMutable(msg.id, "edit");
      const updated = chat.updateMessage(msg.id, { body: trimmed });
      orchestrator.syncQueuedMessage(msg.id, updated);
      await engine.events.emit("message.updated", {
        orgId: updated.orgId,
        conversationType: updated.conversationType,
        conversationId: updated.conversationId,
        message: updated,
      });
      return c.json(redactMessageProcessDetails(updated));
    })
    .delete("/messages/:messageId", async (c) => {
      const msg = chat.getMessage(c.req.param("messageId"));
      if (!msg) throw new HttpError(404, "message_not_found");
      const userId = c.get("user").id;
      requireOrgMember(userId, msg.orgId);
      const isAuthor = msg.senderType === "user" && msg.senderId === userId;
      if (!isAuthor && !auth.isOrgAdmin(userId, msg.orgId)) {
        throw new HttpError(403, "forbidden");
      }
      orchestrator.assertMessageMutable(msg.id, "delete");
      chat.deleteMessage(msg.id);
      orchestrator.syncQueuedMessage(msg.id);
      await engine.events.emit("message.deleted", {
        orgId: msg.orgId,
        conversationType: msg.conversationType,
        conversationId: msg.conversationId,
        messageId: msg.id,
      });
      return c.body(null, 204);
    })
    .get("/messages/:messageId/process-items/:index", (c) => {
      const msg = chat.getMessage(c.req.param("messageId"));
      if (!msg) throw new HttpError(404, "message_not_found");
      requireOrgMember(c.get("user").id, msg.orgId);
      const rawIdx = c.req.param("index").trim();
      if (!/^\d+$/.test(rawIdx)) {
        throw new HttpError(400, "Invalid process item index");
      }
      const index = Number.parseInt(rawIdx, 10);
      const detail = lookupMessageProcessItem(msg, index);
      if (!detail) throw new HttpError(404, "process_item_not_found");
      return c.json(detail);
    })
    .get("/attachments/:attachmentId/content", (c) => {
      const att = chat.getAttachment(c.req.param("attachmentId"));
      if (!att || !auth.isOrgMember(c.get("user").id, att.orgId)) {
        throw new HttpError(404, "attachment_not_found");
      }
      const resolvedPath = attachmentStorage.resolveConfinedPath(att.storagePath);
      if (!resolvedPath) {
        throw new HttpError(404, "attachment_content_not_found");
      }
      const forceDownload = c.req.query("download") === "1" || c.req.query("download") === "true";
      const safeInline =
        !forceDownload && att.kind !== "file" && isInlineSafeContentType(att.contentType);
      const dispositionType = safeInline ? "inline" : "attachment";
      const size = statSync(resolvedPath).size;
      const baseHeaders = {
        "Content-Type": att.contentType || "application/octet-stream",
        "Content-Disposition": formatContentDisposition(dispositionType, att.filename),
        "Accept-Ranges": "bytes",
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": "default-src 'none'; sandbox",
        "Cache-Control": "private, no-store",
      };

      const range = parseByteRange(c.req.header("range"), size);
      if (range === "invalid") {
        return new Response(null, {
          status: 416,
          headers: {
            "Content-Range": `bytes */${size}`,
            "Cache-Control": "private, no-store",
          },
        });
      }
      // Serving file.stream() on Bun 1.3.8–1.3.13 can end unrelated subprocess stdout
      // readers (oven-sh/bun#29792). Pass the file or slice directly to avoid that path.
      const file = Bun.file(resolvedPath);
      if (range) {
        return new Response(file.slice(range.start, range.end + 1), {
          status: 206,
          headers: {
            ...baseHeaders,
            "Content-Range": `bytes ${range.start}-${range.end}/${size}`,
            "Content-Length": String(range.end - range.start + 1),
          },
        });
      }

      return new Response(file, {
        status: 200,
        headers: {
          ...baseHeaders,
          "Content-Length": String(size),
        },
      });
    });
}
