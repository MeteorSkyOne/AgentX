import { describe, expect, test } from "bun:test";
import { definePlugin } from "@agentx/plugin-sdk";
import { type AgentRuntimeProvider, IdPrefix, newId, type RuntimeEvent } from "@agentx/protocol";
import { and, eq } from "drizzle-orm";
import { apiSessions, attachments, organizations, orgMembers, users } from "../src/db/schema.ts";
import { createKernel } from "../src/kernel.ts";
import type { RuntimeRegistry } from "../src/services/registries.ts";

describe("Kernel Org Isolation, WS Scoping, Auth Concurrency, and Pagination (TDD)", () => {
  test("P2 #9: concurrent setupAdmin calls allow only one owner to be created", async () => {
    const kernel = createKernel({ dbPath: ":memory:", setupToken: "race-tok" });
    try {
      const results = await Promise.allSettled([
        kernel.auth.setupAdmin({
          setupToken: "race-tok",
          username: "owner1",
          displayName: "Owner 1",
          password: "password123",
        }),
        kernel.auth.setupAdmin({
          setupToken: "race-tok",
          username: "owner2",
          displayName: "Owner 2",
          password: "password123",
        }),
      ]);

      const fulfilled = results.filter((r) => r.status === "fulfilled");
      const rejected = results.filter((r) => r.status === "rejected");
      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(1);

      const allUsers = kernel.db.db.select().from(users).all();
      expect(allUsers).toHaveLength(1);
    } finally {
      await kernel.shutdown();
    }
  });

  test("P0 #7 & #8: enforces strict org isolation on HTTP & WS, redacts agent env secrets, and closes WS on logout", async () => {
    const kernel = createKernel({ dbPath: ":memory:", setupToken: "iso-tok" });
    kernel.engine.register(
      definePlugin({
        manifest: {
          id: "@agentx/test-iso-rt",
          name: "Iso RT",
          version: "1.0.0",
          inject: { required: ["runtimes"], optional: [] },
          permissions: ["runtime:register"],
        },
        async setup(ctx) {
          const runtimes = ctx.service("runtimes") as RuntimeRegistry;
          const provider: AgentRuntimeProvider = {
            kind: "iso",
            displayName: "Iso",
            async startSession() {
              const queue: RuntimeEvent[] = [];
              let done = false;
              let waiter: (() => void) | null = null;
              return {
                async send(input) {
                  queue.push({ type: "delta", text: `echo:${input.prompt}` });
                  queue.push({ type: "completed", text: `echo:${input.prompt}` });
                  done = true;
                  waiter?.();
                },
                async *events() {
                  while (!done || queue.length > 0) {
                    if (queue.length === 0) {
                      await new Promise<void>((r) => {
                        waiter = r;
                      });
                    }
                    const ev = queue.shift();
                    if (ev) yield ev;
                  }
                },
                currentSessionId: () => "iso_1",
                isAlive: () => true,
                async close() {
                  done = true;
                  waiter?.();
                },
                async respondToInputRequest() {},
              };
            },
          };
          await ctx.effect(() => runtimes.register(provider));
        },
      }),
    );

    await kernel.start();
    const server = kernel.listen(0, "127.0.0.1");

    try {
      // Org A + User A
      const {
        token: tokenA,
        org: orgA,
        user: userA,
      } = await kernel.auth.setupAdmin({
        setupToken: "iso-tok",
        username: "alice",
        displayName: "Alice",
        password: "password123",
        orgName: "Org A",
      });

      // Org B + User B (independent organization)
      const now = Date.now();
      const userBId = newId(IdPrefix.user);
      const orgBId = newId(IdPrefix.org);
      const hashB = await Bun.password.hash("password123", { algorithm: "bcrypt", cost: 4 });
      kernel.db.db
        .insert(users)
        .values({
          id: userBId,
          username: "bob",
          displayName: "Bob",
          passwordHash: hashB,
          createdAt: now,
          updatedAt: now,
        })
        .run();
      kernel.db.db
        .insert(organizations)
        .values({ id: orgBId, name: "Org B", createdAt: now, updatedAt: now })
        .run();
      kernel.db.db
        .insert(orgMembers)
        .values({ orgId: orgBId, userId: userBId, role: "owner", createdAt: now })
        .run();
      const { token: tokenB } = await kernel.auth.login("bob", "password123");

      // Setup resources in Org A (including secret env on Agent A)
      const wsA = kernel.chat.createWorkspace({
        orgId: orgA.id,
        name: "WS A",
        path: "/tmp",
        createdBy: userA.id,
      });
      const prjA = kernel.chat.createProject({
        orgId: orgA.id,
        name: "Prj A",
        workspaceId: wsA.id,
        createdBy: userA.id,
      });
      const chA = kernel.chat.createChannel({
        orgId: orgA.id,
        projectId: prjA.id,
        type: "text",
        name: "secret-chan",
      });
      const agentA = kernel.chat.createAgent({
        orgId: orgA.id,
        kind: "iso",
        name: "Agent A",
        handle: "agenta",
        configWorkspaceId: wsA.id,
        env: { ANTHROPIC_API_KEY: "sk-super-secret-value" },
      });
      kernel.chat.setConversationMembers("channel", chA.id, [{ agentId: agentA.id }]);

      const base = `http://127.0.0.1:${server.port}`;
      const fetchAs = (tok: string, path: string, init?: RequestInit) =>
        fetch(`${base}${path}`, {
          ...init,
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${tok}`,
            ...(init?.headers ?? {}),
          },
        });

      // 1. User B MUST be blocked (403) from reading Org A's messages, projects, channels, agents
      expect(
        (await fetchAs(tokenB, `/api/core/conversations/channel/${chA.id}/messages`)).status,
      ).toBe(403);
      expect((await fetchAs(tokenB, `/api/core/orgs/${orgA.id}/agents`)).status).toBe(403);
      expect((await fetchAs(tokenB, `/api/core/orgs/${orgA.id}/projects`)).status).toBe(403);
      expect((await fetchAs(tokenB, `/api/core/projects/${prjA.id}/channels`)).status).toBe(403);

      // 2. Even User A reading GET /orgs/:orgId/agents must NOT receive raw secret env values!
      const agentsResA = await fetchAs(tokenA, `/api/core/orgs/${orgA.id}/agents`);
      expect(agentsResA.status).toBe(200);
      const agentsBodyA = await agentsResA.text();
      expect(agentsBodyA).not.toContain("sk-super-secret-value");

      // 3. Cross-org WS isolation + envelope format
      const eventsA: Array<{ orgId?: string; conversationId?: string; type: string }> = [];
      const eventsB: Array<{ orgId?: string; conversationId?: string; type: string }> = [];
      const sockA = new WebSocket(`ws://127.0.0.1:${server.port}/api/ws?token=${tokenA}`);
      const sockB = new WebSocket(`ws://127.0.0.1:${server.port}/api/ws?token=${tokenB}`);
      await Promise.all([
        new Promise<void>((r) => {
          sockA.onopen = () => r();
        }),
        new Promise<void>((r) => {
          sockB.onopen = () => r();
        }),
      ]);
      sockA.onmessage = (e) =>
        eventsA.push(
          JSON.parse(String(e.data)) as { orgId?: string; conversationId?: string; type: string },
        );
      sockB.onmessage = (e) =>
        eventsB.push(
          JSON.parse(String(e.data)) as { orgId?: string; conversationId?: string; type: string },
        );

      // Send a message in Org A
      const sendResA = await fetchAs(tokenA, `/api/core/conversations/channel/${chA.id}/messages`, {
        method: "POST",
        body: JSON.stringify({ body: "top secret A" }),
      });
      expect(sendResA.status).toBe(201);
      await kernel.orchestrator.waitForIdle();
      await Bun.sleep(40);

      // User A receives scoped envelopes with orgId and conversationId; User B receives ZERO events!
      expect(eventsA.length).toBeGreaterThan(0);
      expect(eventsA.every((e) => e.orgId === orgA.id && e.conversationId === chA.id)).toBe(true);
      expect(eventsB).toEqual([]);

      // 4. Logging out User A closes sockA so it stops receiving subsequent events
      let closedAfterLogout = false;
      sockA.onclose = () => {
        closedAfterLogout = true;
      };
      await fetchAs(tokenA, "/api/core/auth/logout", { method: "POST" });
      await Bun.sleep(40);
      expect(closedAfterLogout).toBe(true);

      const countBefore = eventsA.length;
      await kernel.orchestrator.sendMessage({
        orgId: orgA.id,
        conversationType: "channel",
        conversationId: chA.id,
        senderId: userA.id,
        body: "after logout",
      });
      await kernel.orchestrator.waitForIdle();
      await Bun.sleep(40);
      expect(eventsA.length).toBe(countBefore);

      sockB.close();
    } finally {
      await kernel.shutdown();
    }
  });

  test("P1 #12 & #11: listMessages returns newest page in chronological order with cursor pagination AND populates attachments", async () => {
    const kernel = createKernel({ dbPath: ":memory:", setupToken: "pag-tok" });
    try {
      const { org, user } = await kernel.auth.setupAdmin({
        setupToken: "pag-tok",
        username: "pager",
        displayName: "Pager",
        password: "password123",
      });
      const ws = kernel.chat.createWorkspace({
        orgId: org.id,
        name: "W",
        path: "/tmp",
        createdBy: user.id,
      });
      const prj = kernel.chat.createProject({
        orgId: org.id,
        name: "P",
        workspaceId: ws.id,
        createdBy: user.id,
      });
      const ch = kernel.chat.createChannel({
        orgId: org.id,
        projectId: prj.id,
        type: "text",
        name: "busy",
      });

      // Insert 125 messages
      const createdIds: string[] = [];
      for (let i = 1; i <= 125; i++) {
        const msg = kernel.chat.createMessage({
          orgId: org.id,
          conversationType: "channel",
          conversationId: ch.id,
          senderType: "user",
          senderId: user.id,
          body: `msg-${i}`,
        });
        createdIds.push(msg.id);
      }

      // Attach a file to the newest message (#125)
      const newestId = createdIds[124] ?? "";
      kernel.db.db
        .insert(attachments)
        .values({
          id: newId(IdPrefix.attachment),
          messageId: newestId,
          orgId: org.id,
          filename: "spec.md",
          contentType: "text/markdown",
          kind: "text",
          sizeBytes: 42,
          storagePath: "attachments/spec.md",
          createdAt: Date.now(),
        })
        .run();

      // Default listMessages(100) MUST return messages 26..125 in ASC chronological order!
      const latestPage = kernel.chat.listMessages("channel", ch.id);
      expect(latestPage).toHaveLength(100);
      expect(latestPage[0]?.body).toBe("msg-26");
      expect(latestPage[99]?.body).toBe("msg-125");
      expect(latestPage[99]?.attachments).toHaveLength(1);
      expect(latestPage[99]?.attachments[0]?.filename).toBe("spec.md");

      // Cursor pagination with `before` returns the older 25 messages (1..25) in ASC order!
      const oldestPage = kernel.chat.listMessages("channel", ch.id, {
        limit: 100,
        before: latestPage[0]?.id,
      });
      expect(oldestPage).toHaveLength(25);
      expect(oldestPage[0]?.body).toBe("msg-1");
      expect(oldestPage[24]?.body).toBe("msg-25");
    } finally {
      await kernel.shutdown();
    }
  });

  test("P2 #10: WebSocket immediately stops delivering events and closes when session expires or org membership is revoked", async () => {
    const kernel = createKernel({ dbPath: ":memory:", setupToken: "exp-tok" });
    await kernel.start();
    const server = kernel.listen(0, "127.0.0.1");

    try {
      const { token, org, user } = await kernel.auth.setupAdmin({
        setupToken: "exp-tok",
        username: "alice",
        displayName: "Alice",
        password: "password123",
      });
      const ws = kernel.chat.createWorkspace({
        orgId: org.id,
        name: "W",
        path: "/tmp",
        createdBy: user.id,
      });
      const prj = kernel.chat.createProject({
        orgId: org.id,
        name: "P",
        workspaceId: ws.id,
        createdBy: user.id,
      });
      const ch = kernel.chat.createChannel({
        orgId: org.id,
        projectId: prj.id,
        type: "text",
        name: "general",
      });

      const received: string[] = [];
      let closeCode = 0;
      const sock = new WebSocket(`ws://127.0.0.1:${server.port}/api/ws?token=${token}`);
      await new Promise<void>((r) => {
        sock.onopen = () => r();
      });
      sock.onmessage = (e) => {
        const env = JSON.parse(String(e.data)) as { type: string };
        received.push(env.type);
      };
      sock.onclose = (e) => {
        closeCode = e.code;
      };

      // Expire the session directly in SQLite (simulates natural session expiry)
      kernel.db.db
        .update(apiSessions)
        .set({ expiresAt: Date.now() - 1_000 })
        .where(eq(apiSessions.userId, user.id))
        .run();

      expect(kernel.auth.authenticate(token)).toBeNull();

      await kernel.orchestrator.sendMessage({
        orgId: org.id,
        conversationType: "channel",
        conversationId: ch.id,
        senderId: user.id,
        body: "after expiry",
      });
      await Bun.sleep(50);

      expect(received).toEqual([]);
      expect(closeCode).toBe(4002);

      // P2 #1 (R3): Multi-org user removed from Org A stops receiving Org A events while WS remains OPEN for Org B
      const { token: freshTok } = await kernel.auth.login("alice", "password123");
      const now = Date.now();
      const orgBId = newId(IdPrefix.org);
      kernel.db.db
        .insert(organizations)
        .values({ id: orgBId, name: "Org B", createdAt: now, updatedAt: now })
        .run();
      kernel.db.db
        .insert(orgMembers)
        .values({ orgId: orgBId, userId: user.id, role: "member", createdAt: now })
        .run();
      const wsB = kernel.chat.createWorkspace({
        orgId: orgBId,
        name: "WB",
        path: "/tmp",
        createdBy: user.id,
      });
      const prjB = kernel.chat.createProject({
        orgId: orgBId,
        name: "PB",
        workspaceId: wsB.id,
        createdBy: user.id,
      });
      const chB = kernel.chat.createChannel({
        orgId: orgBId,
        projectId: prjB.id,
        type: "text",
        name: "chan-b",
      });

      const multiEvents: Array<{ orgId?: string; type: string }> = [];
      const multiSock = new WebSocket(`ws://127.0.0.1:${server.port}/api/ws?token=${freshTok}`);
      await new Promise<void>((r) => {
        multiSock.onopen = () => r();
      });
      multiSock.onmessage = (e) =>
        multiEvents.push(JSON.parse(String(e.data)) as { orgId?: string; type: string });

      // Revoke Alice's membership from Org A only
      kernel.db.db
        .delete(orgMembers)
        .where(and(eq(orgMembers.orgId, org.id), eq(orgMembers.userId, user.id)))
        .run();

      await kernel.orchestrator.sendMessage({
        orgId: org.id,
        conversationType: "channel",
        conversationId: ch.id,
        senderId: user.id,
        body: "revoked-org-a",
      });
      await kernel.orchestrator.sendMessage({
        orgId: orgBId,
        conversationType: "channel",
        conversationId: chB.id,
        senderId: user.id,
        body: "still-in-org-b",
      });
      await Bun.sleep(50);

      expect(multiSock.readyState).toBe(WebSocket.OPEN);
      expect(multiEvents.some((e) => e.orgId === org.id)).toBe(false);
      expect(multiEvents.some((e) => e.orgId === orgBId)).toBe(true);
      multiSock.close();
    } finally {
      await kernel.shutdown();
    }
  });

  test("P1 #7 & #8 backend: active-runs snapshot lists concurrent agents and cancel with agentId cancels ONLY that agent", async () => {
    const kernel = createKernel({ dbPath: ":memory:", setupToken: "dual-tok" });
    const answerResolvers = new Map<string, (ans: string | null) => void>();

    kernel.engine.register(
      definePlugin({
        manifest: {
          id: "@agentx/test-dual-cancel",
          name: "Dual Cancel",
          version: "1.0.0",
          inject: { required: ["runtimes"], optional: [] },
          permissions: ["runtime:register"],
        },
        async setup(ctx) {
          const runtimes = ctx.service("runtimes") as RuntimeRegistry;
          await ctx.effect(() =>
            runtimes.register({
              kind: "waiter",
              displayName: "Waiter",
              async startSession(req) {
                const queue: RuntimeEvent[] = [];
                let done = false;
                let waiter: (() => void) | null = null;
                const push = (ev: RuntimeEvent) => {
                  if (done) return;
                  queue.push(ev);
                  if (ev.type === "completed" || ev.type === "failed" || ev.type === "canceled") {
                    done = true;
                  }
                  const w = waiter;
                  waiter = null;
                  w?.();
                };
                return {
                  async send(_input, signal) {
                    push({ type: "delta", text: `working:${req.agentId}` });
                    push({
                      type: "input_request",
                      request: { questionId: "q", question: `Ask ${req.agentId}`, options: [] },
                    });
                    const ans = await new Promise<string | null>((resolve) => {
                      const onAbort = () => resolve(null);
                      signal?.addEventListener("abort", onAbort, { once: true });
                      answerResolvers.set(req.agentId, (v) => {
                        signal?.removeEventListener("abort", onAbort);
                        resolve(v);
                      });
                    });
                    if (ans === null) {
                      push({ type: "canceled" });
                    } else {
                      push({ type: "completed", text: `DONE:${req.agentId}:${ans}` });
                    }
                  },
                  async *events() {
                    while (!done || queue.length > 0) {
                      if (queue.length === 0) {
                        await new Promise<void>((r) => {
                          waiter = r;
                        });
                      }
                      const ev = queue.shift();
                      if (ev) yield ev;
                    }
                  },
                  currentSessionId: () => `w_${req.agentId}`,
                  isAlive: () => !done,
                  async close() {
                    answerResolvers.get(req.agentId)?.(null);
                    done = true;
                    waiter?.();
                  },
                  async respondToInputRequest(_qid, answer) {
                    answerResolvers.get(req.agentId)?.(answer);
                  },
                };
              },
            }),
          );
        },
      }),
    );

    await kernel.start();
    try {
      const { token, org, user } = await kernel.auth.setupAdmin({
        setupToken: "dual-tok",
        username: "dual",
        displayName: "Dual",
        password: "password123",
      });
      const ws = kernel.chat.createWorkspace({
        orgId: org.id,
        name: "W",
        path: "/tmp",
        createdBy: user.id,
      });
      const prj = kernel.chat.createProject({
        orgId: org.id,
        name: "P",
        workspaceId: ws.id,
        createdBy: user.id,
      });
      const ch = kernel.chat.createChannel({
        orgId: org.id,
        projectId: prj.id,
        type: "text",
        name: "dual",
      });
      const a1 = kernel.chat.createAgent({
        orgId: org.id,
        kind: "waiter",
        name: "A1",
        handle: "a1",
        configWorkspaceId: ws.id,
      });
      const a2 = kernel.chat.createAgent({
        orgId: org.id,
        kind: "waiter",
        name: "A2",
        handle: "a2",
        configWorkspaceId: ws.id,
      });
      kernel.chat.setConversationMembers("channel", ch.id, [
        { agentId: a1.id },
        { agentId: a2.id },
      ]);

      await kernel.orchestrator.sendMessage({
        orgId: org.id,
        conversationType: "channel",
        conversationId: ch.id,
        senderId: user.id,
        body: "both run",
      });
      await Bun.sleep(30);

      // Active runs snapshot should include both agents
      const activeRes = await kernel.httpApp.request(
        `/api/core/conversations/channel/${ch.id}/active-runs`,
        { headers: { authorization: `Bearer ${token}` } },
      );
      expect(activeRes.status).toBe(200);
      const activeRuns = (await activeRes.json()) as Array<{ agentId: string; text: string }>;
      expect(activeRuns.map((r) => r.agentId).sort()).toEqual([a1.id, a2.id].sort());

      // Cancel ONLY a1
      const cancelRes = await kernel.httpApp.request(
        `/api/core/conversations/channel/${ch.id}/cancel`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({ agentId: a1.id }),
        },
      );
      expect(cancelRes.status).toBe(200);
      expect(await cancelRes.json()).toEqual({ canceled: 1 });
      await Bun.sleep(30);

      // a2 must STILL be pending and answerable!
      const pending = kernel.orchestrator.listPendingInputRequests("channel", ch.id);
      expect(pending).toHaveLength(1);
      expect(pending[0]?.agentId).toBe(a2.id);

      await kernel.orchestrator.respondToInputRequest(
        "channel",
        ch.id,
        pending[0]?.questionId ?? "",
        "go",
      );
      await kernel.orchestrator.waitForIdle(1_000);

      const msgs = kernel.chat.listMessages("channel", ch.id);
      expect(msgs.some((m) => m.body === `DONE:${a2.id}:go`)).toBe(true);
      expect(msgs.some((m) => m.body.includes(a1.id))).toBe(false);
    } finally {
      await kernel.shutdown();
    }
  });
});
