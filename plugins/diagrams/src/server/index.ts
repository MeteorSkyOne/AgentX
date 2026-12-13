import { definePlugin } from "@agentx/plugin-sdk";
import { DIAGRAMS_PLUGIN_ID } from "../schema.ts";
import { DIAGRAMS_MIGRATIONS } from "./migrations.ts";
import { DiagramRenderService, type DiagramRenderServiceOptions } from "./render-service.ts";
import { createDiagramsRouter } from "./routes.ts";
import { DiagramsStore } from "./store.ts";

export { D2CliRenderer, type D2CliRendererOptions } from "./d2-renderer.ts";
export { renderMermaidSvg } from "./mermaid-renderer.ts";
export { DIAGRAMS_MIGRATIONS } from "./migrations.ts";
export { DiagramRenderService, type DiagramRenderServiceOptions } from "./render-service.ts";
export { createDiagramsRouter, DiagramsHttpError, type DiagramsRoutes } from "./routes.ts";
export {
  DiagramLimitError,
  DiagramsStore,
  DiagramVersionConflictError,
} from "./store.ts";
export { DiagramRenderError, sanitizeSvg } from "./svg-sanitizer.ts";

export interface DiagramsPluginOptions extends DiagramRenderServiceOptions {
  drainGraceMs?: number;
}

export function createDiagramsPlugin(options: DiagramsPluginOptions = {}) {
  return definePlugin({
    manifest: {
      id: DIAGRAMS_PLUGIN_ID,
      name: "Diagrams",
      version: "2.0.0",
      description:
        "Project-scoped Mermaid and D2 diagrams with SQLite persistence, sanitized SVG rendering, and markdown code block integration",
      inject: { required: ["httpRouterRegistry", "chat", "auth", "db"], optional: [] },
      permissions: ["http:routes", "chat:read", "db:tables"],
      contributes: {
        uiSlots: ["nav.projectViews", "markdown.codeBlocks"],
      },
    },
    async setup(ctx) {
      const routers = ctx.service("httpRouterRegistry");
      const chat = ctx.service("chat");
      const auth = ctx.service("auth");
      const db = ctx.service("db");
      const now = options.now ?? (() => Date.now());

      const sql = db.forPlugin(ctx.pluginId);
      sql.migrate(DIAGRAMS_MIGRATIONS);

      const store = new DiagramsStore(sql);
      const renderer = new DiagramRenderService(options);

      ctx.onQuiesce(() => {
        renderer.quiesce();
      });
      ctx.onDrain(async () => {
        await renderer.drain(options.drainGraceMs ?? 500);
      });

      await ctx.effect(() => renderer.arm());

      const routes = createDiagramsRouter(auth, chat, store, renderer, now);
      await ctx.effect(() => routers.register(ctx.pluginId, routes));
    },
  });
}

export const diagramsPlugin = createDiagramsPlugin();

export default diagramsPlugin;
