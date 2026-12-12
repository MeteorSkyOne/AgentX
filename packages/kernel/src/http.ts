import type { PluginEngine } from "@agentx/core";
import type { PluginRouterRegistry } from "@agentx/plugin-sdk";
import { ConversationTypeSchema, type User } from "@agentx/protocol";
import { Hono, type MiddlewareHandler } from "hono";
import { z } from "zod";
import type { AuthService } from "./services/auth.ts";
import type { ChatService } from "./services/chat.ts";
import type { OrchestratorService } from "./services/orchestrator.ts";
import type { CommandRegistry, RuntimeRegistry } from "./services/registries.ts";

export interface KernelHttpDeps {
  engine: PluginEngine;
  auth: AuthService;
  chat: ChatService;
  orchestrator: OrchestratorService;
  runtimes: RuntimeRegistry;
  commands: CommandRegistry;
  pluginRouters: PluginRouterRegistry;
}

type KernelEnv = { Variables: { user: User } };

function extractBearerToken(authHeader?: string): string | null {
  if (!authHeader) return null;
  const match = authHeader.match(/^Bearer\s+(.+)$/i);
  return match?.[1]?.trim() ?? null;
}

export function createKernelHttpApp(deps: KernelHttpDeps) {
  const { engine, auth, chat, orchestrator, runtimes, commands, pluginRouters } = deps;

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
    .post("/setup", async (c) => {
      const body = z
        .object({
          setupToken: z.string(),
          username: z.string(),
          displayName: z.string(),
          password: z.string(),
          orgName: z.string().optional(),
        })
        .parse(await c.req.json());
      const res = await auth.setupAdmin(body);
      return c.json(res, 200);
    })
    .post("/login", async (c) => {
      const body = z
        .object({ username: z.string(), password: z.string() })
        .parse(await c.req.json());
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
    .post("/orgs/:orgId/workspaces", async (c) => {
      const body = z
        .object({ name: z.string().min(1), path: z.string().min(1), type: z.string().optional() })
        .parse(await c.req.json());
      const ws = chat.createWorkspace({
        orgId: c.req.param("orgId"),
        name: body.name,
        path: body.path,
        type: body.type,
        createdBy: c.get("user").id,
      });
      return c.json(ws, 201);
    })
    .get("/orgs/:orgId/projects", (c) => c.json(chat.listProjects(c.req.param("orgId"))))
    .post("/orgs/:orgId/projects", async (c) => {
      const body = z
        .object({ name: z.string().min(1), workspaceId: z.string().min(1) })
        .parse(await c.req.json());
      const prj = chat.createProject({
        orgId: c.req.param("orgId"),
        name: body.name,
        workspaceId: body.workspaceId,
        createdBy: c.get("user").id,
      });
      return c.json(prj, 201);
    })
    .get("/orgs/:orgId/agents", (c) => c.json(chat.listAgents(c.req.param("orgId"))))
    .post("/orgs/:orgId/agents", async (c) => {
      const body = z
        .object({
          kind: z.string().min(1),
          name: z.string().min(1),
          handle: z.string().min(1),
          description: z.string().optional(),
          systemPrompt: z.string().optional(),
          systemPromptMode: z.enum(["append", "replace"]).optional(),
          model: z.string().optional(),
          effort: z.string().optional(),
          configWorkspaceId: z.string().min(1),
          defaultWorkspaceId: z.string().nullable().optional(),
        })
        .parse(await c.req.json());
      const agent = chat.createAgent({ orgId: c.req.param("orgId"), ...body });
      return c.json(agent, 201);
    })
    .get("/projects/:projectId/channels", (c) =>
      c.json(chat.listChannels(c.req.param("projectId"))),
    )
    .post("/projects/:projectId/channels", async (c) => {
      const body = z
        .object({ name: z.string().min(1), type: z.enum(["text", "forum"]).default("text") })
        .parse(await c.req.json());
      const projectId = c.req.param("projectId");
      const orgs = auth.listOrganizationsForUser(c.get("user").id);
      const orgId = orgs[0]?.id;
      if (!orgId) return c.json({ error: "organization_not_found" }, 404);
      const ch = chat.createChannel({ orgId, projectId, type: body.type, name: body.name });
      return c.json(ch, 201);
    })
    .get("/channels/:channelId/threads", (c) => c.json(chat.listThreads(c.req.param("channelId"))))
    .post("/channels/:channelId/threads", async (c) => {
      const body = z
        .object({ title: z.string().min(1), projectId: z.string().min(1) })
        .parse(await c.req.json());
      const orgId = auth.listOrganizationsForUser(c.get("user").id)[0]?.id;
      if (!orgId) return c.json({ error: "organization_not_found" }, 404);
      const thr = chat.createThread({
        orgId,
        projectId: body.projectId,
        channelId: c.req.param("channelId"),
        title: body.title,
        createdBy: c.get("user").id,
      });
      return c.json(thr, 201);
    })
    .put("/channels/:channelId/members", async (c) => {
      const body = z
        .object({
          members: z.array(
            z.object({ agentId: z.string(), runWorkspaceId: z.string().nullable().optional() }),
          ),
        })
        .parse(await c.req.json());
      chat.setConversationMembers("channel", c.req.param("channelId"), body.members);
      return c.json({ ok: true });
    })
    .put("/threads/:threadId/members", async (c) => {
      const body = z
        .object({
          members: z.array(
            z.object({ agentId: z.string(), runWorkspaceId: z.string().nullable().optional() }),
          ),
        })
        .parse(await c.req.json());
      chat.setConversationMembers("thread", c.req.param("threadId"), body.members);
      return c.json({ ok: true });
    })
    .get("/conversations/:type/:id/messages", (c) => {
      const type = ConversationTypeSchema.parse(c.req.param("type"));
      return c.json(chat.listMessages(type, c.req.param("id")));
    })
    .post("/conversations/:type/:id/messages", async (c) => {
      const type = ConversationTypeSchema.parse(c.req.param("type"));
      const body = z
        .object({ body: z.string().min(1), replyToId: z.string().nullable().optional() })
        .parse(await c.req.json());
      const orgId = auth.listOrganizationsForUser(c.get("user").id)[0]?.id;
      if (!orgId) return c.json({ error: "organization_not_found" }, 404);
      const msg = await orchestrator.sendMessage({
        orgId,
        conversationType: type,
        conversationId: c.req.param("id"),
        senderId: c.get("user").id,
        body: body.body,
        replyToId: body.replyToId,
      });
      return c.json(msg, 201);
    })
    .post("/conversations/:type/:id/input-response", async (c) => {
      const type = ConversationTypeSchema.parse(c.req.param("type"));
      const body = z
        .object({ questionId: z.string().min(1), answer: z.string() })
        .parse(await c.req.json());
      await orchestrator.respondToInputRequest(
        type,
        c.req.param("id"),
        body.questionId,
        body.answer,
      );
      return c.json({ ok: true });
    })
    .post("/conversations/:type/:id/cancel", async (c) => {
      const type = ConversationTypeSchema.parse(c.req.param("type"));
      const body = z
        .object({ agentId: z.string().optional() })
        .optional()
        .parse(await c.req.json().catch(() => undefined));
      const canceled = await orchestrator.cancelRun(type, c.req.param("id"), body?.agentId);
      return c.json({ canceled });
    })
    .get("/commands", (c) => c.json(commands.list()))
    .get("/runtimes", (c) => c.json(runtimes.list()))
    .get("/plugins", (c) => c.json(engine.listPlugins()));

  const app = new Hono()
    .get("/healthz", (c) => c.json({ status: "ok", version: "2.0.0" }))
    .route("/api/core/auth", authRoutes)
    .route("/api/core", authed)
    .route("/api/plugins", pluginRouters.createDispatcher(authMiddleware as MiddlewareHandler));

  app.onError((err, c) => {
    if (err instanceof z.ZodError) {
      return c.json({ error: "validation_error", issues: err.issues }, 400);
    }
    const message = err instanceof Error ? err.message : String(err);
    const status = message.toLowerCase().includes("invalid") ? 400 : 500;
    return c.json({ error: message }, status);
  });

  return app;
}

export type KernelApiRoutes = ReturnType<typeof createKernelHttpApp>;
