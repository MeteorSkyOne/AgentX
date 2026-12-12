import { Database } from "bun:sqlite";
import type { ConfigReader, Logger, PluginDefinition } from "@agentx/core";
import { PluginEngine } from "@agentx/core";
import type { PluginConfigScope } from "@agentx/protocol";
import { Hono } from "hono";
import { PluginRouterRegistry } from "./http.ts";
import { SqlitePluginDatabase } from "./plugin-db.ts";

export interface TestHost {
  engine: PluginEngine;
  httpApp: Hono;
  routers: PluginRouterRegistry;
  db: SqlitePluginDatabase;
  logs: Array<{ level: string; message: string; meta?: Record<string, unknown> }>;
  setConfig(pluginId: string, config: Record<string, unknown>): void;
  register(plugin: PluginDefinition<unknown>): void;
  start(): ReturnType<PluginEngine["startAll"]>;
  request(path: string, init?: RequestInit): Promise<Response>;
  close(): Promise<void>;
}

/**
 * In-memory sandbox host for fast, isolated plugin unit & contract tests.
 * Validates plugin startup, dynamic HTTP routing, SQL migrations, hooks, events, and LIFO cleanup.
 */
export function createTestHost(): TestHost {
  const logs: TestHost["logs"] = [];
  const configs = new Map<string, Record<string, unknown>>();
  const sqlite = new Database(":memory:");
  sqlite.exec("PRAGMA foreign_keys = ON;");
  const db = new SqlitePluginDatabase(sqlite);

  const logger: Logger = {
    debug: (message, meta) => logs.push({ level: "debug", message, meta }),
    info: (message, meta) => logs.push({ level: "info", message, meta }),
    warn: (message, meta) => logs.push({ level: "warn", message, meta }),
    error: (message, meta) => logs.push({ level: "error", message, meta }),
  };

  const configReader: ConfigReader = {
    get: <T>(pluginId: string, _scope?: PluginConfigScope) => (configs.get(pluginId) ?? {}) as T,
  };

  const engine = new PluginEngine({ logger, configReader });
  const routers = new PluginRouterRegistry({
    isAcceptingWork: (pluginId) => engine.isAcceptingWork(pluginId),
  });
  const httpApp = new Hono();
  httpApp.route("/api/plugins", routers.createDispatcher());

  engine.provideHostService("httpRouterRegistry", routers);
  engine.provideHostService("db", db);

  return {
    engine,
    httpApp,
    routers,
    db,
    logs,
    setConfig(pluginId, config) {
      configs.set(pluginId, config);
    },
    register(plugin) {
      engine.register(plugin);
    },
    start() {
      return engine.startAll();
    },
    request(path, init) {
      return Promise.resolve(httpApp.request(path, init));
    },
    async close() {
      try {
        await engine.shutdownAll({ force: true });
      } finally {
        db.markClosed();
        try {
          sqlite.close();
        } catch {
          // ignore
        }
      }
    },
  };
}
