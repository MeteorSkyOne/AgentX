import type { PluginEngine } from "@agentx/core";
import {
  normalizePluginRouteKey,
  type PluginRouterRegistry,
  type PluginWsConnection,
  type PluginWsHandler,
} from "@agentx/plugin-sdk";
import type { User } from "@agentx/protocol";
import type { Server, ServerWebSocket } from "bun";
import type { AuthService } from "./services/auth.ts";
import {
  BROADCAST_EVENTS,
  buildWsEnvelope,
  extractEventScope,
  SessionOrgCheckCache,
  sanitizeEventPayload,
} from "./ws-hub-helpers.ts";

export type WsClientData =
  | {
      kind: "core";
      userId: string;
      tokenHash: string;
      expiresAt: number;
      orgIds: Set<string>;
    }
  | {
      kind: "plugin";
      pluginId: string;
      pluginKey: string;
      subpath: string;
      user: User;
      tokenHash: string;
      expiresAt: number;
      url: URL;
      handler: PluginWsHandler;
      connection?: PluginWsConnection;
      closeNotified?: boolean;
    };

const MAX_TIMEOUT_MS = 2_147_483_647;

export class KernelWsHub {
  private readonly engine: PluginEngine;
  private readonly auth: AuthService;
  private readonly pluginRouters: PluginRouterRegistry;
  private readonly activeSockets = new Set<ServerWebSocket<WsClientData>>();
  private readonly socketsByToken = new Map<string, Set<ServerWebSocket<WsClientData>>>();
  private readonly pluginSockets = new Map<string, Set<ServerWebSocket<WsClientData>>>();
  private readonly expiryTimers = new Map<
    ServerWebSocket<WsClientData>,
    ReturnType<typeof setTimeout>
  >();
  private readonly sessionOrgCache = new SessionOrgCheckCache();
  private disposers: Array<() => void> = [];

  constructor(deps: {
    engine: PluginEngine;
    auth: AuthService;
    pluginRouters: PluginRouterRegistry;
  }) {
    this.engine = deps.engine;
    this.auth = deps.auth;
    this.pluginRouters = deps.pluginRouters;
  }

  startSubscriptions(): void {
    if (this.disposers.length > 0) return;

    this.disposers.push(
      this.auth.onLogout((tokenHash) => {
        this.sessionOrgCache.invalidateToken(tokenHash);
        const bucket = this.socketsByToken.get(tokenHash);
        if (!bucket) return;
        for (const ws of Array.from(bucket)) {
          this.closeSocket(ws, 4001, "logged_out");
        }
      }),
    );

    this.disposers.push(
      this.pluginRouters.onWebSocketUnregistered((pluginId, handler) => {
        this.closePluginSockets(pluginId, handler, 1001, "Plugin reloading");
      }),
    );

    this.disposers.push(
      this.engine.events.subscribe("plugin.state_changed", "__ws_hub_plugin_close__", (payload) => {
        const p = payload as { pluginId?: unknown; state?: unknown } | null;
        if (!p || typeof p.pluginId !== "string") return;
        if (p.state === "draining" || p.state === "stopped") {
          this.closePluginSockets(p.pluginId, undefined, 1001, "Plugin reloading");
        }
      }),
    );

    for (const evtName of BROADCAST_EVENTS) {
      this.disposers.push(
        this.engine.events.subscribe(evtName, "__ws_hub__", (payload) => {
          this.broadcastKernelEvent(evtName, payload);
        }),
      );
    }
  }

