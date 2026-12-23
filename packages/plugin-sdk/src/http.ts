import type { Disposer } from "@agentx/core";
import type { User } from "@agentx/protocol";
import type { Context, MiddlewareHandler } from "hono";
import { Hono } from "hono";

/** Request-scoped bindings forwarded to in-process routes through Hono's c.env. */
export interface PluginHttpBindings {
  hostVars?: { user?: User };
  /** Zero delegates time limits to the route's own deadline and disconnect signal. */
  setRequestIdleTimeout?: (seconds: number) => void;
}

export interface PluginWsConnection {
  send(data: string | Uint8Array): void;
  close(code?: number, reason?: string): void;
}

export interface PluginWsHandler {
  onUpgrade?(
    req: Request,
    subpath: string,
    user: User,
  ): Response | undefined | Promise<Response | undefined>;
  onOpen(ws: PluginWsConnection, subpath: string, user: User, reqUrl: URL): void | Promise<void>;
  onMessage(
    ws: PluginWsConnection,
    message: string | ArrayBuffer | Uint8Array,
  ): void | Promise<void>;
  onClose?(ws: PluginWsConnection, code: number, reason: string): void | Promise<void>;
}

export interface MountedPluginWs {
  pluginId: string;
  prefix: string;
  handler: PluginWsHandler;
}

export type PluginPublicRoutePredicate = boolean | ((subPath: string, method: string) => boolean);

export interface MountedPluginRoute {
  pluginId: string;
  app: Hono;
  isPublic: PluginPublicRoutePredicate;
}

export interface PluginRouteMountOptions {
  /** If true (or returns true for a subpath+method), requests bypass the host auth middleware. */
  isPublic?: PluginPublicRoutePredicate;
}

export interface PluginRouterRegistryOptions {
  /** Optional readiness gate (e.g. engine.isAcceptingWork). Non-active plugins return 503. */
  isAcceptingWork?: (pluginId: string) => boolean;
}

/**
 * Dynamic plugin HTTP dispatcher.
 *
 * Mounts ONCE on `/api/plugins` and dispatches every request cleanly (single execution,
 * never falling through outer routes) while respecting plugin DRAINING state and forwarding
 * host middleware context (`c.var`) into the sub-app via `c.env.hostVars`.
 */
export class PluginRouterRegistry {
  private readonly routes = new Map<string, MountedPluginRoute>();
  private readonly wsRoutes = new Map<string, MountedPluginWs[]>();
  private readonly wsDisposeListeners = new Set<
    (pluginId: string, handler: PluginWsHandler) => void
  >();
  private readonly isAcceptingWork?: (pluginId: string) => boolean;

  constructor(options: PluginRouterRegistryOptions = {}) {
    this.isAcceptingWork = options.isAcceptingWork;
  }

  onWebSocketUnregistered(
    listener: (pluginId: string, handler: PluginWsHandler) => void,
  ): () => void {
    this.wsDisposeListeners.add(listener);
    return () => {
      this.wsDisposeListeners.delete(listener);
    };
  }

  registerWebSocket(pluginId: string, prefix: string, handler: PluginWsHandler): Disposer {
    const key = normalizePluginRouteKey(pluginId);
    const normalizedPrefix = normalizeWsPrefix(prefix);
    const list = this.wsRoutes.get(key) ?? [];
    const entry: MountedPluginWs = { pluginId, prefix: normalizedPrefix, handler };
    list.push(entry);
    this.wsRoutes.set(key, list);

    let active = true;
    return () => {
      if (!active) return;
      active = false;
      const cur = this.wsRoutes.get(key);
      if (cur) {
        const next = cur.filter((item) => item !== entry);
        if (next.length === 0) this.wsRoutes.delete(key);
        else this.wsRoutes.set(key, next);
      }
      for (const listener of this.wsDisposeListeners) {
        try {
          listener(pluginId, handler);
        } catch {
          // ignore listener errors
        }
      }
    };
  }

