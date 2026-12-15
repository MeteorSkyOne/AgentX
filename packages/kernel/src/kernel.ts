import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { type Logger, PluginEngine } from "@agentx/core";
import {
  normalizePluginRouteKey,
  PluginRouterRegistry,
  SqlitePluginDatabase,
  type SystemRuntimeServiceContract,
} from "@agentx/plugin-sdk";
import { type KernelDatabase, openKernelDatabase } from "./db/database.ts";
import { createKernelHttpApp, type KernelApiRoutes } from "./http.ts";
import { AttachmentStorageService } from "./services/attachment-storage.ts";
import { AuthService } from "./services/auth.ts";
import { ChatService } from "./services/chat.ts";
import { OrchestratorService } from "./services/orchestrator.ts";
import { PluginManagerService } from "./services/plugin-manager.ts";
import { CommandRegistry, McpRegistry, RuntimeRegistry } from "./services/registries.ts";
import { PluginStorageService } from "./services/storage.ts";
import { KernelWsHub, type WsClientData } from "./ws-hub.ts";

export interface KernelTlsOptions {
  cert: string;
  key: string;
}

export interface CreateKernelOptions {
  dbPath: string;
  dataDir?: string;
  attachmentsDir?: string;
  buildVersion?: string;
  setupToken?: string;
  logger?: Logger;
  shutdownDrainTimeoutMs?: number;
  shutdownPluginTimeoutMs?: number;
  steerTimeoutMs?: number;
  steerGraceAfterRunEndMs?: number;
  backgroundTurnReserveTimeoutMs?: number;
  backgroundTaskOpTimeoutMs?: number;
  maxConcurrentRuns?: number;
  runtimeCommands?: Record<string, string>;
  onRestartRequested?: () => Promise<boolean> | boolean;
  staticHandler?: (req: Request) => Promise<Response | null> | Response | null;
}

export interface AgentXKernel {
  readonly db: KernelDatabase;
  readonly engine: PluginEngine;
  readonly auth: AuthService;
  readonly chat: ChatService;
  readonly pluginDb: SqlitePluginDatabase;
  readonly storage: PluginStorageService;
  readonly attachmentStorage: AttachmentStorageService;
  readonly runtimes: RuntimeRegistry;
  readonly commands: CommandRegistry;
  readonly mcp: McpRegistry;
  readonly orchestrator: OrchestratorService;
  readonly pluginRouters: PluginRouterRegistry;
  readonly pluginManager: PluginManagerService;
  readonly systemRuntime: SystemRuntimeServiceContract;
  readonly httpApp: KernelApiRoutes;
  start(): ReturnType<PluginEngine["startAll"]>;
  listen(port: number, hostname?: string, tls?: KernelTlsOptions): ReturnType<typeof Bun.serve>;
  shutdown(): Promise<void>;
}

function resolveDefaultDataDir(dbPath: string): string {
  if (dbPath !== ":memory:") return dirname(dbPath);
  return join(tmpdir(), `agentx-mem-${process.pid}-${Date.now()}`);
}

