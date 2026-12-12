import type { Disposer } from "@agentx/core";
import type { MiddlewareHandler } from "hono";
import { Hono } from "hono";

export interface MountedPluginRoute {
  pluginId: string;
  app: Hono;
  isPublic: boolean;
}

export interface PluginRouteMountOptions {
  /** If true, requests bypass the host auth middleware (for external webhooks). */
  isPublic?: boolean;
}

/**
 * Dynamic plugin HTTP dispatcher.
 *
 * Hono's SmartRouter compiles routes once at startup and cannot mutate them later.
 * Instead, the kernel mounts this registry ONCE on `/api/plugins/:pluginId/*` and
 * plugins freely register/unregister isolated Hono sub-apps at runtime.
 *
 * Each plugin keeps full Hono RPC end-to-end type safety inside its own package by
 * exporting `type MyRoutes = typeof routes` and calling `hc<MyRoutes>('/api/plugins/<id>')`.
 */
export class PluginRouterRegistry {
  private readonly routes = new Map<string, MountedPluginRoute>();

  register(pluginId: string, app: Hono, options: PluginRouteMountOptions = {}): Disposer {
    const key = normalizePluginRouteKey(pluginId);
    if (this.routes.has(key)) {
      throw new Error(`HTTP router already registered for plugin "${pluginId}" (key: "${key}")`);
    }
    this.routes.set(key, {
      pluginId,
      app,
      isPublic: options.isPublic ?? false,
    });

    let active = true;
    return () => {
      if (!active) return;
      active = false;
      const current = this.routes.get(key);
      if (current?.app === app) {
        this.routes.delete(key);
      }
    };
  }

  has(pluginId: string): boolean {
    return this.routes.has(normalizePluginRouteKey(pluginId));
  }

  list(): string[] {
    return Array.from(this.routes.keys()).sort();
  }

  /**
   * Creates the single fixed Hono dispatcher sub-app mounted at `/api/plugins`.
   * Optionally runs `authMiddleware` whenever the target plugin is not marked `isPublic`.
   */
  createDispatcher(authMiddleware?: MiddlewareHandler): Hono {
    const dispatcher = new Hono();

    dispatcher.all("/:pluginKey/*", async (c, next) => {
      const pluginKey = c.req.param("pluginKey");
      const entry = this.routes.get(pluginKey);
      if (!entry) {
        return c.json({ error: "plugin_not_found", plugin: pluginKey }, 404);
      }
      return dispatchToSubApp(c, next, entry, authMiddleware);
    });

    dispatcher.all("/:pluginKey", async (c, next) => {
      const pluginKey = c.req.param("pluginKey");
      const entry = this.routes.get(pluginKey);
      if (!entry) {
        return c.json({ error: "plugin_not_found", plugin: pluginKey }, 404);
      }
      return dispatchToSubApp(c, next, entry, authMiddleware);
    });

    return dispatcher;
  }
}

async function dispatchToSubApp(
  c: Parameters<MiddlewareHandler>[0],
  next: Parameters<MiddlewareHandler>[1],
  entry: MountedPluginRoute,
  authMiddleware?: MiddlewareHandler,
): Promise<Response> {
  if (!entry.isPublic && authMiddleware) {
    let passed = false;
    const authResult = await authMiddleware(c, async () => {
      passed = true;
      await next();
    });
    if (!passed) {
      return authResult instanceof Response ? authResult : c.json({ error: "unauthorized" }, 401);
    }
  }

  const originalUrl = new URL(c.req.url);
  const pluginKey = c.req.param("pluginKey");
  const prefix = `/api/plugins/${pluginKey}`;
  const subPath = originalUrl.pathname.startsWith(prefix)
    ? originalUrl.pathname.slice(prefix.length) || "/"
    : "/";
  originalUrl.pathname = subPath;

  const forwardedReq = new Request(originalUrl.toString(), c.req.raw);
  return entry.app.fetch(forwardedReq, c.env);
}

/**
 * Maps a plugin ID like `@agentx/plugin-roadmap` or `roadmap` to a URL-safe route key.
 */
export function normalizePluginRouteKey(pluginId: string): string {
  const stripped = pluginId.replace(/^@[^/]+\//, "").replace(/^plugin-/, "");
  return stripped;
}

export function createPluginRouter(): Hono {
  return new Hono();
}

export { hc } from "hono/client";
export { Hono };
