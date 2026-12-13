import type { PluginContext } from "@agentx/core";
import { createPluginRouter } from "../http.ts";
import {
  BridgeHttpResponseSchema,
  type BridgeHttpRouteDeclaration,
  MAX_BRIDGE_HTTP_BODY_BYTES,
  redactBridgeSecrets,
  sanitizeRequestHeadersForBridge,
  sanitizeResponseHeadersFromBridge,
} from "./protocol.ts";
import type { OutOfProcessTransport } from "./transport.ts";

export function matchHttpRoutePath(
  pattern: string,
  subPath: string,
): Record<string, string> | null {
  const normPattern = pattern.length > 1 && pattern.endsWith("/") ? pattern.slice(0, -1) : pattern;
  const normPath = subPath.length > 1 && subPath.endsWith("/") ? subPath.slice(0, -1) : subPath;
  const pSegs = normPattern.split("/");
  const sSegs = normPath.split("/");
  if (pSegs.length !== sSegs.length) return null;
  const params: Record<string, string> = {};
  for (let i = 0; i < pSegs.length; i++) {
    const p = pSegs[i] ?? "";
    const s = sSegs[i] ?? "";
    if (p.startsWith(":") && p.length > 1) {
      try {
        params[p.slice(1)] = decodeURIComponent(s);
      } catch {
        return null;
      }
    } else if (p !== s) {
      return null;
    }
  }
  return params;
}

async function readBoundedBodyBytes(
  req: Request,
  maxBytes: number,
): Promise<{ bytes: Uint8Array; tooLarge: false } | { tooLarge: true }> {
  const declaredLen = Number(req.headers.get("content-length"));
  if (Number.isFinite(declaredLen) && declaredLen > maxBytes) {
    return { tooLarge: true };
  }
  const stream = req.body;
  if (!stream) return { bytes: new Uint8Array(0), tooLarge: false };
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return { tooLarge: true };
      }
      chunks.push(value);
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {}
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { bytes: merged, tooLarge: false };
}

/**
 * Registers HTTP routes declared by an out-of-process plugin onto `httpRouterRegistry`.
 * Enforces `http:routes`, requires `http:public_webhook` for any `public: true` route,
 * strips sensitive credential headers, bounds request/response body sizes to 1 MiB,
 * and propagates request abort signals via `notifications/cancelled`.
 */
export async function registerBridgedHttpRoutes(
  ctx: PluginContext<Record<string, unknown>>,
  transport: OutOfProcessTransport,
  routes: BridgeHttpRouteDeclaration[],
  isAccepting: () => boolean,
  secretsToRedact: readonly string[] = [],
): Promise<void> {
  ctx.assertPermission("http:routes");
  const hasPublic = routes.some((r) => r.public === true);
  if (hasPublic) {
    ctx.assertPermission("http:public_webhook");
  }
  const routers = ctx.service("httpRouterRegistry");
  const auth = ctx.optionalService("auth");
  const app = createPluginRouter();

  const findMatchingRoute = (method: string, subPath: string) => {
    for (const r of routes) {
      if (r.method !== method) continue;
      const params = matchHttpRoutePath(r.path, subPath);
      if (params) return { route: r, params };
    }
    return null;
  };

  app.all("*", async (c) => {
    if (!isAccepting()) {
      return c.json({ error: "plugin_draining" }, 503);
    }
    const url = new URL(c.req.url);
    const matched = findMatchingRoute(c.req.method.toUpperCase(), url.pathname);
    if (!matched) {
      return c.json({ error: "not_found" }, 404);
    }

    let body: unknown = null;
    if (c.req.method !== "GET" && c.req.method !== "HEAD") {
      const readRes = await readBoundedBodyBytes(c.req.raw, MAX_BRIDGE_HTTP_BODY_BYTES);
      if (readRes.tooLarge) {
        return c.json({ error: "payload_too_large" }, 413);
      }
      if (readRes.bytes.byteLength > 0) {
        const text = new TextDecoder("utf-8").decode(readRes.bytes);
        const contentType = c.req.header("content-type") ?? "";
        if (contentType.includes("application/json")) {
          try {
            body = JSON.parse(text);
          } catch {
            return c.json({ error: "invalid_json" }, 400);
          }
        } else {
          body = text;
        }
      }
    }

    const hostVars = ((c.env as { hostVars?: Record<string, unknown> } | undefined)?.hostVars ??
      {}) as {
      user?: { id: string; username?: string; displayName?: string };
    };
    const userId = hostVars.user?.id;
    const orgIds =
      userId && auth ? auth.listOrganizationsForUser(userId).map((o) => o.id) : undefined;

    const query: Record<string, string> = {};
    url.searchParams.forEach((v, k) => {
      query[k] = v;
    });

    try {
      const rawResp = await transport.request(
        "http/handle",
        {
          method: matched.route.method,
          path: url.pathname,
          route: matched.route.path,
          params: matched.params,
          query,
          headers: sanitizeRequestHeadersForBridge(c.req.raw.headers),
          body,
          auth: userId ? { userId, orgIds: orgIds ?? [] } : null,
        },
        { signal: c.req.raw.signal },
      );

      const resp = BridgeHttpResponseSchema.parse(rawResp);
      const safeHeaders = sanitizeResponseHeadersFromBridge(resp.headers);
      if (resp.body === undefined || resp.body === null) {
        return new Response(null, { status: resp.status, headers: safeHeaders });
      }
      if (typeof resp.body === "string") {
        if (Buffer.byteLength(resp.body, "utf8") > MAX_BRIDGE_HTTP_BODY_BYTES) {
          return c.json({ error: "plugin_response_too_large" }, 502);
        }
        return new Response(resp.body, { status: resp.status, headers: safeHeaders });
      }
      const serialized = JSON.stringify(resp.body);
      if (Buffer.byteLength(serialized, "utf8") > MAX_BRIDGE_HTTP_BODY_BYTES) {
        return c.json({ error: "plugin_response_too_large" }, 502);
      }
      return new Response(serialized, {
        status: resp.status,
        headers: { "content-type": "application/json; charset=utf-8", ...safeHeaders },
      });
    } catch (err) {
      if (c.req.raw.signal.aborted) {
        return new Response(JSON.stringify({ error: "request_cancelled" }), {
          status: 499,
          headers: { "content-type": "application/json; charset=utf-8" },
        });
      }
      const rawMsg = err instanceof Error ? err.message : String(err);
      ctx.logger.warn("Out-of-process HTTP bridge request failed", {
        pluginId: ctx.pluginId,
        route: matched.route.path,
        error: redactBridgeSecrets(rawMsg, secretsToRedact),
      });
      return c.json(
        {
          error: "plugin_bridge_error",
          message: "Out-of-process plugin request failed",
        },
        502,
      );
    }
  });

  await ctx.effect(() =>
    routers.register(ctx.pluginId, app, {
      isPublic: hasPublic
        ? (subPath, method) =>
            findMatchingRoute(method.toUpperCase(), subPath)?.route.public === true
        : false,
    }),
  );
}
