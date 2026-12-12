import { type Logger, PluginEngine } from "@agentx/core";
import { PluginRouterRegistry } from "@agentx/plugin-sdk";
import { type KernelDatabase, openKernelDatabase } from "./db/database.ts";
import { createKernelHttpApp, type KernelApiRoutes } from "./http.ts";
import { AuthService } from "./services/auth.ts";
import { ChatService } from "./services/chat.ts";
import { OrchestratorService } from "./services/orchestrator.ts";
import { CommandRegistry, McpRegistry, RuntimeRegistry } from "./services/registries.ts";
import { PluginStorageService } from "./services/storage.ts";

export interface CreateKernelOptions {
  dbPath: string;
  setupToken?: string;
  logger?: Logger;
  shutdownDrainTimeoutMs?: number;
}

export interface AgentXKernel {
  readonly db: KernelDatabase;
  readonly engine: PluginEngine;
  readonly auth: AuthService;
  readonly chat: ChatService;
  readonly storage: PluginStorageService;
  readonly runtimes: RuntimeRegistry;
  readonly commands: CommandRegistry;
  readonly mcp: McpRegistry;
  readonly orchestrator: OrchestratorService;
  readonly pluginRouters: PluginRouterRegistry;
  readonly httpApp: KernelApiRoutes;
  start(): ReturnType<PluginEngine["startAll"]>;
  listen(port: number, hostname?: string): ReturnType<typeof Bun.serve>;
  shutdown(): Promise<void>;
}

export function createKernel(options: CreateKernelOptions): AgentXKernel {
  const db = openKernelDatabase(options.dbPath);
  const storage = new PluginStorageService(db);
  const engine = new PluginEngine({
    logger: options.logger,
    configReader: {
      get: <T>(pluginId: string, scope?: Parameters<PluginStorageService["getMergedConfig"]>[1]) =>
        storage.getMergedConfig(pluginId, scope) as T,
    },
  });

  const auth = new AuthService(db, { setupToken: options.setupToken });
  const chat = new ChatService(db);
  const runtimes = new RuntimeRegistry();
  const commands = new CommandRegistry();
  const mcp = new McpRegistry();
  const orchestrator = new OrchestratorService({ engine, chat, runtimes, commands });
  const pluginRouters = new PluginRouterRegistry({
    isAcceptingWork: (pluginId) => engine.isAcceptingWork(pluginId),
  });

  // Expose stable core services to plugins via `ctx.service(...)`
  engine.provideHostService("auth", auth);
  engine.provideHostService("chat", chat);
  engine.provideHostService("storage", storage);
  engine.provideHostService("runtimes", runtimes);
  engine.provideHostService("commands", commands);
  engine.provideHostService("mcp", mcp);
  engine.provideHostService("orchestrator", orchestrator);
  engine.provideHostService("httpRouterRegistry", pluginRouters);

  const httpApp = createKernelHttpApp({
    engine,
    auth,
    chat,
    orchestrator,
    runtimes,
    commands,
    pluginRouters,
  });

  let activeServer: ReturnType<typeof Bun.serve> | undefined;
  let wsDisposers: Array<() => void> = [];
  let shutdownPromise: Promise<void> | undefined;
  const shutdownDrainTimeoutMs = options.shutdownDrainTimeoutMs ?? 2_000;

  return {
    db,
    engine,
    auth,
    chat,
    storage,
    runtimes,
    commands,
    mcp,
    orchestrator,
    pluginRouters,
    httpApp,
    start() {
      return engine.startAll();
    },
    listen(port: number, hostname = "127.0.0.1") {
      if (activeServer) {
        throw new Error("Kernel HTTP server is already listening");
      }
      const server = Bun.serve<{ userId: string }>({
        port,
        hostname,
        fetch(req, srv) {
          const url = new URL(req.url);
          if (url.pathname === "/api/ws") {
            const token =
              url.searchParams.get("token") ??
              req.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ??
              "";
            const user = auth.authenticate(token);
            if (!user) {
              return new Response(JSON.stringify({ error: "unauthorized" }), { status: 401 });
            }
            if (srv.upgrade(req, { data: { userId: user.id } })) {
              return undefined;
            }
            return new Response("WebSocket upgrade failed", { status: 400 });
          }
          return httpApp.fetch(req);
        },
        websocket: {
          open(ws) {
            ws.subscribe("events");
          },
          message() {},
        },
      });

      const broadcastEvents = [
        "message.created",
        "message.updated",
        "message.deleted",
        "run.started",
        "run.delta",
        "run.progress",
        "run.completed",
        "run.canceled",
        "run.failed",
        "run.input_request",
        "queue.added",
        "queue.removed",
        "plugin.state_changed",
        "plugin.custom",
      ];
      wsDisposers = broadcastEvents.map((evtName) =>
        engine.events.subscribe(evtName, "__ws_hub__", (payload) => {
          server.publish("events", JSON.stringify({ type: evtName, payload, ts: Date.now() }));
        }),
      );

      activeServer = server;
      return server;
    },
    shutdown() {
      if (shutdownPromise) return shutdownPromise;
      shutdownPromise = (async () => {
        // 1. Quiesce: stop accepting new runs while keeping HTTP/WS open for in-flight answers/cancels.
        orchestrator.quiesce();
        // 2. Bounded drain wait for active runs to finish naturally.
        const drained = await orchestrator.waitForIdle(shutdownDrainTimeoutMs);
        // 3. Actively cancel remaining runs if drain window elapsed.
        if (!drained) {
          await orchestrator.cancelAllRuns();
          await orchestrator.waitForIdle(500);
        }
        // 4. Shutdown runtimes and plugins in reverse dependency order.
        await engine.shutdownAll();
        // 5. Close WebSocket listeners, HTTP server, and SQLite.
        for (const dispose of wsDisposers) dispose();
        wsDisposers = [];
        if (activeServer) {
          activeServer.stop(true);
          activeServer = undefined;
        }
        db.close();
      })();
      return shutdownPromise;
    },
  };
}
