import type { PluginEngine } from "@agentx/core";
import type { PluginRouterRegistry } from "@agentx/plugin-sdk";
import { ConversationTypeSchema, type User } from "@agentx/protocol";
import { Hono, type MiddlewareHandler } from "hono";
import {
  AgentCreateSchema,
  CancelBodySchema,
  ChannelCreateSchema,
  ChannelSettingsPatchSchema,
  extractBearerToken,
  HttpError,
  InputResponseSchema,
  LoginSchema,
  MembersUpdateSchema,
  MessageCreateSchema,
  MessageQuerySchema,
  mapKernelHttpError,
  ProjectCreateSchema,
  SetupSchema,
  sanitizeAgentForApi,
  ThreadCreateSchema,
  WorkspaceCreateSchema,
  zJson,
  zQuery,
} from "./http-helpers.ts";
import { createPluginManagementRoutes, createPluginWebEntryMiddleware } from "./http-plugins.ts";
import type { AuthService } from "./services/auth.ts";
import type { ChatService } from "./services/chat.ts";
import type { OrchestratorService } from "./services/orchestrator.ts";
import type { PluginManagerService } from "./services/plugin-manager.ts";
import type { CommandRegistry, RuntimeRegistry } from "./services/registries.ts";

export interface KernelHttpDeps {
  engine: PluginEngine;
  auth: AuthService;
  chat: ChatService;
  orchestrator: OrchestratorService;
  runtimes: RuntimeRegistry;
  commands: CommandRegistry;
  pluginRouters: PluginRouterRegistry;
  pluginManager: PluginManagerService;
  staticHandler?: (req: Request) => Promise<Response | null> | Response | null;
}

type KernelEnv = { Variables: { user: User } };

