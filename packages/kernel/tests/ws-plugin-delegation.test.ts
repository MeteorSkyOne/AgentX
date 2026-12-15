import { afterEach, describe, expect, test } from "bun:test";
import { createConnection } from "node:net";
import { definePlugin } from "@agentx/plugin-sdk";
import { type AgentXKernel, createKernel } from "../src/kernel.ts";
import { SessionOrgCheckCache } from "../src/ws-hub-helpers.ts";

function rawWsHandshake(port: number, pathAndQuery: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const socket = createConnection({ host: "127.0.0.1", port }, () => {
      socket.write(
        `GET ${pathAndQuery} HTTP/1.1\r\n` +
          `Host: 127.0.0.1:${port}\r\n` +
          "Upgrade: websocket\r\n" +
          "Connection: Upgrade\r\n" +
          "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n" +
          "Sec-WebSocket-Version: 13\r\n\r\n",
      );
    });
    let buf = "";
    socket.setTimeout(3_000, () => {
      socket.destroy();
      reject(new Error("rawWsHandshake timeout"));
    });
    socket.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      const firstLine = buf.split("\r\n")[0] ?? "";
      const m = firstLine.match(/^HTTP\/\d\.\d\s+(\d{3})/);
      if (m?.[1]) {
        socket.destroy();
        resolve(Number.parseInt(m[1], 10));
      }
    });
    socket.on("error", reject);
  });
}

const kernels: AgentXKernel[] = [];

afterEach(async () => {
  while (kernels.length > 0) {
    const k = kernels.pop();
    if (k) await k.shutdown();
  }
});