export function createKernel(options: CreateKernelOptions): AgentXKernel {
  const dataDir = options.dataDir ?? resolveDefaultDataDir(options.dbPath);
  const attachmentsDir = options.attachmentsDir ?? join(dataDir, "attachments");
  const buildVersion = options.buildVersion ?? process.env.AGENTX_BUILD_VERSION ?? "2.0.0";

  const db = openKernelDatabase(options.dbPath);
  const pluginDb = new SqlitePluginDatabase(db.sqlite);
  const storage = new PluginStorageService(db);
  const attachmentStorage = new AttachmentStorageService(attachmentsDir);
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
    attachmentStorage,
    steerTimeoutMs: options.steerTimeoutMs,
    steerGraceAfterRunEndMs: options.steerGraceAfterRunEndMs,
    backgroundTurnReserveTimeoutMs: options.backgroundTurnReserveTimeoutMs,
    backgroundTaskOpTimeoutMs: options.backgroundTaskOpTimeoutMs,
  });
  const pluginRouters = new PluginRouterRegistry({
    isAcceptingWork: (pluginId) => {
      if (engine.isAcceptingWork(pluginId)) return true;
      const key = normalizePluginRouteKey(pluginId);
      return engine
        .listPlugins()
        .some((p) => normalizePluginRouteKey(p.id) === key && engine.isAcceptingWork(p.id));
    },
  });
  const pluginManager = new PluginManagerService({ db, engine, storage });

  const systemRuntime: SystemRuntimeServiceContract = {
    version: "2.0.0",
    buildVersion,
    dataDir,
    attachmentsDir,
    runtimeCommands: {
      claude: "claude",
      codex: "codex",
      pi: "pi",
      agy: "agy",
      ...(options.runtimeCommands ?? {}),
    },
    maxConcurrentRuns: options.maxConcurrentRuns ?? 4,
    async requestRestart() {
      if (!options.onRestartRequested) return false;
      return Boolean(await options.onRestartRequested());
    },
  };

  engine.provideHostService("auth", auth);
  engine.provideHostService("chat", chat);
  engine.provideHostService("db", pluginDb);
  engine.provideHostService("storage", storage);
  engine.provideHostService("runtimes", runtimes);
  engine.provideHostService("commands", commands);
  engine.provideHostService("mcp", mcp);
  engine.provideHostService("orchestrator", orchestrator);
  engine.provideHostService("httpRouterRegistry", pluginRouters);
  engine.provideHostService("systemRuntime", systemRuntime);

  const httpApp = createKernelHttpApp({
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
    dbPath: options.dbPath,
    buildVersion,
    staticHandler: options.staticHandler,
  });

  const wsHub = new KernelWsHub({ engine, auth, pluginRouters });
  let activeServer: ReturnType<typeof Bun.serve> | undefined;
  let shutdownPromise: Promise<void> | undefined;
  const shutdownDrainTimeoutMs = options.shutdownDrainTimeoutMs ?? 2_000;
  const shutdownPluginTimeoutMs = options.shutdownPluginTimeoutMs ?? 5_000;

  return {
    db,
    engine,
    auth,
    chat,
    pluginDb,
    storage,
    attachmentStorage,
    runtimes,
    commands,
    mcp,
    orchestrator,
    pluginRouters,
    pluginManager,
    systemRuntime,
    httpApp,
    start() {
      pluginManager.syncWithDatabase();
      const skipIds = pluginManager.getDisabledPluginIds();
      return engine.startAll({ skipIds });
    },
    listen(port: number, hostname = "127.0.0.1", tls?: KernelTlsOptions) {
      if (activeServer) {
        throw new Error("Kernel HTTP server is already listening");
      }
      wsHub.startSubscriptions();
      const server = Bun.serve<WsClientData>({
        port,
        hostname,
        ...(tls ? { tls } : {}),
        async fetch(req, srv) {
          const url = new URL(req.url);
          if (
            url.pathname === "/api/ws" ||
            (url.pathname.startsWith("/api/plugins/") &&
              req.headers.get("upgrade")?.toLowerCase() === "websocket")
          ) {
            const res = await wsHub.handleUpgrade(req, url, srv);
            if (res) return res;
            return undefined;
          }
          return httpApp.fetch(req);
        },
        websocket: {
          open: (ws) => wsHub.onOpen(ws),
          close: (ws, code, reason) => wsHub.onClose(ws, code, reason),
          message: (ws, msg) => wsHub.onMessage(ws, msg),
        },
      });

      activeServer = server;
      return server;
    },
    shutdown() {
      if (shutdownPromise) return shutdownPromise;
      shutdownPromise = (async () => {
        orchestrator.quiesce();
        let idle = await orchestrator.waitForIdle(shutdownDrainTimeoutMs);

        if (!idle) {
          await orchestrator.cancelAllRuns(150);
          idle = await orchestrator.waitForIdle(100);
        }

        const hadRuntimeShutdown = await runtimes.shutdownAll(1_000);
        if (!idle) {
          idle = await orchestrator.waitForIdle(hadRuntimeShutdown ? 300 : 150);
        }

        const forcePlugins = !idle;
        await engine
          .shutdownAll({
            force: forcePlugins,
            drainTimeoutMs: 250,
            disposeTimeoutMs: shutdownPluginTimeoutMs,
            totalTimeoutMs: shutdownPluginTimeoutMs,
          })
          .catch(() => {});

        if (!idle) {
          await orchestrator.waitForIdle(100);
        }

        orchestrator.markDatabaseClosed();
        storage.markClosed();
        pluginDb.markClosed();
        wsHub.shutdown();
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
