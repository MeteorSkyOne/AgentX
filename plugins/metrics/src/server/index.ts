import { definePlugin } from "@agentx/plugin-sdk";
import { METRICS_PLUGIN_ID } from "../schema.ts";
import { MetricsCollector } from "./collector.ts";
import { METRICS_MIGRATIONS } from "./migrations.ts";
import { createMetricsRouter } from "./routes.ts";
import { MetricsStore } from "./store.ts";

export {
  type BuildRunMetricInput,
  buildRunMetricRecord,
  computeMetricCacheHitRate,
  computeMetricGenerationSeconds,
  computeMetricTpsSeconds,
  extractRuntimeUsage,
  normalizeMetricRow,
  normalizeProvider,
  serializeRawUsage,
} from "./calculator.ts";
export { MetricsCollector } from "./collector.ts";
export { metricsV1Migrator } from "./migrate-v1.ts";
export { METRICS_MIGRATIONS } from "./migrations.ts";
export { createMetricsRouter, MetricsError, type MetricsRoutes } from "./routes.ts";
export { MetricsStore } from "./store.ts";
export {
  isSubagentOnlyProcess,
  isTerminalToolProcessStatus,
  MIN_STREAM_GENERATION_WINDOW_MS,
  type TurnDeltaObservation,
  TurnTimer,
} from "./timer.ts";

export interface MetricsPluginOptions {
  now?: () => number;
}

export function createMetricsPlugin(options: MetricsPluginOptions = {}) {
  return definePlugin({
    manifest: {
      id: METRICS_PLUGIN_ID,
      name: "Agent Run Metrics",
      version: "2.0.0",
      description:
        "Event-driven Agent run metrics (TTFT, TPS, tokens, cache hit rate, cost) with SQLite persistence and typed Hono RPC",
      inject: { required: ["httpRouterRegistry", "chat", "auth", "db"], optional: [] },
      permissions: ["http:routes", "chat:read", "agents:read", "db:tables", "events:subscribe"],
      contributes: {
        uiSlots: ["nav.projectViews"],
      },
    },
    async setup(ctx) {
      const routers = ctx.service("httpRouterRegistry");
      const chat = ctx.service("chat");
      const auth = ctx.service("auth");
      const db = ctx.service("db");

      const sql = db.forPlugin(ctx.pluginId);
      sql.migrate(METRICS_MIGRATIONS);

      const store = new MetricsStore(sql, chat);
      const collector = new MetricsCollector({
        chat,
        store,
        logger: ctx.logger,
        now: options.now,
      });

      await ctx.effect(() => collector.attach(ctx));
      const routes = createMetricsRouter(chat, auth, store);
      await ctx.effect(() => routers.register(ctx.pluginId, routes));
    },
  });
}

export const metricsPlugin = createMetricsPlugin();

export default metricsPlugin;
