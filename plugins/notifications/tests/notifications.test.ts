import { describe, expect, test } from "bun:test";
import type { AuthServiceContract, ChatServiceContract } from "@agentx/plugin-sdk";
import { createTestHost } from "@agentx/plugin-sdk/testing";
import type { Agent, Message, Organization, Project, User } from "@agentx/protocol";
import { Hono } from "hono";
import {
  MAX_CHANNELS_PER_ORG,
  NOTIFICATIONS_PLUGIN_ID,
  type NotificationChannel,
  type NotificationDelivery,
  type NotificationInboxResponse,
} from "../src/schema.ts";
import {
  createNotificationsPlugin,
  type NotifierDeliveryContext,
  type NotifierProvider,
} from "../src/server/index.ts";

interface MockUsers {
  alice: User;
  bobMember: User;
  charlieOrgB: User;
}

function createSandbox(options?: {
  fetchImpl?: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
  providers?: NotifierProvider[];
  webhookTimeoutMs?: number;
  drainGraceMs?: number;
  now?: () => number;
}) {
  const host = createTestHost();
  const baseNow = 1_700_000_000_000;
  const users: MockUsers = {
    alice: {
      id: "usr_alice",
      username: "alice",
      displayName: "Alice",
      createdAt: baseNow,
      updatedAt: baseNow,
    },
    bobMember: {
      id: "usr_bob",
      username: "bob",
      displayName: "Bob",
      createdAt: baseNow,
      updatedAt: baseNow,
    },
    charlieOrgB: {
      id: "usr_charlie",
      username: "charlie",
      displayName: "Charlie",
      createdAt: baseNow,
      updatedAt: baseNow,
    },
  };

  const orgsByUser = new Map<string, Organization[]>([
    [
      users.alice.id,
      [{ id: "org_a", name: "Org A", role: "owner", createdAt: baseNow, updatedAt: baseNow }],
    ],
    [
      users.bobMember.id,
      [{ id: "org_a", name: "Org A", role: "member", createdAt: baseNow, updatedAt: baseNow }],
    ],
    [
      users.charlieOrgB.id,
      [{ id: "org_b", name: "Org B", role: "owner", createdAt: baseNow, updatedAt: baseNow }],
    ],
  ]);

  const userByToken = new Map<string, User>([
    ["tok_alice", users.alice],
    ["tok_bob", users.bobMember],
    ["tok_charlie", users.charlieOrgB],
  ]);

  // Inject bearer auth middleware onto test host Hono app before /api/plugins dispatcher
  const originalFetch = host.httpApp.fetch.bind(host.httpApp);
  const auth: AuthServiceContract = {
    isOrgMember: (userId, orgId) => (orgsByUser.get(userId) ?? []).some((org) => org.id === orgId),
    listOrganizationsForUser: (userId) => orgsByUser.get(userId) ?? [],
  };

  const projA: Project = {
    id: "prj_a",
    orgId: "org_a",
    name: "Project A",
    workspaceId: "wsp_a",
    createdBy: users.alice.id,
    createdAt: baseNow,
    updatedAt: baseNow,
  };
  const agentA: Agent = {
    id: "agt_a",
    orgId: "org_a",
    kind: "fake",
    name: "Neon Bot",
    handle: "neon",
    description: "",
    systemPrompt: "",
    systemPromptMode: "append",
    model: "",
    effort: "",
    configWorkspaceId: "wsp_a",
    defaultWorkspaceId: null,
    flags: { enabled: true, fastMode: false, yoloMode: false },
    env: {},
    mcpConfig: { disabledTools: [], disabledPlugins: [] },
    runtimeConfig: {},
    createdAt: baseNow,
    updatedAt: baseNow,
  };

  const chat: ChatServiceContract = {
    getWorkspace: () => null,
    listWorkspaces: () => [],
    getProject: (id) => (id === projA.id ? projA : null),
    listProjects: (orgId) => (orgId === "org_a" ? [projA] : []),
    getChannel: () => null,
    listChannels: () => [],
    getThread: () => null,
    listThreads: () => [],
    resolveConversationOrgId: (_type, id) => (id.startsWith("chn_b") ? "org_b" : "org_a"),
    resolveConversationProject: (_type, id) => (id.startsWith("chn_a") ? projA : null),
    getAgent: (id) => (id === agentA.id ? agentA : null),
  };

  host.engine.provideHostService("auth", auth);
  host.engine.provideHostService("chat", chat);

  // Attach user to context via a tiny wrapper Hono app
  const authedApp = new Hono<{ Variables: { user?: User } }>();
  authedApp.use("/api/plugins/*", async (c, next) => {
    const raw = c.req.header("authorization")?.replace(/^Bearer\s+/i, "") ?? "";
    const user = userByToken.get(raw);
    if (user) {
      c.set("user", user);
    }
    await next();
  });
  authedApp.route("/api/plugins", host.routers.createDispatcher());

  const plugin = createNotificationsPlugin({
    fetchImpl: options?.fetchImpl,
    providers: options?.providers,
    webhookTimeoutMs: options?.webhookTimeoutMs ?? 1_500,
    drainGraceMs: options?.drainGraceMs ?? 200,
    now: options?.now,
  });
  host.register(plugin);

  const req = (path: string, token?: string, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    if (token) headers.set("Authorization", `Bearer ${token}`);
    if (init?.body && !headers.has("Content-Type")) {
      headers.set("Content-Type", "application/json");
    }
    return Promise.resolve(authedApp.request(path, { ...init, headers }));
  };

  return { host, users, req, originalFetch };
}

