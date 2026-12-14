import { definePlugin } from "@agentx/plugin-sdk";
import { SCHEDULED_TASKS_PLUGIN_ID } from "../schema.ts";
import { SCHEDULED_TASKS_MIGRATIONS, SCHEDULED_TASKS_TABLE_PREFIX } from "./migrations.ts";
import { createScheduledTasksRouter } from "./routes.ts";
import { ScheduledTaskScheduler } from "./scheduler.ts";
import { ScheduledTaskStore } from "./store.ts";

export { SCHEDULED_TASKS_PLUGIN_ID } from "../schema.ts";
export { nextCronRunMs, normalizeTimezone, parseCronExpression, renderPostTitle } from "./cron.ts";
export { scheduledTasksV1Migrator } from "./migrate-v1.ts";
export { SCHEDULED_TASKS_MIGRATIONS, SCHEDULED_TASKS_TABLE_PREFIX } from "./migrations.ts";
export { createScheduledTasksRouter, type ScheduledTasksRoutes } from "./routes.ts";
export { ScheduledTaskScheduler } from "./scheduler.ts";
export { ScheduledTaskStore } from "./store.ts";

export interface ScheduledTasksPluginOptions {
  shellEnabled?: boolean;
  now?: () => number;
  shellKillGraceMs?: number;
  onSchedulerReady?: (scheduler: ScheduledTaskScheduler) => void;
}

function resolveDefaultShellEnabled(): boolean {
  const value = process.env.AGENTX_SCHEDULED_SHELL_ENABLED?.trim().toLowerCase();
  return value === "1" || value === "true" || value === "yes";
}

export function createScheduledTasksPlugin(options: ScheduledTasksPluginOptions = {}) {
  return definePlugin({
    manifest: {
      id: SCHEDULED_TASKS_PLUGIN_ID,
      name: "Scheduled Tasks",
      version: "2.0.0",
      description:
        "Cron-scheduled agent prompts, forum posts, and admin-scoped shell commands backed by SQLite",
      inject: {
        required: ["httpRouterRegistry", "db", "chat", "auth"],
        optional: ["orchestrator"],
      },
      permissions: [
        "http:routes",
        "chat:read",
        "chat:write",
        "agents:read",
        "orchestrator:run",
        "terminal:exec",
        "db:tables",
      ],
      contributes: {
        uiSlots: ["nav.projectViews"],
      },
    },
    async setup(ctx) {
      const db = ctx.service("db");
      const chat = ctx.service("chat");
      const auth = ctx.service("auth");
      const routers = ctx.service("httpRouterRegistry");
      const orchestrator = ctx.optionalService("orchestrator");
      const shellEnabled = options.shellEnabled ?? resolveDefaultShellEnabled();

      const sql = db.forPlugin(ctx.pluginId, {
        tablePrefix: SCHEDULED_TASKS_TABLE_PREFIX,
      });
      sql.migrate(SCHEDULED_TASKS_MIGRATIONS);

      const store = new ScheduledTaskStore(sql);
      const scheduler = new ScheduledTaskScheduler({
        store,
        chat,
        orchestrator,
        shellEnabled,
        now: options.now,
        shellKillGraceMs: options.shellKillGraceMs,
      });

      const app = createScheduledTasksRouter({
        chat,
        auth,
        store,
        scheduler,
        shellEnabled,
      });

      ctx.onQuiesce(() => {
        scheduler.quiesce();
      });
      ctx.onDrain(async () => {
        await scheduler.drain();
      });
      await ctx.effect(() => {
        scheduler.start();
        options.onSchedulerReady?.(scheduler);
        return () => {
          scheduler.disposeSync();
        };
      });
      await ctx.effect(() => routers.register(ctx.pluginId, app));
    },
  });
}

export const scheduledTasksPlugin = createScheduledTasksPlugin();
export default scheduledTasksPlugin;