describe("Kernel Plugin WebSocket Delegation & Host Services", () => {
  test("delegates /api/plugins/:key WS upgrades, checks auth, exposes admin/runtime services, and closes with 1001 on plugin stop", async () => {
    const kernel = createKernel({
      dbPath: ":memory:",
      dataDir: "/tmp/agentx-ws-test",
      setupToken: "setup-ws-plugin",
      buildVersion: "2.0.0-test",
    });
    kernels.push(kernel);

    let capturedInstanceAdmin = false;
    let capturedOrgAdmin = false;
    let capturedVersion = "";
    let openedSubpath = "";
    const receivedMessages: string[] = [];
    let closedByPlugin = false;

    const wsEchoPlugin = definePlugin({
      manifest: {
        id: "@agentx/plugin-ws-echo",
        name: "WS Echo",
        version: "1.0.0",
        inject: {
          required: ["httpRouterRegistry", "auth", "systemRuntime"],
          optional: [],
        },
        permissions: ["http:routes", "system:read"],
      },
      async setup(ctx) {
        const registry = ctx.service("httpRouterRegistry");
        const auth = ctx.service("auth");
        const sys = ctx.service("systemRuntime");
        capturedVersion = sys.buildVersion;

        await ctx.effect(() =>
          registry.registerWebSocket("ws-echo", "/sessions", {
            onUpgrade(_req, subpath, user) {
              const orgs = auth.listOrganizationsForUser(user.id);
              capturedInstanceAdmin = auth.isInstanceAdmin?.(user.id) ?? false;
              capturedOrgAdmin = orgs[0]
                ? (auth.isOrgAdmin?.(user.id, orgs[0].id) ?? false)
                : false;
              if (subpath === "/sessions/forbidden") {
                return new Response("Forbidden subpath", { status: 403 });
              }
              return undefined;
            },
            onOpen(ws, subpath) {
              openedSubpath = subpath;
              ws.send(JSON.stringify({ type: "welcome", subpath }));
            },
            onMessage(ws, message) {
              receivedMessages.push(String(message));
              ws.send(`echo:${String(message)}`);
            },
            onClose(_ws, code) {
              if (code === 1001) closedByPlugin = true;
            },
          }),
        );
      },
    });

    kernel.engine.register(wsEchoPlugin);
    await kernel.start();
    const server = kernel.listen(0, "127.0.0.1");
    const port = server.port ?? 0;
    const baseUrl = `http://127.0.0.1:${port}`;

    const setupRes = await fetch(`${baseUrl}/api/core/auth/setup`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        setupToken: "setup-ws-plugin",
        username: "admin",
        displayName: "Admin",
        password: "password123",
      }),
    });
    const { token } = (await setupRes.json()) as { token: string };

    // Unauthenticated upgrade rejected with 401
    expect(await rawWsHandshake(port, "/api/plugins/ws-echo/sessions/123")).toBe(401);

    // Custom onUpgrade rejection
    expect(
      await rawWsHandshake(port, `/api/plugins/ws-echo/sessions/forbidden?token=${token}`),
    ).toBe(403);

    // Valid WS upgrade via ?token=
    const ws = new WebSocket(
      `ws://127.0.0.1:${port}/api/plugins/ws-echo/sessions/abc?token=${token}`,
    );
    const messages: string[] = [];
    let closeCode = 0;
    let closeReason = "";
    const closedPromise = new Promise<{ code: number; reason: string }>((resolve) => {
      ws.addEventListener("close", (ev) => {
        closeCode = ev.code;
        closeReason = ev.reason;
        resolve({ code: ev.code, reason: ev.reason });
      });
    });

    await new Promise<void>((resolve, reject) => {
      ws.addEventListener("open", () => resolve());
      ws.addEventListener("error", () => reject(new Error("WS error")));
    });

    ws.addEventListener("message", (ev) => {
      messages.push(String(ev.data));
    });

    await Bun.sleep(20);
    ws.send("hello-plugin");
    await Bun.sleep(20);

    expect(capturedVersion).toBe("2.0.0-test");
    expect(capturedInstanceAdmin).toBe(true);
    expect(capturedOrgAdmin).toBe(true);
    expect(openedSubpath).toBe("/sessions/abc");
    expect(receivedMessages).toEqual(["hello-plugin"]);
    expect(messages.some((m) => m.includes("welcome"))).toBe(true);
    expect(messages).toContain("echo:hello-plugin");

    // Stopping plugin closes open plugin WS connections cleanly with 1001 ("Plugin reloading")
    await kernel.engine.stopPlugin("@agentx/plugin-ws-echo");
    const closed = await Promise.race([
      closedPromise,
      Bun.sleep(1_000).then(() => ({ code: -1, reason: "" })),
    ]);
    expect([1000, 1001]).toContain(closed.code);
    expect([1000, 1001]).toContain(closeCode);
    expect(closeReason).toBe("Plugin reloading");
    expect(closedByPlugin).toBe(true);
  });

  test("SessionOrgCheckCache caches within 5s TTL and invalidates on logout or expiry", () => {
    const cache = new SessionOrgCheckCache();
    let dbCalls = 0;
    const checker = () => {
      dbCalls += 1;
      return "ok" as const;
    };

    expect(cache.getOrCheck("tok1", "org1", 1000, true, checker)).toBe("ok");
    expect(cache.getOrCheck("tok1", "org1", 3000, true, checker)).toBe("ok");
    expect(dbCalls).toBe(1);

    // After 5s TTL expires, queries DB again
    expect(cache.getOrCheck("tok1", "org1", 7000, true, checker)).toBe("ok");
    expect(dbCalls).toBe(2);

    // Non-cached event bypasses cache
    expect(cache.getOrCheck("tok1", "org1", 7100, false, checker)).toBe("ok");
    expect(dbCalls).toBe(3);

    // invalidateToken clears cached entries
    cache.invalidateToken("tok1");
    expect(cache.getOrCheck("tok1", "org1", 7200, true, checker)).toBe("ok");
    expect(dbCalls).toBe(4);

    // session_expired clears entries for that token
    expect(cache.getOrCheck("tok1", "org1", 7300, false, () => "session_expired")).toBe(
      "session_expired",
    );
    expect(cache.getOrCheck("tok1", "org1", 7400, true, checker)).toBe("ok");
    expect(dbCalls).toBe(5);
  });
});
