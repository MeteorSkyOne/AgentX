import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  AuthServiceContract,
  ChatServiceContract,
  Organization,
  Project,
  User,
  Workspace,
} from "@agentx/plugin-sdk";
import type { TerminalFrame } from "../src/schema.ts";

// Note: uses kernel's real WebSocket hub via @agentx/kernel only in test? Wait: check guardrails!
// Guardrails forbid plugins/* from importing @agentx/kernel!
// So we test WS handler directly AND via packages/cli or a lightweight Bun.serve harness!
// Wait: let's check scripts/check-guardrails.ts: it checks ALL .ts/.tsx files under plugins/ including tests/ for @agentx/kernel!
// Good catch! We can test the TerminalWsHandler with a real Bun.serve WS server right here without importing @agentx/kernel!

import { createTerminalPlugin } from "../src/server/index.ts";

async function waitUntil(
  predicate: () => boolean,
  timeoutMs = 3_000,
  intervalMs = 20,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await Bun.sleep(intervalMs);
  }
  throw new Error(`Timed out after ${timeoutMs}ms`);
}

describe("@agentx/plugin-terminal WebSocket PTY integration (TDD)", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      if (fn) await fn();
    }
  });

  test("handles WS replay, input, resize, rename, error frames, org authz, and 1001 teardown on plugin stop", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "agentx-term-ws-"));
    mkdirSync(tmp, { recursive: true });
    cleanups.push(() => rmSync(tmp, { recursive: true, force: true }));

    const now = Date.now();
    const orgA: Organization = { id: "org_a", name: "Org A", createdAt: now, updatedAt: now };
    const userA: User = {
      id: "usr_a",
      username: "alice",
      displayName: "Alice",
      createdAt: now,
      updatedAt: now,
    };
    const userB: User = {
      id: "usr_b",
      username: "bob",
      displayName: "Bob",
      createdAt: now,
      updatedAt: now,
    };
    const userAdmin2: User = {
      id: "usr_admin2",
      username: "charlie",
      displayName: "Charlie",
      createdAt: now,
      updatedAt: now,
    };
    const userMember: User = {
      id: "usr_member",
      username: "dave",
      displayName: "Dave",
      createdAt: now,
      updatedAt: now,
    };
    const wsA: Workspace = {
      id: "ws_a",
      orgId: orgA.id,
      type: "local",
      name: "WS A",
      path: tmp,
      config: {},
      createdBy: userA.id,
      createdAt: now,
      updatedAt: now,
    };
    const prjA: Project = {
      id: "prj_a",
      orgId: orgA.id,
      name: "Prj A",
      workspaceId: wsA.id,
      createdBy: userA.id,
      createdAt: now,
      updatedAt: now,
    };

    const { createTestHost } = await import("@agentx/plugin-sdk/testing");
    const { Hono } = await import("hono");

    const host = createTestHost();
    const authSvc: AuthServiceContract = {
      isOrgMember: (uid, oid) =>
        (uid === userA.id || uid === userAdmin2.id || uid === userMember.id) && oid === orgA.id,
      isOrgAdmin: (uid, oid) => (uid === userA.id || uid === userAdmin2.id) && oid === orgA.id,
      listOrganizationsForUser: (uid) =>
        uid === userA.id || uid === userAdmin2.id || uid === userMember.id ? [orgA] : [],
    };
    const chatSvc: ChatServiceContract = {
      getWorkspace: (id) => (id === wsA.id ? wsA : null),
      listWorkspaces: () => [wsA],
      getProject: (id) => (id === prjA.id ? prjA : null),
      listProjects: () => [prjA],
      getChannel: () => null,
      listChannels: () => [],
      getThread: () => null,
      listThreads: () => [],
      resolveConversationOrgId: () => null,
      resolveConversationProject: () => null,
    };

    host.engine.provideHostService("auth", authSvc);
    host.engine.provideHostService("chat", chatSvc);
    host.engine.register(createTerminalPlugin({ shell: "/bin/sh" }));

    const app = new Hono();
    app.route(
      "/api/plugins",
      host.routers.createDispatcher(async (c, next) => {
        (c as unknown as { set: (k: string, v: unknown) => void }).set("user", userA);
        await next();
      }),
    );

    type WsData = {
      resolved: NonNullable<ReturnType<typeof host.routers.resolveWebSocket>>;
      user: User;
      url: URL;
      connection?: {
        send: (d: string | Uint8Array) => void;
        close: (c?: number, r?: string) => void;
      };
    };

    const activeSockets = new Set<import("bun").ServerWebSocket<WsData>>();
    const unsubWs = host.routers.onWebSocketUnregistered(() => {
      for (const s of Array.from(activeSockets)) {
        try {
          s.data.connection &&
            s.data.resolved.handler.onClose?.(s.data.connection, 1001, "Plugin reloading");
          s.close(1001, "Plugin reloading");
        } catch {
          // ignore
        }
      }
      activeSockets.clear();
    });
    cleanups.push(unsubWs);

    const server = Bun.serve<WsData>({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req, srv) {
        const url = new URL(req.url);
        if (req.headers.get("upgrade")?.toLowerCase() === "websocket") {
          const who = url.searchParams.get("user");
          const user =
            who === "alice"
              ? userA
              : who === "bob"
                ? userB
                : who === "charlie"
                  ? userAdmin2
                  : who === "dave"
                    ? userMember
                    : null;
          if (!user) return new Response("unauthorized", { status: 401 });
          const resolved = host.routers.resolveWebSocket(url.pathname);
          if (!resolved) return new Response("not_found", { status: 404 });
          if (resolved.handler.onUpgrade) {
            const rej = await resolved.handler.onUpgrade(req, resolved.subPath, user);
            if (rej) return rej;
          }
          if (srv.upgrade(req, { data: { resolved, user, url } })) return undefined;
          return new Response("upgrade_failed", { status: 400 });
        }
        return app.fetch(req);
      },
      websocket: {
        open(ws) {
          activeSockets.add(ws);
          const conn = {
            send: (d: string | Uint8Array) => ws.send(d),
            close: (c?: number, r?: string) => ws.close(c, r),
          };
          ws.data.connection = conn;
          void ws.data.resolved.handler.onOpen(
            conn,
            ws.data.resolved.subPath,
            ws.data.user,
            ws.data.url,
          );
        },
        message(ws, msg) {
          if (ws.data.connection) {
            void ws.data.resolved.handler.onMessage(ws.data.connection, msg);
          }
        },
        close(ws, code, reason) {
          activeSockets.delete(ws);
          if (ws.data.connection) {
            void ws.data.resolved.handler.onClose?.(ws.data.connection, code, reason);
          }
        },
      },
    });
    cleanups.push(async () => {
      server.stop(true);
      await host.engine.shutdownAll().catch(() => {});
    });

    await host.engine.startAll();

    // Create a session via HTTP
    const createRes = await app.request("/api/plugins/terminal/workspaces/ws_a/sessions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ title: "WS Shell", cols: 80, rows: 24 }),
    });
    expect(createRes.status).toBe(201);
    const { session } = (await createRes.json()) as { session: { id: string } };

    // Cross-org & invalid upgrade checks
    const wsUpgradeHeaders = {
      upgrade: "websocket",
      connection: "Upgrade",
      "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
      "sec-websocket-version": "13",
    };
    const forbiddenUpgrade = await fetch(
      `http://127.0.0.1:${server.port}/api/plugins/terminal/sessions/${session.id}?workspaceId=ws_a&user=bob`,
      { headers: wsUpgradeHeaders },
    );
    expect(forbiddenUpgrade.status).toBe(403);

    // Same-org member (non-admin) rejected on WS upgrade with 403
    const memberUpgrade = await fetch(
      `http://127.0.0.1:${server.port}/api/plugins/terminal/sessions/${session.id}?workspaceId=ws_a&user=dave`,
      { headers: wsUpgradeHeaders },
    );
    expect(memberUpgrade.status).toBe(403);

    // Same-org second admin cannot hijack Alice's session via WS (404)
    const crossUserUpgrade = await fetch(
      `http://127.0.0.1:${server.port}/api/plugins/terminal/sessions/${session.id}?workspaceId=ws_a&user=charlie`,
      { headers: wsUpgradeHeaders },
    );
    expect(crossUserUpgrade.status).toBe(404);

    expect(
      (
        await fetch(
          `http://127.0.0.1:${server.port}/api/plugins/terminal/sessions/${session.id}?user=alice`,
          { headers: wsUpgradeHeaders },
        )
      ).status,
    ).toBe(404);
    expect(
      (
        await fetch(
          `http://127.0.0.1:${server.port}/api/plugins/terminal/sessions/${session.id}?workspaceId=ws_missing&user=alice`,
          { headers: wsUpgradeHeaders },
        )
      ).status,
    ).toBe(404);
    expect(
      (
        await fetch(
          `http://127.0.0.1:${server.port}/api/plugins/terminal/sessions/trm_missing?workspaceId=ws_a&user=alice`,
          { headers: wsUpgradeHeaders },
        )
      ).status,
    ).toBe(404);
    expect(
      (
        await fetch(
          `http://127.0.0.1:${server.port}/api/plugins/terminal/sessions/${session.id}?workspaceId=ws_a&cols=1&rows=24&user=alice`,
          { headers: wsUpgradeHeaders },
        )
      ).status,
    ).toBe(400);

    // Connect valid WS using 2-segment /sessions/:workspaceId/:sessionId path
    const ws = new WebSocket(
      `ws://127.0.0.1:${server.port}/api/plugins/terminal/sessions/ws_a/${session.id}?user=alice`,
    );
    const frames: TerminalFrame[] = [];
    let outputText = "";
    let closeCode = 0;
    let closeReason = "";
    ws.addEventListener("message", (ev) => {
      const f = JSON.parse(String(ev.data)) as TerminalFrame;
      frames.push(f);
      if (f.type === "output") {
        outputText += Buffer.from(f.data, "base64").toString("utf8");
      }
      if (f.type === "replay") {
        for (const h of f.history) {
          outputText += Buffer.from(h.data, "base64").toString("utf8");
        }
      }
    });
    const closedPromise = new Promise<void>((resolve) => {
      ws.addEventListener("close", (ev) => {
        closeCode = ev.code;
        closeReason = ev.reason;
        resolve();
      });
    });

    await waitUntil(() => frames.some((f) => f.type === "replay"));

    // Send input, resize, rename, and invalid frame
    ws.send(JSON.stringify({ type: "resize", cols: 100, rows: 30 }));
    await waitUntil(() => frames.some((f) => f.type === "resized" && f.cols === 100));

    ws.send(JSON.stringify({ type: "input", data: "stty size; printf 'WS_PTY_%s\\n' OK\n" }));
    await waitUntil(() => outputText.includes("30 100") && outputText.includes("WS_PTY_OK"));

    ws.send(JSON.stringify({ type: "rename", title: "Renamed WS" }));
    await Bun.sleep(30);
    const listRes = await app.request("/api/plugins/terminal/workspaces/ws_a/sessions");
    const list = (await listRes.json()) as { sessions: Array<{ id: string; title: string }> };
    expect(list.sessions.find((s) => s.id === session.id)?.title).toBe("Renamed WS");

    ws.send(JSON.stringify({ type: "rename", title: "Bad\x1bTitle" }));
    await waitUntil(() => frames.some((f) => f.type === "error" && f.code === "invalid_frame"));

    ws.send("not-json{");
    await waitUntil(() => frames.some((f) => f.type === "error" && f.code === "invalid_json"));

    ws.send(JSON.stringify({ type: "invalid_type" }));
    await waitUntil(() => frames.some((f) => f.type === "error" && f.code === "invalid_frame"));

    ws.send(JSON.stringify({ type: "resize", cols: 9999, rows: 9999 }));
    await waitUntil(() => frames.some((f) => f.type === "error" && f.code === "invalid_frame"));

    // Exited session sends replay + exit and closes with 1000
    const exitRes = await app.request("/api/plugins/terminal/workspaces/ws_a/sessions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ title: "Quick Exit", cols: 80, rows: 24 }),
    });
    const { session: exitSess } = (await exitRes.json()) as { session: { id: string } };
    const wsExit = new WebSocket(
      `ws://127.0.0.1:${server.port}/api/plugins/terminal/sessions/${exitSess.id}?workspaceId=ws_a&user=alice`,
    );
    const exitFrames: TerminalFrame[] = [];
    let exitCloseCode = 0;
    wsExit.addEventListener("message", (ev) => {
      exitFrames.push(JSON.parse(String(ev.data)) as TerminalFrame);
    });
    const exitClosedPromise = new Promise<void>((resolve) => {
      wsExit.addEventListener("close", (ev) => {
        exitCloseCode = ev.code;
        resolve();
      });
    });
    await waitUntil(() => exitFrames.some((f) => f.type === "replay"));
    wsExit.send(JSON.stringify({ type: "input", data: "exit 0\n" }));
    await Promise.race([exitClosedPromise, Bun.sleep(2_000)]);
    expect(exitCloseCode).toBe(1000);

    // Reconnecting to already-exited session replays and immediately closes with 1000
    const wsAfterExit = new WebSocket(
      `ws://127.0.0.1:${server.port}/api/plugins/terminal/sessions/${exitSess.id}?workspaceId=ws_a&user=alice`,
    );
    const afterFrames: TerminalFrame[] = [];
    let afterCloseCode = 0;
    wsAfterExit.addEventListener("message", (ev) => {
      afterFrames.push(JSON.parse(String(ev.data)) as TerminalFrame);
    });
    const afterClosedPromise = new Promise<void>((resolve) => {
      wsAfterExit.addEventListener("close", (ev) => {
        afterCloseCode = ev.code;
        resolve();
      });
    });
    await Promise.race([afterClosedPromise, Bun.sleep(2_000)]);
    expect(afterFrames.some((f) => f.type === "replay")).toBe(true);
    expect(afterCloseCode).toBe(1000);

    // Stop plugin -> closes active WS cleanly with 1001
    await host.engine.stopPlugin("@agentx/plugin-terminal");
    await Promise.race([closedPromise, Bun.sleep(1_500)]);
    expect([1000, 1001]).toContain(closeCode);
    expect(closeReason).toBe("Plugin reloading");

    // Unit-level WS edge cases: onOpen forbidden & onMessage TerminalError catch
    const { createTerminalWsHandler } = await import("../src/server/ws.ts");
    const { TerminalManager } = await import("../src/server/manager.ts");
    const wsMgr = new TerminalManager({ shell: "/bin/sh" });
    try {
      const wsHandler = createTerminalWsHandler(chatSvc, authSvc, wsMgr);
      const sentDirect: string[] = [];
      const closedDirect: Array<{ code?: number; reason?: string }> = [];
      const fakeConn = {
        send: (d: string | Uint8Array) => sentDirect.push(typeof d === "string" ? d : ""),
        close: (c?: number, r?: string) => {
          closedDirect.push({ code: c, reason: r });
        },
      };
      await wsHandler.onOpen(
        fakeConn,
        "/sessions/trm_x",
        userB,
        new URL("http://127.0.0.1/sessions/trm_x?workspaceId=ws_a"),
      );
      expect(sentDirect.some((m) => m.includes('"forbidden"'))).toBe(true);
      expect(closedDirect[0]).toEqual({ code: 1008, reason: "Forbidden" });

      // Missing session triggers TerminalError catch in onOpen
      await wsHandler.onOpen(
        fakeConn,
        "/sessions/trm_missing",
        userA,
        new URL("http://127.0.0.1/sessions/trm_missing?workspaceId=ws_a"),
      );
      expect(sentDirect.some((m) => m.includes('"terminal_not_found"'))).toBe(true);

      const sUnit = wsMgr.createSession(wsA, { title: "Unit WS" }, userA.id);
      const sentLive: string[] = [];
      const liveConn = {
        send: (d: string | Uint8Array) => sentLive.push(typeof d === "string" ? d : ""),
        close: () => {},
      };
      await wsHandler.onOpen(
        liveConn,
        `/sessions/${sUnit.id}`,
        userA,
        new URL(`http://127.0.0.1/sessions/${sUnit.id}?workspaceId=ws_a`),
      );
      wsHandler.onClose?.(liveConn, 1000, "done");
      expect(sentLive.some((m) => m.includes('"replay"'))).toBe(true);
    } finally {
      await wsMgr.drain();
    }
  });
});
