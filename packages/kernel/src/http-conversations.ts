import {
  type ConversationSkill,
  ConversationTypeSchema,
  IdPrefix,
  type Message,
  newId,
  UserPreferencesSchema,
} from "@agentx/protocol";
import { Hono } from "hono";
import {
  CancelBodySchema,
  createAccessGuards,
  formatContentDisposition,
  HttpError,
  InputResponseSchema,
  isMultipartContentType,
  type KernelEnv,
  MembersUpdateSchema,
  ProjectSearchQuerySchema,
  parseMultipartFiles,
  RetryBodySchema,
  SubagentStopSchema,
  sanitizeAgentForApi,
  ThreadCreateSchema,
  validateUploadedFiles,
  zJson,
  zJsonOrMultipart,
  zQuery,
} from "./http-helpers.ts";
import type {
  AttachmentStorageService,
  SavedAttachmentFile,
} from "./services/attachment-storage.ts";
import type { AuthService } from "./services/auth.ts";
import type { ChatService } from "./services/chat.ts";
import type { OrchestratorService } from "./services/orchestrator.ts";
import { discoverAgentSkills } from "./services/orchestrator-commands.ts";
import { isAgentEnabled, selectMentionedMembers } from "./services/orchestrator-helpers.ts";
import { redactMessageProcessDetails } from "./services/orchestrator-metadata.ts";
import type { CommandRegistry, RuntimeRegistry } from "./services/registries.ts";

export interface HttpConversationsDeps {
  auth: AuthService;
  chat: ChatService;
  orchestrator: OrchestratorService;
  runtimes: RuntimeRegistry;
  commands: CommandRegistry;
  attachmentStorage: AttachmentStorageService;
  dataDir: string;
  dbPath: string;
}

