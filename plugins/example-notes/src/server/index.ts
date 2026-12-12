import { definePlugin } from "@agentx/plugin-sdk";
import { createNotesRouter, getNote, NOTES_PLUGIN_ID, saveNote } from "./routes.ts";

const NOTE_REF_RE = /#note:([a-z0-9_]+)/gi;

export const exampleNotesPlugin = definePlugin({
  manifest: {
    id: NOTES_PLUGIN_ID,
    name: "Example Notes",
    version: "2.0.0",
    description: "Autonomous full-stack reference plugin: Hono RPC + KV + /note + Hook + UI Slot",
    inject: { required: ["httpRouterRegistry", "storage", "commands"], optional: ["auth"] },
    permissions: ["http:routes", "storage:kv", "orchestrator:intercept"],
    contributes: {
      commands: ["note"],
      uiSlots: ["nav.projectViews"],
    },
  },
  async setup(ctx) {
    const routers = ctx.service("httpRouterRegistry");
    const storage = ctx.service("storage");
    const commands = ctx.service("commands");
    const auth = ctx.optionalService("auth");

    const routes = createNotesRouter(storage, auth);
    await ctx.effect(() => routers.register(ctx.pluginId, routes));

    await ctx.effect(() =>
      commands.register({
        name: "note",
        description: "Save a quick note to the Notes plugin",
        usage: "/note <text>",
        supportsTargets: false,
        pluginId: ctx.pluginId,
        async execute(cmdCtx) {
          const text = cmdCtx.rawArgs.trim();
          if (!text) return { body: "Usage: /note <text>" };
          const note = saveNote(storage, { title: text.slice(0, 80), body: text }, cmdCtx.orgId);
          return { body: `Saved note \`${note.id}\`: ${note.title}` };
        },
      }),
    );

    ctx.hooks.use<{ orgId?: string; body: string }>("message.beforeSend", (payload) => {
      const nextBody = payload.body.replace(NOTE_REF_RE, (full, id: string) => {
        const found = getNote(storage, id, payload.orgId) ?? getNote(storage, id);
        return found ? `[Note: ${found.title}]` : full;
      });
      return { ...payload, body: nextBody };
    });
  },
});

export default exampleNotesPlugin;