function makeAgentMessage(overrides: Partial<Message> = {}): Message {
  return {
    id: `msg_${Math.random().toString(36).slice(2, 10)}`,
    orgId: "org_a",
    conversationType: "channel",
    conversationId: "chn_a1",
    senderType: "agent",
    senderId: "agt_a",
    kind: "text",
    body: "Task finished cleanly",
    metadata: {},
    replyToId: null,
    attachments: [],
    createdAt: Date.now(),
    updatedAt: Date.now(),
    ...overrides,
  };
}

async function waitFor(predicate: () => boolean, timeoutMs = 1_500): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await Bun.sleep(15);
  }
  throw new Error("Timed out waiting for condition");
}

describe("@agentx/plugin-notifications (North Star #1 isolated TDD)", () => {
  test("deduplicates events, enforces suppressNotifications & Team discussion filter, isolates org/user read state, and enforces RBAC", async () => {
    const webhookHits: Array<{ url: string; event: string; delivery: string; body: string }> = [];
    const { host, req } = createSandbox({
      fetchImpl: async (input, init) => {
        const headers = new Headers(init?.headers);
        webhookHits.push({
          url: String(input),
          event: headers.get("X-AgentX-Event") ?? "",
          delivery: headers.get("X-AgentX-Delivery") ?? "",
          body: String(init?.body ?? ""),
        });
        return new Response("ok", { status: 200 });
      },
    });

    try {
      const startRes = await host.start();
      expect(startRes.failed).toHaveLength(0);

      // 1. Auth & RBAC checks
      expect((await req("/api/plugins/notifications/orgs/org_a/inbox")).status).toBe(401);
      expect((await req("/api/plugins/notifications/orgs/org_a/inbox", "tok_charlie")).status).toBe(
        404,
      );

      const memberCreateRes = await req(
        "/api/plugins/notifications/orgs/org_a/channels",
        "tok_bob",
        {
          method: "POST",
          body: JSON.stringify({
            name: "Member Blocked",
            url: "https://hooks.example.com/blocked",
          }),
        },
      );
      expect(memberCreateRes.status).toBe(403);
      expect((await req("/api/plugins/notifications/orgs/org_a/channels", "tok_bob")).status).toBe(
        403,
      );
      expect(
        (await req("/api/plugins/notifications/orgs/org_a/deliveries", "tok_bob")).status,
      ).toBe(403);

      // Inbox exposes role capability without leaking channel management
      const aliceCapInbox = (await (
        await req("/api/plugins/notifications/orgs/org_a/inbox", "tok_alice")
      ).json()) as NotificationInboxResponse;
      expect(aliceCapInbox.canManageChannels).toBe(true);
      const bobCapInbox = (await (
        await req("/api/plugins/notifications/orgs/org_a/inbox", "tok_bob")
      ).json()) as NotificationInboxResponse;
      expect(bobCapInbox.canManageChannels).toBe(false);

      // 2. Owner creates webhook channel with secret & URL path/query token -> secret redacted, member blocked
      const createRes = await req("/api/plugins/notifications/orgs/org_a/channels", "tok_alice", {
        method: "POST",
        body: JSON.stringify({
          name: "Primary Webhook",
          url: `https://hooks.example.com/a/path-token-123/${"$\u007btitle}"}/${"$\u007bbody}"}?key=query-secret-456`,
          secret: "s3cr3t",
          events: ["agent.message.created", "agent.input.request"],
        }),
      });
      expect(createRes.status).toBe(201);
      const created = (await createRes.json()) as { channel: NotificationChannel };
      expect(created.channel.secretConfigured).toBe(true);
      expect("secret" in created.channel).toBe(false);

      // P2 #1: Nested config.url / config.secret on POST & PATCH must enforce identical length & type validation
      const nestedUrlTooLong = await req(
        `/api/plugins/notifications/orgs/org_a/channels/${created.channel.id}`,
        "tok_alice",
        {
          method: "PATCH",
          body: JSON.stringify({
            config: { url: `https://hooks.example.com/${"x".repeat(2100)}` },
          }),
        },
      );
      expect(nestedUrlTooLong.status).toBe(400);
      const nestedSecretTooLong = await req(
        `/api/plugins/notifications/orgs/org_a/channels/${created.channel.id}`,
        "tok_alice",
        {
          method: "PATCH",
          body: JSON.stringify({
            config: { secret: "k".repeat(513) },
          }),
        },
      );
      expect(nestedSecretTooLong.status).toBe(400);
      const nestedPostTooLong = await req(
        "/api/plugins/notifications/orgs/org_a/channels",
        "tok_alice",
        {
          method: "POST",
          body: JSON.stringify({
            name: "Bad Nested Create",
            enabled: false,
            config: { url: `https://hooks.example.com/${"y".repeat(2100)}` },
          }),
        },
      );
      expect(nestedPostTooLong.status).toBe(400);

      // Test channel endpoint works for owner, blocked for member & cross-org
      expect(
        (
          await req(
            `/api/plugins/notifications/orgs/org_a/channels/${created.channel.id}/test`,
            "tok_bob",
            { method: "POST" },
          )
        ).status,
      ).toBe(403);
      expect(
        (
          await req(
            `/api/plugins/notifications/orgs/org_a/channels/${created.channel.id}/test`,
            "tok_charlie",
            { method: "POST" },
          )
        ).status,
      ).toBe(404);
      const testRes = await req(
        `/api/plugins/notifications/orgs/org_a/channels/${created.channel.id}/test`,
        "tok_alice",
        { method: "POST" },
      );
      expect(testRes.status).toBe(200);
      expect(webhookHits.length).toBe(1);
      expect(JSON.parse(webhookHits[0]?.body ?? "{}").test).toBe(true);

      // PATCH omitting secret keeps secretConfigured=true; PATCH secret:"" clears it
      const patchKeep = await req(
        `/api/plugins/notifications/orgs/org_a/channels/${created.channel.id}`,
        "tok_alice",
        { method: "PATCH", body: JSON.stringify({ name: "Renamed Hook" }) },
      );
      expect(patchKeep.status).toBe(200);
      expect(
        ((await patchKeep.json()) as { channel: NotificationChannel }).channel.secretConfigured,
      ).toBe(true);

      // 3. Suppression tests (user message, v2 suppressNotifications, v1 suppress_notifications, reply to suppressed trigger, Team discussion)
      const suppressedUserMsg = makeAgentMessage({
        id: "msg_user_suppressed",
        senderType: "user",
        senderId: "usr_alice",
        metadata: { suppressNotifications: true },
      });
      await host.engine.events.emit("message.created", { message: suppressedUserMsg });
      await host.engine.events.emit("message.created", {
        message: makeAgentMessage({
          id: "msg_reply_to_suppressed",
          replyToId: suppressedUserMsg.id,
        }),
      });
      await host.engine.events.emit("message.created", {
        message: makeAgentMessage({
          id: "msg_suppressed_v2",
          metadata: { suppressNotifications: true },
        }),
      });
      await host.engine.events.emit("message.created", {
        message: makeAgentMessage({
          id: "msg_suppressed_v1",
          metadata: { suppress_notifications: true },
        }),
      });
      await host.engine.events.emit("message.created", {
        message: makeAgentMessage({
          id: "msg_team_discussion",
          metadata: {
            team: {
              sessionId: "tms_1",
              rootMessageId: "msg_root",
              leaderAgentId: "agt_a",
              phase: "discussion",
              turn: 1,
            },
          },
        }),
      });

      // None of the suppressed events should create inbox items or fire webhooks
      const emptyInbox = (await (
        await req("/api/plugins/notifications/orgs/org_a/inbox", "tok_alice")
      ).json()) as NotificationInboxResponse;
      expect(emptyInbox.items.length).toBe(0);
      expect(emptyInbox.unreadCount).toBe(0);
      expect(webhookHits.length).toBe(1); // still only the test webhook

      // 4. Normal agent reply + Team summary + input_request + DUPLICATE emissions
      const msg1 = makeAgentMessage({ id: "msg_ok_1", body: "Build succeeded" });
      const msgTeamSummary = makeAgentMessage({
        id: "msg_team_summary",
        body: "Final team verdict",
        metadata: {
          team: {
            sessionId: "tms_1",
            rootMessageId: "msg_root",
            leaderAgentId: "agt_a",
            phase: "summary",
            turn: 3,
          },
        },
      });

      await host.engine.events.emit("message.created", { message: msg1 });
      await host.engine.events.emit("message.created", { message: msg1 }); // duplicate!
      await host.engine.events.emit("message.created", { message: msgTeamSummary });
      await host.engine.events.emit("run.input_request", {
        orgId: "org_a",
        conversationType: "channel",
        conversationId: "chn_a1",
        runId: "run_1",
        agentId: "agt_a",
        questionId: "irq_dup_1",
        question: "Approve deploy?",
        options: [{ label: "Allow" }],
      });
      await host.engine.events.emit("run.input_request", {
        orgId: "org_a",
        conversationType: "channel",
        conversationId: "chn_a1",
        runId: "run_1",
        agentId: "agt_a",
        questionId: "irq_dup_1", // duplicate!
        question: "Approve deploy?",
        options: [{ label: "Allow" }],
      });

      await waitFor(() => webhookHits.length === 4); // 1 test + 3 unique events
      await Bun.sleep(40);
      expect(webhookHits.length).toBe(4);

      // 5. Full-scope unreadCount/totalCount independent of limit=1 & per-user read isolation
      const aliceLimited = (await (
        await req("/api/plugins/notifications/orgs/org_a/inbox?limit=1", "tok_alice")
      ).json()) as NotificationInboxResponse;
      expect(aliceLimited.items.length).toBe(1);
      expect(aliceLimited.totalCount).toBe(3);
      expect(aliceLimited.unreadCount).toBe(3);

      const firstId = aliceLimited.items[0]?.id;
      if (!firstId) throw new Error("Expected first inbox item");
      const markReadRes = await req(
        `/api/plugins/notifications/orgs/org_a/inbox/${firstId}/read`,
        "tok_alice",
        { method: "POST" },
      );
      expect(markReadRes.status).toBe(200);
      expect(((await markReadRes.json()) as { unreadCount: number }).unreadCount).toBe(2);

      // Cross-org cannot mark Alice's notification read
      expect(
        (
          await req(`/api/plugins/notifications/orgs/org_a/inbox/${firstId}/read`, "tok_charlie", {
            method: "POST",
          })
        ).status,
      ).toBe(404);

      // Bob (same org, different user) STILL has 3 unread!
      const bobInbox = (await (
        await req("/api/plugins/notifications/orgs/org_a/inbox", "tok_bob")
      ).json()) as NotificationInboxResponse;
      expect(bobInbox.unreadCount).toBe(3);
      expect(bobInbox.items.map((i) => i.read)).toEqual([false, false, false]);

      // Alice marks all read -> Alice=0, Bob=3
      const readAllRes = await req(
        "/api/plugins/notifications/orgs/org_a/inbox/read-all",
        "tok_alice",
        { method: "POST", body: JSON.stringify({}) },
      );
      expect(readAllRes.status).toBe(200);
      const readAllData = (await readAllRes.json()) as {
        markedCount: number;
        unreadCount: number;
      };
      expect(readAllData.markedCount).toBe(2);
      expect(readAllData.unreadCount).toBe(0);

      const bobAfterAliceReadAll = (await (
        await req("/api/plugins/notifications/orgs/org_a/inbox", "tok_bob")
      ).json()) as NotificationInboxResponse;
      expect(bobAfterAliceReadAll.unreadCount).toBe(3);

      // Alice marks firstId unread -> Alice=1
      const markUnreadRes = await req(
        `/api/plugins/notifications/orgs/org_a/inbox/${firstId}/unread`,
        "tok_alice",
        { method: "POST" },
      );
      expect(markUnreadRes.status).toBe(200);
      expect(((await markUnreadRes.json()) as { unreadCount: number }).unreadCount).toBe(1);

      // Deliveries log shows 3 delivered records
      const deliveries = (await (
        await req("/api/plugins/notifications/orgs/org_a/deliveries", "tok_alice")
      ).json()) as { deliveries: NotificationDelivery[] };
      expect(deliveries.deliveries.length).toBe(3);
      expect(
        deliveries.deliveries.every((d) => d.status === "delivered" && d.httpStatus === 200),
      ).toBe(true);
    } finally {
      await host.close();
    }
  });

  test("prevents duplicate webhook deliveries and preserves read state across plugin hot reloads and supports custom providers", async () => {
    let deliveriesSent = 0;
    const releaseHolders: Array<() => void> = [];
    const customDeliveries: string[] = [];

    const customProvider: NotifierProvider = {
      type: "custom_mock",
      validateConfig(config) {
        return { endpoint: String(config.endpoint ?? "default") };
      },
      async deliver(ctx: NotifierDeliveryContext) {
        customDeliveries.push(ctx.payload.delivery);
        return { statusCode: 202 };
      },
    };

    const { host, req } = createSandbox({
      drainGraceMs: 60,
      providers: [customProvider],
      fetchImpl: async (_input, init) => {
        deliveriesSent += 1;
        await new Promise<void>((resolve, reject) => {
          const onAbort = () => reject(new Error("aborted during reload"));
          init?.signal?.addEventListener("abort", onAbort, { once: true });
          releaseHolders.push(() => {
            init?.signal?.removeEventListener("abort", onAbort);
            resolve();
          });
        });
        return new Response("ok", { status: 200 });
      },
    });

    try {
      const startRes = await host.start();
      expect(startRes.failed).toHaveLength(0);

      // Create webhook + custom provider channel
      const chRes = await req("/api/plugins/notifications/orgs/org_a/channels", "tok_alice", {
        method: "POST",
        body: JSON.stringify({
          name: "Slow Hook",
          url: "https://hooks.example.com/slow",
          events: ["agent.message.created"],
        }),
      });
      expect(chRes.status).toBe(201);

      const customChRes = await req("/api/plugins/notifications/orgs/org_a/channels", "tok_alice", {
        method: "POST",
        body: JSON.stringify({
          type: "custom_mock",
          name: "Custom Sink",
          config: { endpoint: "sink-1" },
          events: ["agent.message.created"],
        }),
      });
      expect(customChRes.status).toBe(201);

      const msg = makeAgentMessage({ id: "msg_reload_guard", body: "In-flight notification" });
      await host.engine.events.emit("message.created", { message: msg });
      await waitFor(() => deliveriesSent === 1 && customDeliveries.length === 1);

      // Mark read before reload
      const beforeInbox = (await (
        await req("/api/plugins/notifications/orgs/org_a/inbox", "tok_alice")
      ).json()) as NotificationInboxResponse;
      expect(beforeInbox.items.length).toBe(1);
      const firstBefore = beforeInbox.items[0];
      if (!firstBefore) throw new Error("Expected notification before reload");
      await req(`/api/plugins/notifications/orgs/org_a/inbox/${firstBefore.id}/read`, "tok_alice", {
        method: "POST",
      });

      // Hot-reload plugin WHILE slow webhook is still in flight
      await host.engine.reloadPlugin(NOTIFICATIONS_PLUGIN_ID);
      for (const release of releaseHolders) release();

      // Re-emit exact same event after reload -> must NOT duplicate inbox item or resend webhook!
      await host.engine.events.emit("message.created", { message: msg });
      await Bun.sleep(40);
      expect(deliveriesSent).toBe(1);
      expect(customDeliveries.length).toBe(1);

      // Read state must persist across reload
      const afterInbox = (await (
        await req("/api/plugins/notifications/orgs/org_a/inbox", "tok_alice")
      ).json()) as NotificationInboxResponse;
      expect(afterInbox.items.length).toBe(1);
      expect(afterInbox.items[0]?.read).toBe(true);
      expect(afterInbox.unreadCount).toBe(0);

      // Slow in-flight delivery aborted during reload was settled to failed (no stuck pending rows)
      const deliveries = (await (
        await req("/api/plugins/notifications/orgs/org_a/deliveries", "tok_alice")
      ).json()) as { deliveries: NotificationDelivery[] };
      expect(deliveries.deliveries.some((d) => d.status === "pending")).toBe(false);

      // Stopping plugin cleanly unwinds HTTP routes & event listeners (LIFO)
      await host.engine.stopPlugin(NOTIFICATIONS_PLUGIN_ID);
      expect(host.engine.events.listenerCount("message.created")).toBe(0);
      expect(host.engine.events.listenerCount("run.input_request")).toBe(0);
      expect((await req("/api/plugins/notifications/orgs/org_a/inbox", "tok_alice")).status).toBe(
        404,
      );
    } finally {
      await host.close();
    }
  });

  test("enforces MAX_CHANNELS_PER_ORG capacity limit and query validation", async () => {
    const { host, req } = createSandbox();
    try {
      const startRes = await host.start();
      expect(startRes.failed).toHaveLength(0);
      expect(
        (await req("/api/plugins/notifications/orgs/org_a/inbox?limit=abc", "tok_alice")).status,
      ).toBe(400);
      expect(
        (await req("/api/plugins/notifications/orgs/org_a/inbox?unreadOnly=maybe", "tok_alice"))
          .status,
      ).toBe(400);
      expect(
        (await req("/api/plugins/notifications/orgs/org_a/inbox?eventType=unknown", "tok_alice"))
          .status,
      ).toBe(400);

      for (let i = 0; i < MAX_CHANNELS_PER_ORG; i += 1) {
        const res = await req("/api/plugins/notifications/orgs/org_a/channels", "tok_alice", {
          method: "POST",
          body: JSON.stringify({
            name: `Channel ${i}`,
            enabled: false,
            url: "",
          }),
        });
        expect(res.status).toBe(201);
      }
      const overflow = await req("/api/plugins/notifications/orgs/org_a/channels", "tok_alice", {
        method: "POST",
        body: JSON.stringify({ name: "Overflow", enabled: false, url: "" }),
      });
      expect(overflow.status).toBe(409);
    } finally {
      await host.close();
    }
  });

  test("D-40: prunes notification items and deliveries by age and per-org row cap", async () => {
    const { Database } = await import("bun:sqlite");
    const { SqlitePluginDatabase } = await import("@agentx/plugin-sdk");
    const { NOTIFICATIONS_MIGRATIONS, NotificationsStore, WebhookNotifierProvider } = await import(
      "../src/server/index.ts"
    );

    const sqlite = new Database(":memory:");
    try {
      const pluginDb = new SqlitePluginDatabase(sqlite);
      const sql = pluginDb.forPlugin("@agentx/plugin-notifications", {
        tablePrefix: "p_notifications_",
      });
      sql.migrate(NOTIFICATIONS_MIGRATIONS);
      const store = new NotificationsStore(
        sql,
        new Map([["webhook", new WebhookNotifierProvider()]]),
      );

      const ch = store.createChannel({
        orgId: "org_ret",
        type: "webhook",
        name: "Hook",
        enabled: true,
        events: ["agent.message.created"],
        config: { url: "https://example.com/hook", secret: "" },
        createdBy: "usr_1",
        now: 1000,
      });

      const now = 10_000_000_000;
      const thirtyOneDaysMs = 31 * 24 * 60 * 60 * 1000;
      // 1 expired item (>30 days old) + 3 recent items
      for (const [idx, ts] of [
        [0, now - thirtyOneDaysMs],
        [1, now - 3000],
        [2, now - 2000],
        [3, now - 1000],
      ] as const) {
        store.recordNotificationAndClaimDeliveries({
          orgId: "org_ret",
          dedupeKey: `k_${idx}`,
          eventType: "agent.message.created",
          title: `T${idx}`,
          body: `B${idx}`,
          conversationType: "channel",
          conversationId: "chn_1",
          projectId: "prj_1",
          agentId: "agt_1",
          messageId: `msg_${idx}`,
          runId: null,
          questionId: null,
          createdAt: ts,
        });
      }

      const pruned = store.pruneRetention(now, {
        maxItemsPerOrg: 2,
        maxDeliveriesPerOrg: 2,
      });
      expect(pruned.deletedItems).toBe(2); // expired item 0 + oldest recent item 1
      expect(
        store.listInbox({ orgId: "org_ret", userId: "usr_1" }).items.map((i) => i.title),
      ).toEqual(["T3", "T2"]);
      expect(store.listDeliveries({ orgId: "org_ret", channelId: ch.id })).toHaveLength(2);
    } finally {
      sqlite.close();
    }
  });
});
