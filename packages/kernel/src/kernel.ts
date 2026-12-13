import { type Logger, PluginEngine } from "@agentx/core";
import { PluginRouterRegistry, SqlitePluginDatabase } from "@agentx/plugin-sdk";
import { IdPrefix, newId } from "@agentx/protocol";
import type { ServerWebSocket } from "bun";
import { type KernelDatabase, openKernelDatabase } from "./db/database.ts";
import { createKernelHttpApp, type KernelApiRoutes } from "./http.ts";
import { AuthService } from "./services/auth.ts";
import { ChatService } from "./services/chat.ts";
import { OrchestratorService } from "./services/orchestrator.ts";
import { PluginManagerService } from "./services/plugin-manager.ts";
import { CommandRegistry, McpRegistry, RuntimeRegistry } from "./services/registries.ts";
import { PluginStorageService } from "./services/storage.ts";

export interface CreateKernelOptions {
  dbPath: string;
  setupToken?: string;
  logger?: Logger;
  shutdownDrainTimeoutMs?: number;
  shutdownPluginTimeoutMs?: number;
  steerTimeoutMs?: number;
  steerGraceAfterRunEndMs?: number;
  backgroundTurnReserveTimeoutMs?: number;
  backgroundTaskOpTimeoutMs?: number;
  staticHandler?: (req: Request) => Promise<Response | null> | Response | null;
}

interface WsClientData {
  userId: string;
  tokenHash: string;
  expiresAt: number;
  orgIds: Set<string>;
}

const MAX_TIMEOUT_MS = 2_147_483_647;

export interface AgentXKernel {
  readonly db: KernelDatabase;
  readonly engine: PluginEngine;
  readonly auth: AuthService;
  readonly chat: ChatService;
  readonly pluginDb: SqlitePluginDatabase;
  readonly storage: PluginStorageService;
  readonly runtimes: RuntimeRegistry;
  readonly commands: CommandRegistry;
  readonly mcp: McpRegistry;
  readonly orchestrator: OrchestratorService;
  readonly pluginRouters: PluginRouterRegistry;
  readonly pluginManager: PluginManagerService;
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
  const pluginDb = new SqlitePluginDatabase(db.sqlite);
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
  const orchestrator = new OrchestratorService({
    engine,
    chat,
    runtimes,
    commands,
    steerTimeoutMs: options.steerTimeoutMs,
    steerGraceAfterRunEndMs: options.steerGraceAfterRunEndMs,
    backgroundTurnReserveTimeoutMs: options.backgroundTurnReserveTimeoutMs,
    backgroundTaskOpTimeoutMs: options.backgroundTaskOpTimeoutMs,
  });
  const pluginRouters = new PluginRouterRegistry({
    isAcceptingWork: (pluginId) => engine.isAcceptingWork(pluginId),
  });
  const pluginManager = new PluginManagerService({ db, engine, storage });

