import { definePlugin } from "@agentx/plugin-sdk";
import { TERMINAL_PLUGIN_ID } from "../schema.ts";
import { TerminalManager, type TerminalManagerOptions } from "./manager.ts";
import { createTerminalRouter } from "./routes.ts";
import { createTerminalWsHandler } from "./ws.ts";

export { createTerminalRouter, type TerminalRoutes } from "./routes.ts";

export function createTerminalPlugin(options: TerminalManagerOptions = {}) {
  return definePlugin({
    manifest: {
      id: TERMINAL_PLUGIN_ID,
      name: "Workspace Terminal",
      version: "2.0.0",
      description: "Interactive Bun native PTY workspace terminal plugin with WS & SSE replay",
      inject: { required: ["httpRouterRegistry", "chat", "auth"], optional: [] },
      permissions: ["http:routes", "chat:read", "workspace:read", "terminal:exec"],
      contributes: {
        uiSlots: ["nav.projectViews", "shell.bottomDocks", "conversation.headerActions"],
      },
    },
    async setup(ctx) {
      const routers = ctx.service("httpRouterRegistry");
      const chat = ctx.service("chat");
      const auth = ctx.service("auth");
      const manager = new TerminalManager(options);

      ctx.onQuiesce(() => {
        manager.quiesce();
      });
      ctx.onDrain(async () => {
        await manager.drain();
      });

      const routes = createTerminalRouter(chat, auth, manager);
      const wsHandler = createTerminalWsHandler(chat, auth, manager);
      await ctx.effect(() => () => {
        manager.disposeSync();
      });
      await ctx.effect(() => routers.registerWebSocket(ctx.pluginId, "/sessions", wsHandler));
      await ctx.effect(() => routers.register(ctx.pluginId, routes));
    },
  });
}

export const terminalPlugin = createTerminalPlugin();

export default terminalPlugin;
