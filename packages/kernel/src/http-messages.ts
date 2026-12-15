import { readFileSync } from "node:fs";
import type { PluginEngine } from "@agentx/core";
import { ConversationTypeSchema, IdPrefix, newId } from "@agentx/protocol";
import { Hono } from "hono";
import {
  createAccessGuards,
  HttpError,
  isMultipartContentType,
  type KernelEnv,
  MessageCreateSchema,
  MessagePatchSchema,
  MessageQuerySchema,
  parseMultipartFiles,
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

function sanitizeDispositionFilename(name: string): string {
  return name.replace(/["\\\r\n]/g, "_").slice(0, 128) || "attachment";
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
        bodyText = typeof rawBody === "string" ? rawBody : "";
        const rawReply = form.get("replyToId") ?? form.get("reply_to_message_id");
        replyToId = typeof rawReply === "string" && rawReply.trim() ? rawReply.trim() : null;
        uploadedFiles = await parseMultipartFiles(form);
        if (!bodyText.trim() && uploadedFiles.length === 0) {
          throw new HttpError(400, "empty_message");
        }
      } else {
        const json = c.req.valid("json");
        bodyText = json.body;
        replyToId = json.replyToId;
      }

      const msg = await orchestrator.sendMessage({
        orgId,
        conversationType: type,
        conversationId: convId,
        senderId: c.get("user").id,
        body: bodyText,
        replyToId,
        hasAttachments: uploadedFiles.length > 0,
        onMessageCreated: (created) => {
          if (uploadedFiles.length === 0) return;
          const saved: SavedAttachmentFile[] = uploadedFiles.map((f) =>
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
          const atts = chat.addMessageAttachments(saved);
          created.attachments.push(...atts);
        },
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
      const updated = chat.updateMessage(msg.id, { body: trimmed });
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
      const msgAttachments = chat.listMessageAttachments(msg.id);
      for (const att of msgAttachments) {
        attachmentStorage.deleteFile(att.storagePath);
      }
      chat.deleteMessage(msg.id);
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
      const safeInline = !forceDownload && isInlineSafeContentType(att.contentType);
      const dispositionType = safeInline ? "inline" : "attachment";
      const safeName = sanitizeDispositionFilename(att.filename);
      const bytes = readFileSync(resolvedPath);

      return new Response(bytes, {
        status: 200,
        headers: {
          "Content-Type": att.contentType || "application/octet-stream",
          "Content-Length": String(bytes.byteLength),
          "Content-Disposition": `${dispositionType}; filename="${safeName}"`,
          "X-Content-Type-Options": "nosniff",
          "Content-Security-Policy": "default-src 'none'; sandbox",
          "Cache-Control": "private, max-age=3600",
        },
      });
    });
}