  resolveWebSocket(
    pathname: string,
  ): { pluginKey: string; pluginId: string; subPath: string; handler: PluginWsHandler } | null {
    const parsed = extractPluginKeyAndSubpath(pathname);
    if (!parsed) return null;
    const entries = this.wsRoutes.get(parsed.pluginKey);
    if (!entries || entries.length === 0) return null;

    let best: MountedPluginWs | null = null;
    for (const entry of entries) {
      const matches =
        entry.prefix === "/" ||
        parsed.subPath === entry.prefix ||
        parsed.subPath.startsWith(`${entry.prefix}/`);
      if (!matches) continue;
      if (!best || entry.prefix.length > best.prefix.length) {
        best = entry;
      }
    }
    if (!best) return null;
    if (this.isAcceptingWork && !this.isAcceptingWork(best.pluginId)) {
      return null;
    }
    return {
      pluginKey: parsed.pluginKey,
      pluginId: best.pluginId,
      subPath: parsed.subPath,
      handler: best.handler,
    };
  }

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
   * Creates a single Hono sub-app mounted at `/api/plugins`.
   * Guarantees every matching request invokes the target plugin handler at most once.
   */
  createDispatcher(authMiddleware?: MiddlewareHandler): Hono {
    const dispatcher = new Hono();

    dispatcher.all("*", async (c) => {
      const parsed = extractPluginKeyAndSubpath(new URL(c.req.url).pathname);
      if (!parsed) {
        return c.json({ error: "plugin_not_found" }, 404);
      }

      const entry = this.routes.get(parsed.pluginKey);
      if (!entry) {
        return c.json({ error: "plugin_not_found", plugin: parsed.pluginKey }, 404);
      }

      if (this.isAcceptingWork && !this.isAcceptingWork(entry.pluginId)) {
        return c.json({ error: "plugin_draining", plugin: parsed.pluginKey }, 503);
      }

      const routeIsPublic =
        typeof entry.isPublic === "function"
          ? entry.isPublic(parsed.subPath, c.req.method)
          : entry.isPublic;
      if (!routeIsPublic && authMiddleware) {
        let passed = false;
        // Pass an isolated local `next` so authMiddleware NEVER falls through to outer routes.
        const authResult = await authMiddleware(c, async () => {
          passed = true;
        });
        if (!passed) {
          return authResult instanceof Response
            ? authResult
            : c.json({ error: "unauthorized" }, 401);
        }
      }

      return forwardToSubApp(c, entry.app, parsed.subPath);
    });

    return dispatcher;
  }
}

function extractPluginKeyAndSubpath(
  pathname: string,
): { pluginKey: string; subPath: string } | null {
  const marker = "/api/plugins/";
  const idx = pathname.indexOf(marker);
  if (idx < 0) return null;

  const rest = pathname.slice(idx + marker.length);
  if (!rest) return null;

  const slashIdx = rest.indexOf("/");
  if (slashIdx < 0) {
    return { pluginKey: rest, subPath: "/" };
  }
  const pluginKey = rest.slice(0, slashIdx);
  if (!pluginKey) return null;
  const subPath = rest.slice(slashIdx) || "/";
  return { pluginKey, subPath };
}

async function forwardToSubApp(c: Context, subApp: Hono, subPath: string): Promise<Response> {
  const originalUrl = new URL(c.req.url);
  originalUrl.pathname = subPath;

  const hostVars: Record<string, unknown> = { ...(c.var as Record<string, unknown>) };
  const forwardedEnv = {
    ...(typeof c.env === "object" && c.env !== null ? (c.env as Record<string, unknown>) : {}),
    hostVars,
  };

  const forwardedReq = new Request(originalUrl.toString(), c.req.raw);
  return subApp.fetch(forwardedReq, forwardedEnv);
}

/**
 * Maps a plugin ID like `@agentx/plugin-roadmap` or `roadmap` to a URL-safe route key.
 */
export function normalizePluginRouteKey(pluginId: string): string {
  return pluginId.replace(/^@[^/]+\//, "").replace(/^plugin-/, "");
}

function normalizeWsPrefix(prefix: string): string {
  const trimmed = prefix.trim();
  if (!trimmed || trimmed === "/") return "/";
  const withSlash = trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
  return withSlash.endsWith("/") ? withSlash.slice(0, -1) : withSlash;
}

export function createPluginRouter(): Hono {
  return new Hono();
}

export { hc } from "hono/client";
export { Hono };
