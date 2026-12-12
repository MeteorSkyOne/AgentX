import { type Logger, PluginEngine } from "@agentx/core";
import { PluginRouterRegistry } from "@agentx/plugin-sdk";
import { IdPrefix, newId } from "@agentx/protocol";
import type { ServerWebSocket } from "bun";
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
  staticHandler?: (req: Request) => Promise<Response | null> | Response | null;
}

interface WsClientData {
  userId: string;
  tokenHash: string;
  orgIds: string[];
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

function extractEventScope(payload: unknown): {
  orgId?: string;
  conversationType?: string;
  conversationId?: string;
} {
  if (typeof payload !== "object" || payload === null) return {};
  const obj = payload as Record<string, unknown>;
  if (typeof obj.orgId === "string") {
    return {
      orgId: obj.orgId,
      conversationType: typeof obj.conversationType === "string" ? obj.conversationType : undefined,
      conversationId: typeof obj.conversationId === "string" ? obj.conversationId : undefined,
    };
  }
  const msg = obj.message as Record<string, unknown> | undefined;
  if (msg && typeof msg.orgId === "string") {
    return {
      orgId: msg.orgId,
      conversationType: typeof msg.conversationType === "string" ? msg.conversationType : undefined,
      conversationId: typeof msg.conversationId === "string" ? msg.conversationId : undefined,
    };
  }
  return {};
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
    staticHandler: options.staticHandler,
  });

  let activeServer: ReturnType<typeof Bun.serve> | undefined;
  let wsDisposers: Array<() => void> = [];
  let logoutDisposer: (() => void) | undefined;
  const socketsByToken = new Map<string, Set<ServerWebSocket<WsClientData>>>();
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
      const server = Bun.serve<WsClientData>({
        port,
        hostname,
        fetch(req, srv) {
          const url = new URL(req.url);
          if (url.pathname === "/api/ws") {
            const token =
              url.searchParams.get("token") ??
              req.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ??
              "";
            const session = auth.authenticateSession(token);
            if (!session) {
              return new Response(JSON.stringify({ error: "unauthorized" }), { status: 401 });
            }
            const orgIds = auth.listOrganizationsForUser(session.user.id).map((o) => o.id);
            if (
              srv.upgrade(req, {
                data: {
                  userId: session.user.id,
                  tokenHash: session.tokenHash,
                  orgIds,
                },
              })
            ) {
              return undefined;
            }
            return new Response("WebSocket upgrade failed", { status: 400 });
          }
          return httpApp.fetch(req);
        },
        websocket: {
          open(ws) {
            let bucket = socketsByToken.get(ws.data.tokenHash);
            if (!bucket) {
              bucket = new Set();
              socketsByToken.set(ws.data.tokenHash, bucket);
            }
            bucket.add(ws);
            for (const orgId of ws.data.orgIds) {
              ws.subscribe(`org:${orgId}`);
            }
          },
          close(ws) {
            const bucket = socketsByToken.get(ws.data.tokenHash);
            if (bucket) {
              bucket.delete(ws);
              if (bucket.size === 0) socketsByToken.delete(ws.data.tokenHash);
            }
          },
          message() {},
        },
      });

      logoutDisposer = auth.onLogout((tokenHash) => {
        const bucket = socketsByToken.get(tokenHash);
        if (!bucket) return;
        for (const ws of Array.from(bucket)) {
          for (const orgId of ws.data.orgIds) {
            try {
              ws.unsubscribe(`org:${orgId}`);
            } catch {
              // ignore
            }
          }
          try {
            ws.close(4001, "logged_out");
          } catch {
            // ignore
          }
        }
        socketsByToken.delete(tokenHash);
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
          const scope = extractEventScope(payload);
          if (!scope.orgId) return;
          const now = Date.now();
          const envelope = {
            id: newId(IdPrefix.event),
            type: evtName,
            orgId: scope.orgId,
            conversationType: scope.conversationType,
            conversationId: scope.conversationId,
            payload,
            createdAt: now,
            ts: now,
          };
          server.publish(`org:${scope.orgId}`, JSON.stringify(envelope));
        }),
      );

      activeServer = server;
      return server;
    },
    shutdown() {
      if (shutdownPromise) return shutdownPromise;
      shutdownPromise = (async () => {
        const totalDeadline = Date.now() + shutdownDrainTimeoutMs + 450;
        const remaining = () => Math.max(0, totalDeadline - Date.now());

        orchestrator.quiesce();
        const drained = await orchestrator.waitForIdle(shutdownDrainTimeoutMs);
        if (!drained) {
          await orchestrator.cancelAllRuns(Math.min(150, Math.max(20, remaining())));
          await orchestrator.waitForIdle(Math.min(150, Math.max(20, remaining())));
        }
        await Promise.race([
          engine.shutdownAll().catch(() => {}),
          Bun.sleep(Math.min(250, Math.max(50, remaining()))),
        ]);
        logoutDisposer?.();
        logoutDisposer = undefined;
        for (const dispose of wsDisposers) dispose();
        wsDisposers = [];
        for (const bucket of socketsByToken.values()) {
          for (const ws of bucket) {
            try {
              ws.close(1001, "shutdown");
            } catch {
              // ignore
            }
          }
        }
        socketsByToken.clear();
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
