import { PluginLifecycleError } from "@agentx/core";
import {
  type PluginConfigScope,
  type PluginConfigScopeType,
  PluginConfigScopeTypeSchema,
  type User,
} from "@agentx/protocol";
import { Hono, type MiddlewareHandler } from "hono";
import { z } from "zod";
import { HttpError, zJson, zQuery } from "./http-helpers.ts";
import type { AuthService } from "./services/auth.ts";
import type { ChatService } from "./services/chat.ts";
import {
  PluginActivationFailedError,
  PluginConfigValidationError,
  type PluginManagerService,
  PluginNotFoundError,
} from "./services/plugin-manager.ts";

type KernelEnv = { Variables: { user: User } };

const ConfigScopeQuerySchema = z.object({
  scopeType: PluginConfigScopeTypeSchema.default("global"),
  scopeId: z.string().default(""),
});

const ConfigUpdateBodySchema = z.object({
  scopeType: PluginConfigScopeTypeSchema.default("global"),
  scopeId: z.string().default(""),
  config: z.record(z.unknown()),
});

const StopActionBodySchema = z
  .object({
    force: z.boolean().optional(),
    cascade: z.boolean().optional(),
  })
  .optional();

export interface PluginHttpRoutesDeps {
  auth: AuthService;
  chat: ChatService;
  pluginManager: PluginManagerService;
}

export function createPluginManagementRoutes(deps: PluginHttpRoutesDeps) {
  const { auth, chat, pluginManager } = deps;

  const requireInstanceAdmin = (userId: string): void => {
    if (!auth.isInstanceAdmin(userId)) {
      throw new HttpError(403, "forbidden: instance admin required");
    }
  };

  const authorizeConfigScope = (
    userId: string,
    scopeType: PluginConfigScopeType,
    scopeId: string,
    mode: "read" | "write",
  ): { scopeId: string; effectiveScope?: PluginConfigScope } => {
    if (scopeType === "global") {
      requireInstanceAdmin(userId);
      return { scopeId: "" };
    }
    const trimmedId = scopeId.trim();
    if (!trimmedId) {
      throw new HttpError(400, `scopeId is required for scopeType "${scopeType}"`);
    }

    let orgId: string;
    let effectiveScope: PluginConfigScope;
    if (scopeType === "org") {
      orgId = trimmedId;
      effectiveScope = { orgId };
    } else if (scopeType === "project") {
      const project = chat.getProject(trimmedId);
      if (!project) throw new HttpError(404, "project_not_found");
      orgId = project.orgId;
      effectiveScope = { orgId, projectId: project.id };
    } else {
      const channel = chat.getChannel(trimmedId);
      if (!channel) throw new HttpError(404, "channel_not_found");
      orgId = channel.orgId;
      effectiveScope = { orgId, projectId: channel.projectId, channelId: channel.id };
    }

    const allowed =
      mode === "write" ? auth.isOrgAdmin(userId, orgId) : auth.isOrgMember(userId, orgId);
    if (!allowed) {
      throw new HttpError(403, "forbidden");
    }
    return { scopeId: trimmedId, effectiveScope };
  };

  return new Hono<KernelEnv>()
    .get("/", (c) => c.json(pluginManager.listPlugins()))
    .get("/:id", (c) => {
      const plugin = pluginManager.getPlugin(c.req.param("id"));
      if (!plugin) throw new HttpError(404, "plugin_not_found");
      return c.json(plugin);
    })
    .post("/:id/enable", async (c) => {
      requireInstanceAdmin(c.get("user").id);
      const id = c.req.param("id");
      const plugin = await pluginManager.enablePlugin(id);
      return c.json(plugin);
    })
    .post("/:id/disable", async (c) => {
      requireInstanceAdmin(c.get("user").id);
      const id = c.req.param("id");
      let rawBody: unknown;
      try {
        const text = await c.req.text();
        if (text.trim()) rawBody = JSON.parse(text);
      } catch {
        throw new HttpError(400, "Invalid JSON body");
      }
      const parsed = StopActionBodySchema.parse(rawBody);
      const plugin = await pluginManager.disablePlugin(id, {
        force: parsed?.force,
        cascade: parsed?.cascade,
      });
      return c.json(plugin);
    })
    .post("/:id/reload", async (c) => {
      requireInstanceAdmin(c.get("user").id);
      const id = c.req.param("id");
      const plugin = await pluginManager.reloadPlugin(id);
      return c.json(plugin);
    })
    .get("/:id/config", zQuery(ConfigScopeQuerySchema), (c) => {
      const id = c.req.param("id");
      const q = c.req.valid("query");
      const authz = authorizeConfigScope(c.get("user").id, q.scopeType, q.scopeId, "read");
      return c.json(pluginManager.getConfig(id, q.scopeType, authz.scopeId, authz.effectiveScope));
    })
    .put("/:id/config", zJson(ConfigUpdateBodySchema), (c) => {
      const id = c.req.param("id");
      const body = c.req.valid("json");
      const authz = authorizeConfigScope(c.get("user").id, body.scopeType, body.scopeId, "write");
      return c.json(
        pluginManager.setConfig(
          id,
          body.scopeType,
          authz.scopeId,
          body.config,
          authz.effectiveScope,
        ),
      );
    });
}

export function mapPluginManagementError(
  err: unknown,
): { status: 400 | 404 | 409 | 422; body: Record<string, unknown> } | null {
  if (err instanceof PluginNotFoundError) {
    return { status: 404, body: { error: err.message } };
  }
  if (err instanceof PluginConfigValidationError) {
    return { status: 400, body: { error: "validation_error", issues: err.issues } };
  }
  if (err instanceof PluginLifecycleError) {
    return { status: 409, body: { error: err.message } };
  }
  if (err instanceof PluginActivationFailedError) {
    return { status: 422, body: { error: err.message, plugin: err.plugin } };
  }
  return null;
}

const PLUGIN_ID_RE = /^(@[a-z0-9-]+\/)?[a-z0-9-]+$/;

/**
 * Serves external plugin ESM frontend bundles at `/api/plugins/:pluginId/web/entry.js`.
 * Strictly requires authentication, active+enabled plugin state, and realpath confinement.
 */
export function createPluginWebEntryMiddleware(
  pluginManager: PluginManagerService,
  authMiddleware: MiddlewareHandler,
): MiddlewareHandler {
  return async (c, next) => {
    const match = /^\/api\/plugins\/(.+)\/web\/entry\.js$/.exec(c.req.path);
    if (!match || c.req.method !== "GET") {
      await next();
      return;
    }

    let authed = false;
    const authRes = await authMiddleware(c, async () => {
      authed = true;
    });
    if (!authed) {
      return authRes ?? c.json({ error: "unauthorized" }, 401);
    }

    let pluginId: string;
    try {
      pluginId = decodeURIComponent(match[1] ?? "");
    } catch {
      return c.json({ error: "invalid_plugin_id" }, 400);
    }
    if (!PLUGIN_ID_RE.test(pluginId)) {
      return c.json({ error: "invalid_plugin_id" }, 400);
    }
    const bundle = pluginManager.readWebEntry(pluginId);
    if (!bundle) {
      return c.json({ error: "plugin_web_entry_not_found" }, 404);
    }
    return new Response(bundle.code, {
      status: 200,
      headers: {
        "content-type": "text/javascript; charset=utf-8",
        "x-content-type-options": "nosniff",
        "cache-control": "no-store",
        etag: bundle.etag,
      },
    });
  };
}
