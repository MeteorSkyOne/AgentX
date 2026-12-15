import { definePlugin } from "@agentx/plugin-sdk";
import { WORKSPACE_FILES_PLUGIN_ID } from "../schema.ts";
import { ActiveOperationsTracker } from "./git.ts";
import { createWorkspaceFilesRouter } from "./routes.ts";

export { createWorkspaceFilesRouter, type WorkspaceFilesRoutes } from "./routes.ts";

export interface WorkspaceFilesPluginOptions {
  preferRipgrep?: boolean;
  rgPath?: string | null;
}

export function createWorkspaceFilesPlugin(options: WorkspaceFilesPluginOptions = {}) {
  return definePlugin({
    manifest: {
      id: WORKSPACE_FILES_PLUGIN_ID,
      name: "Workspace Files & Git",
      version: "2.0.0",
      description: "Workspace file explorer, editor, search, and Git status/diff/history plugin",
      inject: { required: ["httpRouterRegistry", "chat", "auth"], optional: [] },
      permissions: ["http:routes", "chat:read", "workspace:read", "workspace:write"],
      contributes: {
        uiSlots: [
          "nav.projectViews",
          "shell.overlays",
          "conversation.headerActions",
          "shell.commandPalette",
        ],
      },
    },
    async setup(ctx) {
      const routers = ctx.service("httpRouterRegistry");
      const chat = ctx.service("chat");
      const auth = ctx.service("auth");
      const tracker = new ActiveOperationsTracker();

      ctx.onQuiesce(() => {
        tracker.quiesce();
      });
      ctx.onDrain(async () => {
        await tracker.drain();
      });

      const routes = createWorkspaceFilesRouter(chat, auth, tracker, options);
      await ctx.effect(() => routers.register(ctx.pluginId, routes));
    },
  });
}

export const workspaceFilesPlugin = createWorkspaceFilesPlugin();

export default workspaceFilesPlugin;
