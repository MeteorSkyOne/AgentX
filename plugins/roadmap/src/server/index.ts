import { definePlugin } from "@agentx/plugin-sdk";
import { ROADMAP_PLUGIN_ID } from "../schema.ts";
import { ROADMAP_MIGRATIONS } from "./migrations.ts";
import { createRoadmapRouter } from "./routes.ts";
import { RoadmapStore } from "./store.ts";

export { roadmapV1Migrator } from "./migrate-v1.ts";
export { ROADMAP_MIGRATIONS } from "./migrations.ts";
export { createRoadmapRouter, type RoadmapRoutes } from "./routes.ts";
export { RoadmapStore } from "./store.ts";

export function createRoadmapPlugin() {
  return definePlugin({
    manifest: {
      id: ROADMAP_PLUGIN_ID,
      name: "Project Roadmap",
      version: "2.0.0",
      description: "Project roadmap stages & tasks with SQLite persistence and typed Hono RPC",
      inject: { required: ["httpRouterRegistry", "chat", "auth", "db"], optional: [] },
      permissions: ["http:routes", "chat:read", "db:tables"],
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
      sql.migrate(ROADMAP_MIGRATIONS);

      const store = new RoadmapStore(sql);
      const routes = createRoadmapRouter(chat, auth, store);
      await ctx.effect(() => routers.register(ctx.pluginId, routes));
    },
  });
}

export const roadmapPlugin = createRoadmapPlugin();

export default roadmapPlugin;