  async handleUpgrade(
    req: Request,
    url: URL,
    srv: Server<WsClientData>,
  ): Promise<Response | undefined> {
    const token =
      url.searchParams.get("token") ??
      req.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ??
      "";

    if (url.pathname === "/api/ws") {
      const session = this.auth.authenticateSession(token);
      if (!session) {
        return new Response(JSON.stringify({ error: "unauthorized" }), { status: 401 });
      }
      const orgIds = new Set(this.auth.listOrganizationsForUser(session.user.id).map((o) => o.id));
      if (
        srv.upgrade(req, {
          data: {
            kind: "core",
            userId: session.user.id,
            tokenHash: session.tokenHash,
            expiresAt: session.expiresAt,
            orgIds,
          },
        })
      ) {
        return undefined;
      }
      return new Response("WebSocket upgrade failed", { status: 400 });
    }

    if (
      url.pathname.startsWith("/api/plugins/") &&
      req.headers.get("upgrade")?.toLowerCase() === "websocket"
    ) {
      const session = this.auth.authenticateSession(token);
      if (!session) {
        return new Response(JSON.stringify({ error: "unauthorized" }), { status: 401 });
      }
      const resolved = this.pluginRouters.resolveWebSocket(url.pathname);
      if (!resolved) {
        return new Response(JSON.stringify({ error: "plugin_ws_not_found" }), { status: 404 });
      }
      if (resolved.handler.onUpgrade) {
        const rejection = await resolved.handler.onUpgrade(req, resolved.subPath, session.user);
        if (rejection) return rejection;
      }
      if (
        srv.upgrade(req, {
          data: {
            kind: "plugin",
            pluginId: resolved.pluginId,
            pluginKey: resolved.pluginKey,
            subpath: resolved.subPath,
            user: session.user,
            tokenHash: session.tokenHash,
            expiresAt: session.expiresAt,
            url,
            handler: resolved.handler,
          },
        })
      ) {
        return undefined;
      }
      return new Response("WebSocket upgrade failed", { status: 400 });
    }

    return undefined;
  }

  onOpen(ws: ServerWebSocket<WsClientData>): void {
    this.activeSockets.add(ws);
    let bucket = this.socketsByToken.get(ws.data.tokenHash);
    if (!bucket) {
      bucket = new Set();
      this.socketsByToken.set(ws.data.tokenHash, bucket);
    }
    bucket.add(ws);
    this.armExpiryTimer(ws);

    if (ws.data.kind === "plugin") {
      const pKey = normalizePluginRouteKey(ws.data.pluginId);
      let pBucket = this.pluginSockets.get(pKey);
      if (!pBucket) {
        pBucket = new Set();
        this.pluginSockets.set(pKey, pBucket);
      }
      pBucket.add(ws);
      const connection: PluginWsConnection = {
        send: (data) => {
          try {
            ws.send(data);
          } catch {
            // ignore closed socket send
          }
        },
        close: (code, reason) => {
          this.closeSocket(ws, code, reason);
        },
      };
      ws.data.connection = connection;
      void Promise.resolve(
        ws.data.handler.onOpen(connection, ws.data.subpath, ws.data.user, ws.data.url),
      ).catch(() => {});
    }
  }

  onMessage(ws: ServerWebSocket<WsClientData>, message: string | ArrayBuffer | Uint8Array): void {
    if (ws.data.kind === "plugin" && ws.data.connection) {
      void Promise.resolve(ws.data.handler.onMessage(ws.data.connection, message)).catch(() => {});
    }
  }

  onClose(ws: ServerWebSocket<WsClientData>, code: number, reason: string): void {
    this.untrackSocket(ws);
    if (ws.data.kind === "plugin" && ws.data.connection && !ws.data.closeNotified) {
      ws.data.closeNotified = true;
      void Promise.resolve(ws.data.handler.onClose?.(ws.data.connection, code, reason)).catch(
        () => {},
      );
    }
  }

  shutdown(): void {
    for (const dispose of this.disposers) dispose();
    this.disposers = [];
    for (const ws of Array.from(this.activeSockets)) {
      this.closeSocket(ws, 1001, "shutdown");
    }
    this.socketsByToken.clear();
    this.pluginSockets.clear();
    this.sessionOrgCache.clear();
  }

  private closePluginSockets(
    pluginId: string,
    handler: PluginWsHandler | undefined,
    code: number,
    reason: string,
  ): void {
    const pBucket = this.pluginSockets.get(normalizePluginRouteKey(pluginId));
    if (!pBucket) return;
    for (const ws of Array.from(pBucket)) {
      if (ws.data.kind !== "plugin") continue;
      if (handler && ws.data.handler !== handler) continue;
      if (ws.data.connection && !ws.data.closeNotified) {
        ws.data.closeNotified = true;
        void Promise.resolve(ws.data.handler.onClose?.(ws.data.connection, code, reason)).catch(
          () => {},
        );
      }
      this.closeSocket(ws, code, reason);
    }
  }

