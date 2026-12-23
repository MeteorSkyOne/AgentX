import type { PluginEngine } from "@agentx/core";
import type { PluginRouterRegistry } from "@agentx/plugin-sdk";
import { Hono, type MiddlewareHandler } from "hono";
import { createAdminRoutes } from "./http-admin.ts";
import { createConversationRoutes } from "./http-conversations.ts";
import {
  extractBearerToken,
  type KernelEnv,
  LoginSchema,
  mapKernelHttpError,
  SetupSchema,
  zJson,
} from "./http-helpers.ts";
import { createMessageRoutes } from "./http-messages.ts";
import { createPluginManagementRoutes, createPluginWebEntryMiddleware } from "./http-plugins.ts";
import type { AttachmentStorageService } from "./services/attachment-storage.ts";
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
  attachmentStorage: AttachmentStorageService;
  dataDir: string;
  dbPath: string;
  version: string;
  buildVersion: string;
  staticHandler?: (req: Request) => Promise<Response | null> | Response | null;
}

export function createKernelHttpApp(deps: KernelHttpDeps) {
  const {
    engine,
    auth,
    chat,
    orchestrator,
    runtimes,
    commands,
    pluginRouters,
    pluginManager,
    attachmentStorage,
    dataDir,
    dbPath,
    version,
    buildVersion,
    staticHandler,
  } = deps;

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
    .route("/", createAdminRoutes({ auth, chat, runtimes }))
    .route(
      "/",
      createConversationRoutes({
        auth,
        chat,
        orchestrator,
        runtimes,
        commands,
        attachmentStorage,
        dataDir,
        dbPath,
      }),
    )
    .route(
      "/",
      createMessageRoutes({
        engine,
        auth,
        chat,
        orchestrator,
        attachmentStorage,
      }),
    )
    .get("/commands", (c) => c.json(commands.list()))
    .get("/runtimes", (c) => c.json(runtimes.list()))
    .route("/plugins", createPluginManagementRoutes({ auth, chat, pluginManager }));

  const app = new Hono()
    .get("/healthz", (c) => c.json({ status: "ok", version, buildVersion }))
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