export function createConversationRoutes(deps: HttpConversationsDeps) {
  const { auth, chat, orchestrator, runtimes, commands, attachmentStorage } = deps;
  const { requireOrgMember, validateMembersInOrg } = createAccessGuards(auth, chat);

  return new Hono<KernelEnv>()
    .get("/me/preferences", (c) => c.json(chat.getUserPreferences(c.get("user").id)))
    .put("/me/preferences", zJson(UserPreferencesSchema.partial()), (c) => {
      const updated = chat.updateUserPreferences(c.get("user").id, c.req.valid("json"));
      return c.json(updated);
    })
    .get("/channels/:channelId/threads", (c) => {
      const channel = chat.getChannel(c.req.param("channelId"));
      if (!channel) throw new HttpError(404, "channel_not_found");
      requireOrgMember(c.get("user").id, channel.orgId);
      return c.json(chat.listThreads(channel.id));
    })
    .post("/channels/:channelId/threads", zJsonOrMultipart(ThreadCreateSchema), async (c) => {
      const channel = chat.getChannel(c.req.param("channelId"));
      if (!channel) throw new HttpError(404, "channel_not_found");
      requireOrgMember(c.get("user").id, channel.orgId);

      if (channel.type !== "forum") throw new HttpError(400, "forum_channel_required");
      let title = "";
      let bodyText = "";
      let uploadedFiles: Array<{ filename: string; contentType: string; data: Uint8Array }> = [];

      if (isMultipartContentType(c)) {
        const form = await c.req.formData();
        const parsed = ThreadCreateSchema.parse({
          title: form.get("title"),
          body: form.get("body") ?? form.get("initial_body") ?? undefined,
        });
        title = parsed.title;
        bodyText = parsed.body ?? "";
        uploadedFiles = await parseMultipartFiles(form);
        validateUploadedFiles(uploadedFiles);
      } else {
        const json = c.req.valid("json");
        title = json.title;
        bodyText = json.body ?? "";
      }

      const thr = chat.createThread({
        orgId: channel.orgId,
        projectId: channel.projectId,
        channelId: channel.id,
        title,
        createdBy: c.get("user").id,
      });

      const channelMembers = chat
        .resolveConversationMembers("channel", channel.id)
        .filter((m) => isAgentEnabled(m.agent));
      const mentionedMembers = selectMentionedMembers(channelMembers, bodyText);
      if (mentionedMembers.length > 0) {
        chat.setConversationMembers(
          "thread",
          thr.id,
          mentionedMembers.map((m) => ({
            agentId: m.agent.id,
            runWorkspaceId: null,
          })),
        );
      }

      let initialMessage: Message | undefined;
      if (bodyText || uploadedFiles.length > 0) {
        let attachmentsPersisted = false;
        const persistAttachments = (created: Message) => {
          if (attachmentsPersisted || uploadedFiles.length === 0) return;
          attachmentsPersisted = true;
          const saved: SavedAttachmentFile[] = [];
          try {
            for (const f of uploadedFiles) {
              saved.push(
                attachmentStorage.saveBuffer({
                  orgId: channel.orgId,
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
        try {
          initialMessage = await orchestrator.sendMessage({
            orgId: channel.orgId,
            conversationType: "thread",
            conversationId: thr.id,
            senderId: c.get("user").id,
            body: bodyText,
            hasAttachments: uploadedFiles.length > 0,
            beforeMessageEmit: persistAttachments,
            onMessageCreated: persistAttachments,
          });
        } catch (err) {
          chat.deleteThread(thr.id);
          throw err;
        }
      }

      return c.json(
        {
          ...thr,
          thread: thr,
          ...(initialMessage ? { message: redactMessageProcessDetails(initialMessage) } : {}),
        },
        201,
      );
    })
    .get("/channels/:channelId/members", (c) => {
      const channel = chat.getChannel(c.req.param("channelId"));
      if (!channel) throw new HttpError(404, "channel_not_found");
      requireOrgMember(c.get("user").id, channel.orgId);
      return c.json(
        chat.resolveConversationMembers("channel", channel.id).map((m) => ({
          agent: sanitizeAgentForApi(m.agent),
          runWorkspaceId: m.runWorkspaceId,
        })),
      );
    })
    .put("/channels/:channelId/members", zJson(MembersUpdateSchema), (c) => {
      const channel = chat.getChannel(c.req.param("channelId"));
      if (!channel) throw new HttpError(404, "channel_not_found");
      requireOrgMember(c.get("user").id, channel.orgId);
      const body = c.req.valid("json");
      validateMembersInOrg(channel.orgId, body.members);
      chat.setConversationMembers("channel", channel.id, body.members);
      return c.json({ ok: true });
    })
    .get("/threads/:threadId/members", (c) => {
      const thread = chat.getThread(c.req.param("threadId"));
      if (!thread) throw new HttpError(404, "thread_not_found");
      requireOrgMember(c.get("user").id, thread.orgId);
      return c.json(
        chat.resolveConversationMembers("thread", thread.id).map((m) => ({
          workspaceInherited: m.workspaceInherited,
          agent: sanitizeAgentForApi(m.agent),
          runWorkspaceId: m.runWorkspaceId,
        })),
      );
    })
    .put("/threads/:threadId/members", zJson(MembersUpdateSchema), (c) => {
      const thread = chat.getThread(c.req.param("threadId"));
      if (!thread) throw new HttpError(404, "thread_not_found");
      requireOrgMember(c.get("user").id, thread.orgId);
      const body = c.req.valid("json");
      if (body.members.length === 0) {
        throw new HttpError(400, "Thread requires at least one agent member");
      }
      validateMembersInOrg(thread.orgId, body.members);
      const channelMemberIds = new Set(
        chat.resolveConversationMembers("channel", thread.channelId).map((m) => m.agent.id),
      );
      const deduped = new Map<string, { agentId: string; runWorkspaceId?: string | null }>();
      for (const m of body.members) {
        if (!channelMemberIds.has(m.agentId)) {
          throw new HttpError(400, `Agent "${m.agentId}" is not a member of the parent channel`);
        }
        deduped.set(m.agentId, m);
      }
      chat.setConversationMembers("thread", thread.id, Array.from(deduped.values()));
      return c.json({ ok: true });
    })
    .get("/threads/:threadId/export", (c) => {
      const thread = chat.getThread(c.req.param("threadId"));
      if (!thread) throw new HttpError(404, "thread_not_found");
      requireOrgMember(c.get("user").id, thread.orgId);
      const format = (c.req.query("format") || "markdown").toLowerCase();
      if (format === "json") {
        const exported = chat.exportThreadJson(thread.id);
        if (!exported) throw new HttpError(404, "thread_not_found");
        return new Response(JSON.stringify(exported.data, null, 2), {
          status: 200,
          headers: {
            "Content-Type": "application/json; charset=utf-8",
            "Content-Disposition": formatContentDisposition("attachment", exported.filename),
            "Cache-Control": "private, no-store",
          },
        });
      }
      if (format !== "markdown") {
        throw new HttpError(400, "Unsupported export format");
      }
      const includeProcess = c.req.query("process") === "1" || c.req.query("process") === "true";
      const exported = chat.exportThreadMarkdown(thread.id, { includeProcess });
      if (!exported) throw new HttpError(404, "thread_not_found");
      return new Response(exported.markdown, {
        status: 200,
        headers: {
          "Content-Type": "text/markdown; charset=utf-8",
          "Content-Disposition": formatContentDisposition("attachment", exported.filename),
          "Cache-Control": "private, no-store",
        },
      });
    })
    .get("/projects/:projectId/search", zQuery(ProjectSearchQuerySchema), (c) => {
      const project = chat.getProject(c.req.param("projectId"));
      if (!project) throw new HttpError(404, "project_not_found");
      requireOrgMember(c.get("user").id, project.orgId);
      const q = c.req.valid("query");
      const hits = chat.searchProject(project.id, q.q, q.limit ?? 30);
      return c.json({ hits });
    })
    .post("/conversations/:type/:id/retry", zJson(RetryBodySchema), async (c) => {
      const type = ConversationTypeSchema.parse(c.req.param("type"));
      const convId = c.req.param("id");
      const orgId = chat.resolveConversationOrgId(type, convId);
      if (!orgId) throw new HttpError(404, "conversation_not_found");
      requireOrgMember(c.get("user").id, orgId);
      const body = c.req.valid("json");
      const result = await orchestrator.retryRun(type, convId, body.messageId, body.agentId);
      return c.json(result);
    })
    .get("/conversations/:type/:id/context", (c) => {
      const type = ConversationTypeSchema.parse(c.req.param("type"));
      const convId = c.req.param("id");
      const orgId = chat.resolveConversationOrgId(type, convId);
      if (!orgId) throw new HttpError(404, "conversation_not_found");
      requireOrgMember(c.get("user").id, orgId);
      return c.json(chat.getConversationContext(type, convId));
    })
    .get("/conversations/:type/:id/skills", async (c) => {
      const type = ConversationTypeSchema.parse(c.req.param("type"));
      const convId = c.req.param("id");
      const orgId = chat.resolveConversationOrgId(type, convId);
      if (!orgId) throw new HttpError(404, "conversation_not_found");
      requireOrgMember(c.get("user").id, orgId);

      const merged = new Map<string, ConversationSkill>();
      for (const cmd of commands.list()) {
        merged.set(`cmd:${cmd.name}`, {
          name: cmd.name,
          description: cmd.description,
          source: "command",
        });
      }

      const members = chat.resolveConversationMembers(type, convId);
      for (const m of members) {
        if (!isAgentEnabled(m.agent)) continue;
        const agentSkills = await discoverAgentSkills({
          chat,
          runtimes,
          conversationType: type,
          conversationId: convId,
          member: m,
        });
        for (const sk of agentSkills) {
          const key = `skill:${m.agent.id}:${sk.name}`;
          if (merged.has(key)) continue;
          const { prompt: _prompt, filePath: _filePath, ...summary } = sk;
          merged.set(key, summary);
        }
      }

      return c.json(Array.from(merged.values()));
    })
    .post("/conversations/:type/:id/subagents/stop", zJson(SubagentStopSchema), async (c) => {
      const type = ConversationTypeSchema.parse(c.req.param("type"));
      const convId = c.req.param("id");
      const orgId = chat.resolveConversationOrgId(type, convId);
      if (!orgId) throw new HttpError(404, "conversation_not_found");
      requireOrgMember(c.get("user").id, orgId);
      const stopped = await orchestrator.stopSubagent(type, convId, c.req.valid("json"));
      return c.json({ stopped });
    })
    .get("/conversations/:type/:id/active-runs", (c) => {
      const type = ConversationTypeSchema.parse(c.req.param("type"));
      const convId = c.req.param("id");
      const orgId = chat.resolveConversationOrgId(type, convId);
      if (!orgId) throw new HttpError(404, "conversation_not_found");
      requireOrgMember(c.get("user").id, orgId);
      return c.json(orchestrator.listActiveRuns(type, convId));
    })
    .get("/conversations/:type/:id/queue", (c) => {
      const type = ConversationTypeSchema.parse(c.req.param("type"));
      const convId = c.req.param("id");
      const orgId = chat.resolveConversationOrgId(type, convId);
      if (!orgId) throw new HttpError(404, "conversation_not_found");
      requireOrgMember(c.get("user").id, orgId);
      return c.json(orchestrator.listQueuedPrompts(type, convId));
    })
    .post("/conversations/:type/:id/queue/:queueId/steer", async (c) => {
      const type = ConversationTypeSchema.parse(c.req.param("type"));
      const convId = c.req.param("id");
      const orgId = chat.resolveConversationOrgId(type, convId);
      if (!orgId) throw new HttpError(404, "conversation_not_found");
      requireOrgMember(c.get("user").id, orgId);
      await orchestrator.steerQueuedPrompt(type, convId, c.req.param("queueId"));
      return c.json({ ok: true });
    })
    .delete("/conversations/:type/:id/queue/:queueId", async (c) => {
      const type = ConversationTypeSchema.parse(c.req.param("type"));
      const convId = c.req.param("id");
      const orgId = chat.resolveConversationOrgId(type, convId);
      if (!orgId) throw new HttpError(404, "conversation_not_found");
      requireOrgMember(c.get("user").id, orgId);
      await orchestrator.deleteQueuedPrompt(type, convId, c.req.param("queueId"));
      return c.json({ ok: true });
    })
    .get("/conversations/:type/:id/input-requests", (c) => {
      const type = ConversationTypeSchema.parse(c.req.param("type"));
      const convId = c.req.param("id");
      const orgId = chat.resolveConversationOrgId(type, convId);
      if (!orgId) throw new HttpError(404, "conversation_not_found");
      requireOrgMember(c.get("user").id, orgId);
      return c.json(orchestrator.listPendingInputRequests(type, convId));
    })
    .post("/conversations/:type/:id/input-response", zJson(InputResponseSchema), async (c) => {
      const type = ConversationTypeSchema.parse(c.req.param("type"));
      const convId = c.req.param("id");
      const orgId = chat.resolveConversationOrgId(type, convId);
      if (!orgId) throw new HttpError(404, "conversation_not_found");
      requireOrgMember(c.get("user").id, orgId);
      const body = c.req.valid("json");
      await orchestrator.respondToInputRequest(type, convId, body.questionId, body.answer);
      return c.json({ ok: true });
    })
    .get("/conversations/:type/:id/background-tasks", (c) => {
      const type = ConversationTypeSchema.parse(c.req.param("type"));
      const convId = c.req.param("id");
      const orgId = chat.resolveConversationOrgId(type, convId);
      if (!orgId) throw new HttpError(404, "conversation_not_found");
      requireOrgMember(c.get("user").id, orgId);
      return c.json(orchestrator.listBackgroundTasks(type, convId));
    })
    .get("/conversations/:type/:id/background-tasks/:agentId/:taskId/output", async (c) => {
      const type = ConversationTypeSchema.parse(c.req.param("type"));
      const convId = c.req.param("id");
      const orgId = chat.resolveConversationOrgId(type, convId);
      if (!orgId) throw new HttpError(404, "conversation_not_found");
      requireOrgMember(c.get("user").id, orgId);
      return c.json(
        await orchestrator.readBackgroundTaskOutput(
          type,
          convId,
          c.req.param("agentId"),
          c.req.param("taskId"),
        ),
      );
    })
    .post("/conversations/:type/:id/background-tasks/:agentId/:taskId/stop", async (c) => {
      const type = ConversationTypeSchema.parse(c.req.param("type"));
      const convId = c.req.param("id");
      const orgId = chat.resolveConversationOrgId(type, convId);
      if (!orgId) throw new HttpError(404, "conversation_not_found");
      requireOrgMember(c.get("user").id, orgId);
      await orchestrator.stopBackgroundTask(
        type,
        convId,
        c.req.param("agentId"),
        c.req.param("taskId"),
      );
      return c.json({ ok: true });
    })
    .post("/conversations/:type/:id/cancel", zJson(CancelBodySchema), async (c) => {
      const type = ConversationTypeSchema.parse(c.req.param("type"));
      const convId = c.req.param("id");
      const orgId = chat.resolveConversationOrgId(type, convId);
      if (!orgId) throw new HttpError(404, "conversation_not_found");
      requireOrgMember(c.get("user").id, orgId);
      const canceled = await orchestrator.cancelRun(type, convId, c.req.valid("json").agentId);
      return c.json({ canceled });
    })
    .get("/mcp/setup", (c) => {
      const args = ["mcp"];
      if (deps.dbPath && deps.dbPath !== ":memory:") args.push("--db", deps.dbPath);
      if (deps.dataDir) args.push("--data-dir", deps.dataDir);
      return c.json({
        command: `agentx ${args.join(" ")}`,
        args,
        mcpServers: {
          agentx: {
            command: "agentx",
            args,
          },
        },
      });
    });
}