export function createKernelHttpApp(deps: KernelHttpDeps) {
  const {
    auth,
    chat,
    orchestrator,
    runtimes,
    commands,
    pluginRouters,
    pluginManager,
    staticHandler,
  } = deps;

  const requireOrgMember = (userId: string, orgId: string): void => {
    if (!auth.isOrgMember(userId, orgId)) {
      throw new HttpError(403, "forbidden");
    }
  };

  const validateMembersInOrg = (
    orgId: string,
    members: Array<{ agentId: string; runWorkspaceId?: string | null }>,
  ): void => {
    for (const m of members) {
      const agent = chat.getAgent(m.agentId);
      if (!agent || agent.orgId !== orgId) {
        throw new HttpError(400, `Invalid agent "${m.agentId}" for organization`);
      }
      if (m.runWorkspaceId) {
        const ws = chat.getWorkspace(m.runWorkspaceId);
        if (!ws || ws.orgId !== orgId) {
          throw new HttpError(400, `Invalid runWorkspaceId "${m.runWorkspaceId}" for organization`);
        }
      }
    }
  };

  const authMiddleware: MiddlewareHandler<KernelEnv> = async (c, next) => {
    const token = extractBearerToken(c.req.header("authorization"));
    const user = token ? auth.authenticate(token) : null;
    if (!user) {
      return c.json({ error: "unauthorized" }, 401);
    }
    c.set("user", user);
    await next();
  };

  const authRoutes = new Hono<KernelEnv>()
    .get("/status", (c) => c.json(auth.getStatus()))
    .post("/setup", zJson(SetupSchema), async (c) => {
      const res = await auth.setupAdmin(c.req.valid("json"));
      return c.json(res, 200);
    })
    .post("/login", zJson(LoginSchema), async (c) => {
      const body = c.req.valid("json");
      const res = await auth.login(body.username, body.password);
      return c.json(res, 200);
    })
    .post("/logout", (c) => {
      const token = extractBearerToken(c.req.header("authorization"));
      if (token) auth.logout(token);
      return c.json({ ok: true });
    });

  const authed = new Hono<KernelEnv>()
    .use("*", authMiddleware)
    .get("/me", (c) => c.json({ user: c.get("user") }))
    .get("/orgs", (c) => c.json(auth.listOrganizationsForUser(c.get("user").id)))
    .get("/orgs/:orgId/workspaces", (c) => {
      const orgId = c.req.param("orgId");
      requireOrgMember(c.get("user").id, orgId);
      return c.json(chat.listWorkspaces(orgId));
    })
    .post("/orgs/:orgId/workspaces", zJson(WorkspaceCreateSchema), (c) => {
      const orgId = c.req.param("orgId");
      requireOrgMember(c.get("user").id, orgId);
      const body = c.req.valid("json");
      const ws = chat.createWorkspace({
        orgId,
        name: body.name,
        path: body.path,
        type: body.type,
        createdBy: c.get("user").id,
      });
      return c.json(ws, 201);
    })
    .get("/orgs/:orgId/projects", (c) => {
      const orgId = c.req.param("orgId");
      requireOrgMember(c.get("user").id, orgId);
      return c.json(chat.listProjects(orgId));
    })
    .post("/orgs/:orgId/projects", zJson(ProjectCreateSchema), (c) => {
      const orgId = c.req.param("orgId");
      requireOrgMember(c.get("user").id, orgId);
      const body = c.req.valid("json");
      const ws = chat.getWorkspace(body.workspaceId);
      if (!ws || ws.orgId !== orgId) {
        throw new HttpError(400, "Invalid workspaceId for organization");
      }
      const prj = chat.createProject({
        orgId,
        name: body.name,
        workspaceId: body.workspaceId,
        createdBy: c.get("user").id,
      });
      return c.json(prj, 201);
    })
    .get("/orgs/:orgId/agents", (c) => {
      const orgId = c.req.param("orgId");
      requireOrgMember(c.get("user").id, orgId);
      return c.json(chat.listAgents(orgId).map(sanitizeAgentForApi));
    })
    .post("/orgs/:orgId/agents", zJson(AgentCreateSchema), (c) => {
      const orgId = c.req.param("orgId");
      requireOrgMember(c.get("user").id, orgId);
      const body = c.req.valid("json");
      const cfgWs = chat.getWorkspace(body.configWorkspaceId);
      if (!cfgWs || cfgWs.orgId !== orgId) {
        throw new HttpError(400, "Invalid configWorkspaceId for organization");
      }
      if (body.defaultWorkspaceId) {
        const defWs = chat.getWorkspace(body.defaultWorkspaceId);
        if (!defWs || defWs.orgId !== orgId) {
          throw new HttpError(400, "Invalid defaultWorkspaceId for organization");
        }
      }
      const agent = chat.createAgent({ orgId, ...body });
      return c.json(sanitizeAgentForApi(agent), 201);
    })
    .get("/projects/:projectId/channels", (c) => {
      const project = chat.getProject(c.req.param("projectId"));
      if (!project) throw new HttpError(404, "project_not_found");
      requireOrgMember(c.get("user").id, project.orgId);
      return c.json(chat.listChannels(project.id));
    })
    .post("/projects/:projectId/channels", zJson(ChannelCreateSchema), (c) => {
      const project = chat.getProject(c.req.param("projectId"));
      if (!project) throw new HttpError(404, "project_not_found");
      requireOrgMember(c.get("user").id, project.orgId);
      const body = c.req.valid("json");
      const ch = chat.createChannel({
        orgId: project.orgId,
        projectId: project.id,
        type: body.type,
        name: body.name,
      });
      return c.json(ch, 201);
    })
    .get("/channels/:channelId/threads", (c) => {
      const channel = chat.getChannel(c.req.param("channelId"));
      if (!channel) throw new HttpError(404, "channel_not_found");
      requireOrgMember(c.get("user").id, channel.orgId);
      return c.json(chat.listThreads(channel.id));
    })
    .post("/channels/:channelId/threads", zJson(ThreadCreateSchema), (c) => {
      const channel = chat.getChannel(c.req.param("channelId"));
      if (!channel) throw new HttpError(404, "channel_not_found");
      requireOrgMember(c.get("user").id, channel.orgId);
      const body = c.req.valid("json");
      const thr = chat.createThread({
        orgId: channel.orgId,
        projectId: channel.projectId,
        channelId: channel.id,
        title: body.title,
        createdBy: c.get("user").id,
      });
      return c.json(thr, 201);
    })
    .patch("/channels/:channelId/settings", zJson(ChannelSettingsPatchSchema), (c) => {
      const channel = chat.getChannel(c.req.param("channelId"));
      if (!channel) throw new HttpError(404, "channel_not_found");
      requireOrgMember(c.get("user").id, channel.orgId);
      const body = c.req.valid("json");
      return c.json(chat.updateChannelSettings(channel.id, body));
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
    .put("/threads/:threadId/members", zJson(MembersUpdateSchema), (c) => {
      const thread = chat.getThread(c.req.param("threadId"));
      if (!thread) throw new HttpError(404, "thread_not_found");
      requireOrgMember(c.get("user").id, thread.orgId);
      const body = c.req.valid("json");
      validateMembersInOrg(thread.orgId, body.members);
      chat.setConversationMembers("thread", thread.id, body.members);
      return c.json({ ok: true });
    })
    .get("/conversations/:type/:id/messages", zQuery(MessageQuerySchema), (c) => {
      const type = ConversationTypeSchema.parse(c.req.param("type"));
      const convId = c.req.param("id");
      const orgId = chat.resolveConversationOrgId(type, convId);
      if (!orgId) throw new HttpError(404, "conversation_not_found");
      requireOrgMember(c.get("user").id, orgId);
      const q = c.req.valid("query");
      return c.json(chat.listMessages(type, convId, { limit: q.limit, before: q.before }));
    })
    .post("/conversations/:type/:id/messages", zJson(MessageCreateSchema), async (c) => {
      const type = ConversationTypeSchema.parse(c.req.param("type"));
      const convId = c.req.param("id");
      const orgId = chat.resolveConversationOrgId(type, convId);
      if (!orgId) throw new HttpError(404, "conversation_not_found");
      requireOrgMember(c.get("user").id, orgId);
      const body = c.req.valid("json");
      const msg = await orchestrator.sendMessage({
        orgId,
        conversationType: type,
        conversationId: convId,
        senderId: c.get("user").id,
        body: body.body,
        replyToId: body.replyToId,
      });
      return c.json(msg, 201);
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
      const queueId = c.req.param("queueId");
      const orgId = chat.resolveConversationOrgId(type, convId);
      if (!orgId) throw new HttpError(404, "conversation_not_found");
      requireOrgMember(c.get("user").id, orgId);
      await orchestrator.steerQueuedPrompt(type, convId, queueId);
      return c.json({ ok: true });
    })
    .delete("/conversations/:type/:id/queue/:queueId", async (c) => {
      const type = ConversationTypeSchema.parse(c.req.param("type"));
      const convId = c.req.param("id");
      const queueId = c.req.param("queueId");
      const orgId = chat.resolveConversationOrgId(type, convId);
      if (!orgId) throw new HttpError(404, "conversation_not_found");
      requireOrgMember(c.get("user").id, orgId);
      await orchestrator.deleteQueuedPrompt(type, convId, queueId);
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
      const agentId = c.req.param("agentId");
      const taskId = c.req.param("taskId");
      const orgId = chat.resolveConversationOrgId(type, convId);
      if (!orgId) throw new HttpError(404, "conversation_not_found");
      requireOrgMember(c.get("user").id, orgId);
      const output = await orchestrator.readBackgroundTaskOutput(type, convId, agentId, taskId);
      return c.json(output);
    })
    .post("/conversations/:type/:id/background-tasks/:agentId/:taskId/stop", async (c) => {
      const type = ConversationTypeSchema.parse(c.req.param("type"));
      const convId = c.req.param("id");
      const agentId = c.req.param("agentId");
      const taskId = c.req.param("taskId");
      const orgId = chat.resolveConversationOrgId(type, convId);
      if (!orgId) throw new HttpError(404, "conversation_not_found");
      requireOrgMember(c.get("user").id, orgId);
      await orchestrator.stopBackgroundTask(type, convId, agentId, taskId);
      return c.json({ ok: true });
    })
    .post("/conversations/:type/:id/cancel", zJson(CancelBodySchema), async (c) => {
      const type = ConversationTypeSchema.parse(c.req.param("type"));
      const convId = c.req.param("id");
      const orgId = chat.resolveConversationOrgId(type, convId);
      if (!orgId) throw new HttpError(404, "conversation_not_found");
      requireOrgMember(c.get("user").id, orgId);
      const body = c.req.valid("json");
      const canceled = await orchestrator.cancelRun(type, convId, body.agentId);
      return c.json({ canceled });
    })
    .get("/commands", (c) => c.json(commands.list()))
    .get("/runtimes", (c) => c.json(runtimes.list()))
    .route("/plugins", createPluginManagementRoutes({ auth, chat, pluginManager }));

  const app = new Hono()
    .get("/healthz", (c) => c.json({ status: "ok", version: "2.0.0" }))
    .route("/api/core/auth", authRoutes)
    .route("/api/core", authed)
    .use(
      "/api/plugins/*",
      createPluginWebEntryMiddleware(pluginManager, authMiddleware as MiddlewareHandler),
    )
    .route("/api/plugins", pluginRouters.createDispatcher(authMiddleware as MiddlewareHandler));

  if (staticHandler) {
    app.get("*", async (c) => {
      if (c.req.path.startsWith("/api/")) {
        return c.json({ error: "not_found" }, 404);
      }
      const res = await staticHandler(c.req.raw);
      if (res) return res;
      return c.notFound();
    });
  }

  app.onError((err, c) => {
    const mapped = mapKernelHttpError(err);
    return c.json(mapped.body, mapped.status);
  });

  return app;
}

export type KernelApiRoutes = ReturnType<typeof createKernelHttpApp>;