  private closeSocket(ws: ServerWebSocket<WsClientData>, code?: number, reason?: string): void {
    this.untrackSocket(ws);
    try {
      ws.close(code, reason);
    } catch {
      // ignore
    }
  }

  private untrackSocket(ws: ServerWebSocket<WsClientData>): void {
    this.activeSockets.delete(ws);
    const timer = this.expiryTimers.get(ws);
    if (timer !== undefined) {
      clearTimeout(timer);
      this.expiryTimers.delete(ws);
    }
    const bucket = this.socketsByToken.get(ws.data.tokenHash);
    if (bucket) {
      bucket.delete(ws);
      if (bucket.size === 0) this.socketsByToken.delete(ws.data.tokenHash);
    }
    if (ws.data.kind === "plugin") {
      const pKey = normalizePluginRouteKey(ws.data.pluginId);
      const pBucket = this.pluginSockets.get(pKey);
      if (pBucket) {
        pBucket.delete(ws);
        if (pBucket.size === 0) this.pluginSockets.delete(pKey);
      }
    }
  }

  private armExpiryTimer(ws: ServerWebSocket<WsClientData>): void {
    const remaining = ws.data.expiresAt - Date.now();
    if (remaining <= 0) {
      this.closeSocket(ws, 4002, "session_expired");
      return;
    }
    const delay = Math.min(remaining, MAX_TIMEOUT_MS);
    const timer = setTimeout(() => {
      this.expiryTimers.delete(ws);
      if (!this.activeSockets.has(ws)) return;
      this.armExpiryTimer(ws);
    }, delay);
    timer.unref?.();
    this.expiryTimers.set(ws, timer);
  }

  private broadcastKernelEvent(evtName: string, rawPayload: unknown): void {
    const payload = sanitizeEventPayload(evtName, rawPayload);
    if (evtName === "plugin.state_changed" || evtName === "plugin.management_updated") {
      const p = payload as { pluginId?: unknown; state?: unknown; enabled?: unknown } | null;
      if (!p || typeof p.pluginId !== "string" || typeof p.state !== "string") return;
      const wsPayload: Record<string, unknown> = { pluginId: p.pluginId, state: p.state };
      if (typeof p.enabled === "boolean") wsPayload.enabled = p.enabled;
      const serialized = buildWsEnvelope(evtName, wsPayload);
      const now = Date.now();
      for (const ws of Array.from(this.activeSockets)) {
        if (ws.data.kind !== "core") continue;
        if (ws.data.expiresAt <= now) {
          this.closeSocket(ws, 4002, "session_expired");
          continue;
        }
        try {
          ws.send(serialized);
        } catch {
          this.untrackSocket(ws);
        }
      }
      return;
    }

    const scope = extractEventScope(payload);
    if (!scope.orgId) return;
    const now = Date.now();
    const serialized = buildWsEnvelope(evtName, payload, scope);
    const allowCached = evtName === "run.delta" || evtName === "run.progress";
    for (const ws of Array.from(this.activeSockets)) {
      if (ws.data.kind !== "core") continue;
      if (!ws.data.orgIds.has(scope.orgId)) continue;
      if (ws.data.expiresAt <= now) {
        this.sessionOrgCache.invalidateToken(ws.data.tokenHash);
        this.closeSocket(ws, 4002, "session_expired");
        continue;
      }
      const status = this.sessionOrgCache.getOrCheck(
        ws.data.tokenHash,
        scope.orgId,
        now,
        allowCached,
        (th, oid) => this.auth.checkActiveSessionOrg(th, oid),
      );
      if (status === "session_expired") {
        this.closeSocket(ws, 4002, "session_expired");
        continue;
      }
      if (status === "not_member") {
        ws.data.orgIds.delete(scope.orgId);
        continue;
      }
      try {
        ws.send(serialized);
      } catch {
        this.untrackSocket(ws);
      }
    }
  }
}