  // Expose stable core services to plugins via `ctx.service(...)`
  engine.provideHostService("auth", auth);
  engine.provideHostService("chat", chat);
  engine.provideHostService("db", pluginDb);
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
    pluginManager,
    staticHandler: options.staticHandler,
  });

  let activeServer: ReturnType<typeof Bun.serve> | undefined;
  let wsDisposers: Array<() => void> = [];
  let logoutDisposer: (() => void) | undefined;
  const socketsByToken = new Map<string, Set<ServerWebSocket<WsClientData>>>();
  const activeSockets = new Set<ServerWebSocket<WsClientData>>();
  const expiryTimers = new Map<ServerWebSocket<WsClientData>, ReturnType<typeof setTimeout>>();
  let shutdownPromise: Promise<void> | undefined;
  const shutdownDrainTimeoutMs = options.shutdownDrainTimeoutMs ?? 2_000;
  const shutdownPluginTimeoutMs = options.shutdownPluginTimeoutMs ?? 5_000;

  const untrackSocket = (ws: ServerWebSocket<WsClientData>) => {
    activeSockets.delete(ws);
    const timer = expiryTimers.get(ws);
    if (timer !== undefined) {
      clearTimeout(timer);
      expiryTimers.delete(ws);
    }
    const bucket = socketsByToken.get(ws.data.tokenHash);
    if (bucket) {
      bucket.delete(ws);
      if (bucket.size === 0) socketsByToken.delete(ws.data.tokenHash);
    }
  };

  const armExpiryTimer = (ws: ServerWebSocket<WsClientData>) => {
    const remaining = ws.data.expiresAt - Date.now();
    if (remaining <= 0) {
      untrackSocket(ws);
      try {
        ws.close(4002, "session_expired");
      } catch {
        // ignore
      }
      return;
    }
    const delay = Math.min(remaining, MAX_TIMEOUT_MS);
    const timer = setTimeout(() => {
      expiryTimers.delete(ws);
      if (!activeSockets.has(ws)) return;
      armExpiryTimer(ws);
    }, delay);
    timer.unref?.();
    expiryTimers.set(ws, timer);
  };

  return {
    db,
    engine,
    auth,
    chat,
    pluginDb,
    storage,
    runtimes,
    commands,
    mcp,
    orchestrator,
    pluginRouters,
    pluginManager,
    httpApp,
    start() {
      pluginManager.syncWithDatabase();
      const skipIds = pluginManager.getDisabledPluginIds();
      return engine.startAll({ skipIds });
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
            const orgIds = new Set(auth.listOrganizationsForUser(session.user.id).map((o) => o.id));
            if (
              srv.upgrade(req, {
                data: {
                  userId: session.user.id,
                  tokenHash: session.tokenHash,
                  expiresAt: session.expiresAt,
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
            activeSockets.add(ws);
            let bucket = socketsByToken.get(ws.data.tokenHash);
            if (!bucket) {
              bucket = new Set();
              socketsByToken.set(ws.data.tokenHash, bucket);
            }
            bucket.add(ws);
            armExpiryTimer(ws);
          },
          close(ws) {
            untrackSocket(ws);
          },
          message() {},
        },
      });

      logoutDisposer = auth.onLogout((tokenHash) => {
        const bucket = socketsByToken.get(tokenHash);
        if (!bucket) return;
        for (const ws of Array.from(bucket)) {
          untrackSocket(ws);
          try {
            ws.close(4001, "logged_out");
          } catch {
            // ignore
          }
        }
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
        "background_tasks.updated",
        "plugin.state_changed",
        "plugin.management_updated",
        "plugin.custom",
      ];
      wsDisposers = broadcastEvents.map((evtName) =>
        engine.events.subscribe(evtName, "__ws_hub__", (payload) => {
          if (evtName === "plugin.state_changed" || evtName === "plugin.management_updated") {
            const p = payload as { pluginId?: unknown; state?: unknown; enabled?: unknown } | null;
            if (!p || typeof p.pluginId !== "string" || typeof p.state !== "string") return;
            const now = Date.now();
            const wsPayload: Record<string, unknown> = { pluginId: p.pluginId, state: p.state };
            if (typeof p.enabled === "boolean") wsPayload.enabled = p.enabled;
            const serialized = JSON.stringify({
              id: newId(IdPrefix.event),
              type: evtName,
              payload: wsPayload,
              createdAt: now,
              ts: now,
            });
            for (const ws of Array.from(activeSockets)) {
              if (ws.data.expiresAt <= now) {
                untrackSocket(ws);
                try {
                  ws.close(4002, "session_expired");
                } catch {
                  // ignore
                }
                continue;
              }
              try {
                ws.send(serialized);
              } catch {
                untrackSocket(ws);
              }
            }
            return;
          }
          const scope = extractEventScope(payload);
          if (!scope.orgId) return;
          const now = Date.now();
          const serialized = JSON.stringify({
            id: newId(IdPrefix.event),
            type: evtName,
            orgId: scope.orgId,
            conversationType: scope.conversationType,
            conversationId: scope.conversationId,
            payload,
            createdAt: now,
            ts: now,
          });
          for (const ws of Array.from(activeSockets)) {
            if (!ws.data.orgIds.has(scope.orgId)) continue;
            const status = auth.checkActiveSessionOrg(ws.data.tokenHash, scope.orgId);
            if (status === "session_expired") {
              untrackSocket(ws);
              try {
                ws.close(4002, "session_expired");
              } catch {
                // ignore
              }
              continue;
            }
            if (status === "not_member") {
              ws.data.orgIds.delete(scope.orgId);
              continue;
            }
            try {
              ws.send(serialized);
            } catch {
              untrackSocket(ws);
            }
          }
        }),
      );

      activeServer = server;
      return server;
    },
    shutdown() {
      if (shutdownPromise) return shutdownPromise;
      shutdownPromise = (async () => {
        // 1. Quiesce new work and give active runs bounded drain window (HTTP/WS still open).
        orchestrator.quiesce();
        let idle = await orchestrator.waitForIdle(shutdownDrainTimeoutMs);

        // 2. If runs remain after drain window, cancel & attempt brief graceful unwind.
        if (!idle) {
          await orchestrator.cancelAllRuns(150);
          idle = await orchestrator.waitForIdle(100);
        }

        // 3. Reclaim all Runtime providers in parallel BEFORE serial business plugin cleanup.
        const hadRuntimeShutdown = await runtimes.shutdownAll(1_000);
        if (!idle) {
          idle = await orchestrator.waitForIdle(hadRuntimeShutdown ? 300 : 150);
        }

        // 4. Shut down all plugins with unified deadline budget, awaited BEFORE closing SQLite.
        const forcePlugins = !idle;
        await engine
          .shutdownAll({
            force: forcePlugins,
            drainTimeoutMs: 250,
            disposeTimeoutMs: shutdownPluginTimeoutMs,
            totalTimeoutMs: shutdownPluginTimeoutMs,
          })
          .catch(() => {});

        // 5. Final brief unwind if a plugin disposer closed a custom runtime session.
        if (!idle) {
          await orchestrator.waitForIdle(100);
        }

        // 6. Seal late DB writes, close WS/HTTP, then close SQLite.
        orchestrator.markDatabaseClosed();
        storage.markClosed();
        pluginDb.markClosed();
        logoutDisposer?.();
        logoutDisposer = undefined;
        for (const dispose of wsDisposers) dispose();
        wsDisposers = [];
        for (const ws of Array.from(activeSockets)) {
          untrackSocket(ws);
          try {
            ws.close(1001, "shutdown");
          } catch {
            // ignore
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
