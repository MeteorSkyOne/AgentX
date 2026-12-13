import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createKernel } from "@agentx/kernel";
import { createNotificationsPlugin, signWebhookPayload } from "@agentx/plugin-notifications";
import {
  NOTIFICATIONS_PLUGIN_ID,
  type NotificationChannel,
  type NotificationDelivery,
  type NotificationInboxResponse,
} from "@agentx/plugin-notifications/schema";
import {
  createBrowserNotificationController,
  createNotificationsClient,
} from "@agentx/plugin-notifications/web";
import fakeRuntimePlugin from "@agentx/plugin-runtime-fake";
import { createScheduledTasksPlugin } from "@agentx/plugin-scheduled-tasks";
import {
  type AgentRuntimeProvider,
  IdPrefix,
  newId,
  type PluginDefinition,
  type RuntimeEvent,
} from "@agentx/plugin-sdk";

interface CapturedWebhook {
  pathname: string;
  event: string;
  delivery: string;
  timestamp: string;
  signature: string;
  rawBody: string;
  json: Record<string, unknown>;
}

async function waitFor(predicate: () => boolean, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await Bun.sleep(20);
  }
  throw new Error("Timed out waiting for condition");
}

function createTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

async function addOrgUser(
  kernel: ReturnType<typeof createKernel>,
  params: { username: string; password: string; orgId: string; role: "owner" | "admin" | "member" },
): Promise<{ userId: string; token: string }> {
  const now = Date.now();
  const userId = newId(IdPrefix.user);
  const passwordHash = await Bun.password.hash(params.password, { algorithm: "bcrypt", cost: 4 });
  kernel.db.sqlite
    .query(
      "INSERT INTO users (id, username, display_name, password_hash, password_updated_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    )
    .run(userId, params.username, params.username, passwordHash, now, now, now);
  kernel.db.sqlite
    .query("INSERT INTO org_members (org_id, user_id, role, created_at) VALUES (?, ?, ?, ?)")
    .run(params.orgId, userId, params.role, now);
  const login = await kernel.auth.login(params.username, params.password);
  return { userId, token: login.token };
}

describe("@agentx/plugin-notifications full Kernel + SQLite + HTTP webhook integration (M3 Batch 4)", () => {
  test("delivers signed webhooks, honors scheduled-tasks suppressNotifications & Team summary, isolates orgs/users, and persists read state across restart", async () => {
    const dir = createTempDir("agentx-notif-int-");
    const dbPath = join(dir, "agentx.db");
    const workspaceDir = join(dir, "ws");

    const webhooks: CapturedWebhook[] = [];
    let forceStatus = 204;

    const webhookServer = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        const url = new URL(req.url);
        const rawBody = await req.text();
        webhooks.push({
          pathname: url.pathname,
          event: req.headers.get("x-agentx-event") ?? "",
          delivery: req.headers.get("x-agentx-delivery") ?? "",
          timestamp: req.headers.get("x-agentx-timestamp") ?? "",
          signature: req.headers.get("x-agentx-signature") ?? "",
          rawBody,
          json: JSON.parse(rawBody) as Record<string, unknown>,
        });
        return new Response(forceStatus === 204 ? null : "err", {
          status: forceStatus,
          headers: forceStatus >= 300 && forceStatus < 400 ? { Location: req.url } : undefined,
        });
      },
    });

    const webhookBase = `http://127.0.0.1:${webhookServer.port}`;
    const secret = "int-hmac-secret";

    let kernel1: ReturnType<typeof createKernel> | null = createKernel({
      dbPath,
      setupToken: "setup-notif",
    });
    kernel1.engine.register(fakeRuntimePlugin as PluginDefinition<unknown>);
    kernel1.engine.register(
      createScheduledTasksPlugin({ shellEnabled: false }) as PluginDefinition<unknown>,
    );
    kernel1.engine.register(
      createNotificationsPlugin({ webhookTimeoutMs: 2_000 }) as PluginDefinition<unknown>,
    );

    let server1: ReturnType<ReturnType<typeof createKernel>["listen"]> | null = null;
    let kernel2: ReturnType<typeof createKernel> | null = null;
    let server2: ReturnType<ReturnType<typeof createKernel>["listen"]> | null = null;

    try {
      const startRes = await kernel1.start();
      expect(startRes.failed).toHaveLength(0);
      server1 = kernel1.listen(0);
      const baseUrl1 = `http://127.0.0.1:${server1.port}`;

      // Setup Alice (Org A owner), Bob (Org A member), Charlie (Org B owner)
      const alice = await kernel1.auth.setupAdmin({
        setupToken: "setup-notif",
        username: "alice",
        displayName: "Alice",
        password: "password123",
        orgName: "Org A",
      });
      const bob = await addOrgUser(kernel1, {
        username: "bob",
        password: "password123",
        orgId: alice.org.id,
        role: "member",
      });

      const orgBId = newId(IdPrefix.org);
      const now = Date.now();
      kernel1.db.sqlite
        .query("INSERT INTO organizations (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)")
        .run(orgBId, "Org B", now, now);
      const charlie = await addOrgUser(kernel1, {
        username: "charlie",
        password: "password123",
        orgId: orgBId,
        role: "owner",
      });

      const ws = kernel1.chat.createWorkspace({
        orgId: alice.org.id,
        type: "local",
        name: "WS A",
        path: workspaceDir,
        createdBy: alice.user.id,
      });
      const project = kernel1.chat.createProject({
        orgId: alice.org.id,
        name: "Alpha",
        workspaceId: ws.id,
        createdBy: alice.user.id,
      });
      const channel = kernel1.chat.createChannel({
        orgId: alice.org.id,
        projectId: project.id,
        type: "text",
        name: "general",
      });
      let leadTurns = 0;
      const teamRuntime: AgentRuntimeProvider = {
        kind: "team-fake",
        displayName: "Team Fake Runtime",
        async startSession(req) {
          const queue: RuntimeEvent[] = [];
          let waiter: (() => void) | null = null;
          let done = false;
          const push = (ev: RuntimeEvent) => {
            queue.push(ev);
            if (ev.type === "completed" || ev.type === "failed" || ev.type === "canceled") {
              done = true;
            }
            waiter?.();
            waiter = null;
          };
          return {
            async send() {
              done = false;
              const isLead = req.sessionKey.endsWith(teamLead.id);
              if (isLead) leadTurns += 1;
              const reply =
                isLead && leadTurns === 1
                  ? "Let's check.\n@worker verify release"
                  : isLead
                    ? "Final team verdict: ship it"
                    : "Worker verified all checks";
              push({ type: "delta", text: reply });
              push({ type: "completed", text: reply });
            },
            events() {
              return {
                async *[Symbol.asyncIterator]() {
                  while (!done || queue.length > 0) {
                    while (queue.length === 0 && !done) {
                      await new Promise<void>((resolve) => {
                        waiter = resolve;
                      });
                    }
                    const ev = queue.shift();
                    if (ev) yield ev;
                  }
                },
              };
            },
            currentSessionId: () => `tf:${req.sessionKey}`,
            isAlive: () => true,
            async close() {
              done = true;
              waiter?.();
            },
            async respondToInputRequest() {},
          };
        },
      };
      kernel1.runtimes.register(teamRuntime);
      const lead = kernel1.chat.createAgent({
        orgId: alice.org.id,
        kind: "fake",
        name: "Lead Bot",
        handle: "lead",
        configWorkspaceId: ws.id,
      });
      const teamLead = kernel1.chat.createAgent({
        orgId: alice.org.id,
        kind: "team-fake",
        name: "Team Lead",
        handle: "tlead",
        configWorkspaceId: ws.id,
      });
      const worker = kernel1.chat.createAgent({
        orgId: alice.org.id,
        kind: "team-fake",
        name: "Worker Bot",
        handle: "worker",
        configWorkspaceId: ws.id,
      });
      kernel1.chat.setConversationMembers("channel", channel.id, [
        { agentId: lead.id },
        { agentId: teamLead.id },
        { agentId: worker.id },
      ]);

      const aliceNotif = createNotificationsClient(
        () => alice.token,
        `${baseUrl1}/api/plugins/notifications`,
      );
      const bobNotif = createNotificationsClient(
        () => bob.token,
        `${baseUrl1}/api/plugins/notifications`,
      );

      // 1. RBAC & org isolation over real HTTP
      const bobCreateResp = await fetch(
        `${baseUrl1}/api/plugins/notifications/orgs/${alice.org.id}/channels`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${bob.token}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ name: "No", url: `${webhookBase}/x` }),
        },
      );
      expect(bobCreateResp.status).toBe(403);

      const bobListChannelsResp = await fetch(
        `${baseUrl1}/api/plugins/notifications/orgs/${alice.org.id}/channels`,
        { headers: { Authorization: `Bearer ${bob.token}` } },
      );
      expect(bobListChannelsResp.status).toBe(403);

      const bobDeliveriesResp = await fetch(
        `${baseUrl1}/api/plugins/notifications/orgs/${alice.org.id}/deliveries`,
        { headers: { Authorization: `Bearer ${bob.token}` } },
      );
      expect(bobDeliveriesResp.status).toBe(403);

      const charlieInboxResp = await fetch(
        `${baseUrl1}/api/plugins/notifications/orgs/${alice.org.id}/inbox`,
        { headers: { Authorization: `Bearer ${charlie.token}` } },
      );
      expect(charlieInboxResp.status).toBe(404);

      // 2. Owner creates webhook channel with path & query credentials & tests success (200) and failure (502)
      const ch: NotificationChannel = await aliceNotif.createChannel(alice.org.id, {
        name: "Real Hook",
        url: `${webhookBase}/hook/path-secret-xyz/\${title}/\${body}?api_key=query-secret-999`,
        secret,
        enabled: true,
        events: ["agent.message.created", "agent.input.request"],
      });
      expect(ch.secretConfigured).toBe(true);

      // Confirm member STILL cannot read channel URL or query credentials after creation
      const bobReadAfterCreate = await fetch(
        `${baseUrl1}/api/plugins/notifications/orgs/${alice.org.id}/channels`,
        { headers: { Authorization: `Bearer ${bob.token}` } },
      );
      expect(bobReadAfterCreate.status).toBe(403);
      const bobReadText = await bobReadAfterCreate.text();
      expect(bobReadText).not.toContain("path-secret-xyz");
      expect(bobReadText).not.toContain("query-secret-999");

      const testOk = await aliceNotif.testChannel(alice.org.id, ch.id);
      expect(testOk.ok).toBe(true);
      expect(testOk.statusCode).toBe(204);
      expect(webhooks.length).toBe(1);
      const testHook = webhooks[0];
      if (!testHook) throw new Error("Expected test webhook");
      expect(testHook.signature).toBe(
        signWebhookPayload(secret, testHook.timestamp, testHook.rawBody),
      );
      expect(testHook.json.test).toBe(true);

      forceStatus = 500;
      const failTestRes = await fetch(
        `${baseUrl1}/api/plugins/notifications/orgs/${alice.org.id}/channels/${ch.id}/test`,
        { method: "POST", headers: { Authorization: `Bearer ${alice.token}` } },
      );
      expect(failTestRes.status).toBe(502);
      forceStatus = 204;
      webhooks.length = 0;

      // 3. Scheduled task with notify=false MUST suppress inbox & webhooks; notify=true MUST notify
      const createTask = async (name: string, notify: boolean, prompt: string) => {
        const res = await fetch(
          `${baseUrl1}/api/plugins/scheduled-tasks/projects/${project.id}/tasks`,
          {
            method: "POST",
            headers: {
              Authorization: `Bearer ${alice.token}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({
              name,
              kind: "agent_prompt",
              schedule: "0 0 1 1 *",
              timezone: "UTC",
              enabled: true,
              conversationType: "channel",
              conversationId: channel.id,
              agentId: lead.id,
              prompt,
              notify,
            }),
          },
        );
        expect(res.status).toBe(201);
        return (await res.json()) as { task: { id: string } };
      };

      const silentTask = await createTask("Silent Cron", false, "Silent scheduled check");
      const runSilent = await fetch(
        `${baseUrl1}/api/plugins/scheduled-tasks/tasks/${silentTask.task.id}/run`,
        { method: "POST", headers: { Authorization: `Bearer ${alice.token}` } },
      );
      expect(runSilent.status).toBe(200);
      await kernel1.orchestrator.waitForIdle(3_000);
      await Bun.sleep(60);

      expect((await aliceNotif.listInbox(alice.org.id)).totalCount).toBe(0);
      expect(webhooks.length).toBe(0);

      const loudTask = await createTask("Loud Cron", true, "Loud scheduled alert");
      const runLoud = await fetch(
        `${baseUrl1}/api/plugins/scheduled-tasks/tasks/${loudTask.task.id}/run`,
        { method: "POST", headers: { Authorization: `Bearer ${alice.token}` } },
      );
      expect(runLoud.status).toBe(200);
      await kernel1.orchestrator.waitForIdle(3_000);
      await waitFor(() => webhooks.length === 1);

      const loudHook = webhooks[0];
      if (!loudHook) throw new Error("Expected loud cron webhook");
      expect(loudHook.event).toBe("agent.message.created");
      expect(loudHook.pathname).toContain("/hook/path-secret-xyz/Lead%20Bot/");
      expect(loudHook.signature).toBe(
        signWebhookPayload(secret, loudHook.timestamp, loudHook.rawBody),
      );

      // 4. Real input_request event notifies and delivers signed webhook
      const inputMsg = await kernel1.orchestrator.sendMessage({
        orgId: alice.org.id,
        conversationType: "channel",
        conversationId: channel.id,
        senderId: alice.user.id,
        targetAgentIds: [lead.id],
        body: "[ask] Approve production deploy?",
      });
      expect(inputMsg.id).toBeTruthy();
      await waitFor(() => webhooks.some((w) => w.event === "agent.input.request"));
      const pendingQs = kernel1.orchestrator.listPendingInputRequests("channel", channel.id);
      expect(pendingQs.length).toBe(1);
      const firstQuestion = pendingQs[0];
      if (!firstQuestion) throw new Error("Expected pending question");
      await kernel1.orchestrator.respondToInputRequest(
        "channel",
        channel.id,
        firstQuestion.questionId,
        "Yes",
      );
      await kernel1.orchestrator.waitForIdle(3_000);
      await waitFor(() => webhooks.length === 3); // loud cron + input_request + final reply

      // 5. Real Team /discuss: intermediate turns suppressed, ONLY summary notifies!
      const beforeTeamCount = webhooks.length;
      await kernel1.orchestrator.sendMessage({
        orgId: alice.org.id,
        conversationType: "channel",
        conversationId: channel.id,
        senderId: alice.user.id,
        body: "/discuss @tlead @worker Evaluate release",
      });
      await kernel1.orchestrator.waitForIdle(4_000);
      await waitFor(() => webhooks.length === beforeTeamCount + 1);
      await Bun.sleep(60);
      expect(webhooks.length).toBe(beforeTeamCount + 1);
      expect(webhooks[beforeTeamCount]?.rawBody).toContain("Final team verdict");

      // Verify only 1 request is made on HTTP 307 redirect, recorded as failed, and never retried after reload
      forceStatus = 307;
      webhooks.length = 0;
      await kernel1.orchestrator.sendMessage({
        orgId: alice.org.id,
        conversationType: "channel",
        conversationId: channel.id,
        senderId: alice.user.id,
        targetAgentIds: [lead.id],
        body: "redirect check",
      });
      await kernel1.orchestrator.waitForIdle(3_000);
      await waitFor(() => webhooks.length === 1);
      await Bun.sleep(80);
      expect(webhooks.length).toBe(1);
      const deliveriesAfterRedir = await aliceNotif.listDeliveries(alice.org.id);
      expect(deliveriesAfterRedir[0]?.status).toBe("failed");
      expect(deliveriesAfterRedir[0]?.httpStatus).toBe(307);
      expect(deliveriesAfterRedir[0]?.error).not.toContain("path-secret-xyz");
      expect(deliveriesAfterRedir[0]?.error).not.toContain("query-secret-999");

      // Reload plugin after failed redirect delivery -> must NOT re-deliver
      await kernel1.engine.reloadPlugin(NOTIFICATIONS_PLUGIN_ID);
      await Bun.sleep(80);
      expect(webhooks.length).toBe(1);
      forceStatus = 204;

      // Verify Alice vs Bob read isolation before restart
      const aliceBefore = await aliceNotif.listInbox(alice.org.id);
      const bobBefore = await bobNotif.listInbox(alice.org.id);
      expect(aliceBefore.totalCount).toBe(5);
      expect(aliceBefore.unreadCount).toBe(5);
      expect(bobBefore.unreadCount).toBe(5);

      const firstNotifId = aliceBefore.items[0]?.id;
      if (!firstNotifId) throw new Error("Expected first notification");
      const marked = await aliceNotif.markRead(alice.org.id, firstNotifId);
      expect(marked.item.read).toBe(true);
      expect(marked.unreadCount).toBe(4);
      expect((await bobNotif.listInbox(alice.org.id)).unreadCount).toBe(5);

      // 6. Full server restart: read states, channels (with secret), and deliveries persist
      server1.stop(true);
      server1 = null;
      await kernel1.shutdown();
      kernel1 = null;

      kernel2 = createKernel({
        dbPath,
        setupToken: "setup-notif",
      });
      kernel2.engine.register(fakeRuntimePlugin as PluginDefinition<unknown>);
      kernel2.engine.register(
        createNotificationsPlugin({ webhookTimeoutMs: 2_000 }) as PluginDefinition<unknown>,
      );
      const start2 = await kernel2.start();
      expect(start2.failed).toHaveLength(0);
      server2 = kernel2.listen(0);
      const baseUrl2 = `http://127.0.0.1:${server2.port}`;

      const aliceNotif2 = createNotificationsClient(
        () => alice.token,
        `${baseUrl2}/api/plugins/notifications`,
      );
      const bobNotif2 = createNotificationsClient(
        () => bob.token,
        `${baseUrl2}/api/plugins/notifications`,
      );

      const aliceAfterRestart: NotificationInboxResponse = await aliceNotif2.listInbox(
        alice.org.id,
      );
      const bobAfterRestart: NotificationInboxResponse = await bobNotif2.listInbox(alice.org.id);
      expect(aliceAfterRestart.totalCount).toBe(5);
      expect(aliceAfterRestart.unreadCount).toBe(4);
      expect(aliceAfterRestart.items.find((i) => i.id === firstNotifId)?.read).toBe(true);
      expect(bobAfterRestart.unreadCount).toBe(5);

      const channelsAfterRestart = await aliceNotif2.listChannels(alice.org.id);
      expect(channelsAfterRestart.length).toBe(1);
      expect(channelsAfterRestart[0]?.secretConfigured).toBe(true);

      const deliveriesAfterRestart: NotificationDelivery[] = await aliceNotif2.listDeliveries(
        alice.org.id,
      );
      expect(deliveriesAfterRestart.length).toBe(5);
      expect(deliveriesAfterRestart.filter((d) => d.status === "delivered").length).toBe(4);
      expect(deliveriesAfterRestart.filter((d) => d.status === "failed").length).toBe(1);
    } finally {
      server1?.stop(true);
      server2?.stop(true);
      if (kernel1) await kernel1.shutdown();
      if (kernel2) await kernel2.shutdown();
      webhookServer.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("hot-reloading notifications during message.created and in-flight webhook never causes duplicate deliveries", async () => {
    const dir = createTempDir("agentx-notif-reload-");
    const dbPath = join(dir, "agentx.db");
    const workspaceDir = join(dir, "ws");

    let hitCount = 0;
    const webhookServer = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch() {
        hitCount += 1;
        await Bun.sleep(100);
        return new Response("ok", { status: 200 });
      },
    });

    const kernel = createKernel({
      dbPath,
      setupToken: "setup-reload",
    });
    kernel.engine.register(fakeRuntimePlugin as PluginDefinition<unknown>);
    kernel.engine.register(
      createNotificationsPlugin({
        webhookTimeoutMs: 2_000,
        drainGraceMs: 250,
      }) as PluginDefinition<unknown>,
    );
    let server: ReturnType<typeof kernel.listen> | null = null;

    try {
      const startRes = await kernel.start();
      expect(startRes.failed).toHaveLength(0);
      server = kernel.listen(0);
      const baseUrl = `http://127.0.0.1:${server.port}`;

      const alice = await kernel.auth.setupAdmin({
        setupToken: "setup-reload",
        username: "alice",
        displayName: "Alice",
        password: "password123",
        orgName: "Org Reload",
      });
      const ws = kernel.chat.createWorkspace({
        orgId: alice.org.id,
        type: "local",
        name: "WS",
        path: workspaceDir,
        createdBy: alice.user.id,
      });
      const project = kernel.chat.createProject({
        orgId: alice.org.id,
        name: "Proj",
        workspaceId: ws.id,
        createdBy: alice.user.id,
      });
      const channel = kernel.chat.createChannel({
        orgId: alice.org.id,
        projectId: project.id,
        type: "text",
        name: "general",
      });
      const agent = kernel.chat.createAgent({
        orgId: alice.org.id,
        kind: "fake",
        name: "Echo",
        handle: "echo",
        configWorkspaceId: ws.id,
      });
      kernel.chat.setConversationMembers("channel", channel.id, [{ agentId: agent.id }]);

      const client = createNotificationsClient(
        () => alice.token,
        `${baseUrl}/api/plugins/notifications`,
      );
      await client.createChannel(alice.org.id, {
        name: "Slow Hook",
        url: `http://127.0.0.1:${webhookServer.port}/slow`,
        events: ["agent.message.created"],
      });

      // Trigger reload concurrently during message.created for the first agent reply
      let reloadedOnce = false;
      const offReload = kernel.engine.events.subscribe(
        "message.created",
        "__test_reloader__",
        async (payload) => {
          const msg = (payload as { message?: { senderType?: string } })?.message;
          if (!reloadedOnce && msg?.senderType === "agent") {
            reloadedOnce = true;
            await kernel.engine.reloadPlugin(NOTIFICATIONS_PLUGIN_ID);
          }
        },
      );

      await kernel.orchestrator.sendMessage({
        orgId: alice.org.id,
        conversationType: "channel",
        conversationId: channel.id,
        senderId: alice.user.id,
        body: "First turn during reload",
      });
      await kernel.orchestrator.waitForIdle(3_000);
      offReload();

      await waitFor(() => hitCount >= 1);
      await Bun.sleep(150);
      expect(hitCount).toBe(1);

      const inboxAfterFirst = await client.listInbox(alice.org.id);
      expect(inboxAfterFirst.totalCount).toBe(1);

      // Subsequent turn after reload still delivers exactly once (no duplicate listeners)
      await kernel.orchestrator.sendMessage({
        orgId: alice.org.id,
        conversationType: "channel",
        conversationId: channel.id,
        senderId: alice.user.id,
        body: "Second turn after reload",
      });
      await kernel.orchestrator.waitForIdle(3_000);
      await waitFor(() => hitCount === 2);
      await Bun.sleep(120);
      expect(hitCount).toBe(2);

      const inboxAfterSecond = await client.listInbox(alice.org.id);
      expect(inboxAfterSecond.totalCount).toBe(2);
      const deliveries = await client.listDeliveries(alice.org.id);
      expect(deliveries.length).toBe(2);
      expect(deliveries.every((d) => d.status === "delivered")).toBe(true);
    } finally {
      server?.stop(true);
      await kernel.shutdown();
      webhookServer.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("R1 P1 #2: suppresses replies to silent user triggers (v2 & v1 flags without replyMetadata) created during reload drain or plugin stop gap", async () => {
    const dir = createTempDir("agentx-notif-silent-reload-");
    const dbPath = join(dir, "agentx.db");
    const workspaceDir = join(dir, "ws");

    let hitCount = 0;
    const webhookServer = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch() {
        hitCount += 1;
        await Bun.sleep(160);
        return new Response("ok", { status: 200 });
      },
    });

    const kernel = createKernel({
      dbPath,
      setupToken: "setup-silent-reload",
    });
    kernel.engine.register(fakeRuntimePlugin as PluginDefinition<unknown>);
    kernel.engine.register(
      createNotificationsPlugin({
        webhookTimeoutMs: 2_000,
        drainGraceMs: 250,
      }) as PluginDefinition<unknown>,
    );
    let server: ReturnType<typeof kernel.listen> | null = null;

    try {
      const startRes = await kernel.start();
      expect(startRes.failed).toHaveLength(0);
      server = kernel.listen(0);
      const baseUrl = `http://127.0.0.1:${server.port}`;

      const alice = await kernel.auth.setupAdmin({
        setupToken: "setup-silent-reload",
        username: "alice",
        displayName: "Alice",
        password: "password123",
        orgName: "Org Silent Reload",
      });
      const ws = kernel.chat.createWorkspace({
        orgId: alice.org.id,
        type: "local",
        name: "WS",
        path: workspaceDir,
        createdBy: alice.user.id,
      });
      const project = kernel.chat.createProject({
        orgId: alice.org.id,
        name: "Proj",
        workspaceId: ws.id,
        createdBy: alice.user.id,
      });
      const channel = kernel.chat.createChannel({
        orgId: alice.org.id,
        projectId: project.id,
        type: "text",
        name: "general",
      });
      const agent = kernel.chat.createAgent({
        orgId: alice.org.id,
        kind: "fake",
        name: "Echo",
        handle: "echo",
        configWorkspaceId: ws.id,
      });
      kernel.chat.setConversationMembers("channel", channel.id, [{ agentId: agent.id }]);

      const client = createNotificationsClient(
        () => alice.token,
        `${baseUrl}/api/plugins/notifications`,
      );
      await client.createChannel(alice.org.id, {
        name: "Slow Hook",
        url: `http://127.0.0.1:${webhookServer.port}/slow`,
        events: ["agent.message.created"],
      });

      // 1. Trigger a normal message so webhook stays in flight, then reload notifications
      await kernel.orchestrator.sendMessage({
        orgId: alice.org.id,
        conversationType: "channel",
        conversationId: channel.id,
        senderId: alice.user.id,
        body: "hold",
      });
      await waitFor(() => hitCount === 1);

      let reloadDone = false;
      const reloadPromise = kernel.engine.reloadPlugin(NOTIFICATIONS_PLUGIN_ID).then(() => {
        reloadDone = true;
      });
      await Bun.sleep(20); // plugin is now draining

      // Hold agent reply until reload completes, while posting silent user messages WITHOUT replyMetadata
      const offDelay = kernel.engine.hooks.register(
        "run.beforeStart",
        "__delay_reply__",
        async (ctx) => {
          while (!reloadDone) await Bun.sleep(10);
          return ctx;
        },
      );

      await kernel.orchestrator.sendMessage({
        orgId: alice.org.id,
        conversationType: "channel",
        conversationId: channel.id,
        senderId: alice.user.id,
        body: "private-v2-drain",
        metadata: { suppressNotifications: true },
      });
      await kernel.orchestrator.sendMessage({
        orgId: alice.org.id,
        conversationType: "channel",
        conversationId: channel.id,
        senderId: alice.user.id,
        body: "private-v1-drain",
        metadata: { suppress_notifications: true },
      });

      await reloadPromise;
      offDelay();
      await kernel.orchestrator.waitForIdle(3_000);
      await Bun.sleep(200);

      // 2. Also test completely stopped plugin listen gap (parent lookup via chat.getMessage)
      await kernel.engine.stopPlugin(NOTIFICATIONS_PLUGIN_ID);
      let restarted = false;
      const offStopDelay = kernel.engine.hooks.register(
        "run.beforeStart",
        "__delay_stop_gap__",
        async (ctx) => {
          while (!restarted) await Bun.sleep(10);
          return ctx;
        },
      );
      await kernel.orchestrator.sendMessage({
        orgId: alice.org.id,
        conversationType: "channel",
        conversationId: channel.id,
        senderId: alice.user.id,
        body: "private-stop-gap",
        metadata: { suppressNotifications: true },
      });
      await kernel.engine.startPlugin(NOTIFICATIONS_PLUGIN_ID);
      restarted = true;
      offStopDelay();
      await kernel.orchestrator.waitForIdle(3_000);
      await Bun.sleep(200);

      // Only the initial "hold" message may exist in inbox & webhooks
      const inbox = await client.listInbox(alice.org.id);
      expect(inbox.totalCount).toBe(1);
      expect(inbox.items.map((i) => i.body)).toEqual(["Fake reply: hold"]);
      expect(hitCount).toBe(1);
    } finally {
      server?.stop(true);
      await kernel.shutdown();
      webhookServer.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("P1 #1 (R2): browser notifications over real WS suppress silent triggers across client reconnect/reload, work with zero webhooks, and stay org-isolated", async () => {
    const dir = createTempDir("agentx-notif-ws-");
    const dbPath = join(dir, "agentx.db");
    const workspaceDir = join(dir, "ws");

    const kernel = createKernel({ dbPath, setupToken: "setup-ws" });
    kernel.engine.register(fakeRuntimePlugin as PluginDefinition<unknown>);
    kernel.engine.register(createNotificationsPlugin() as PluginDefinition<unknown>);

    let server: ReturnType<ReturnType<typeof createKernel>["listen"]> | null = null;
    let wsA: WebSocket | null = null;
    let wsB: WebSocket | null = null;

    const openWs = (baseUrl: string, token: string) =>
      new Promise<{
        ws: WebSocket;
        frames: Array<{ type: string; orgId?: string; payload: unknown }>;
      }>((resolve, reject) => {
        const frames: Array<{ type: string; orgId?: string; payload: unknown }> = [];
        const ws = new WebSocket(`${baseUrl.replace("http", "ws")}/api/ws?token=${token}`);
        ws.addEventListener("open", () => resolve({ ws, frames }));
        ws.addEventListener("error", () => reject(new Error("WS failed to open")));
        ws.addEventListener("message", (ev) => {
          frames.push(
            JSON.parse(String(ev.data)) as { type: string; orgId?: string; payload: unknown },
          );
        });
      });

    try {
      const startRes = await kernel.start();
      expect(startRes.failed).toHaveLength(0);
      server = kernel.listen(0);
      const baseUrl = `http://127.0.0.1:${server.port}`;

      const alice = await kernel.auth.setupAdmin({
        setupToken: "setup-ws",
        username: "alice",
        displayName: "Alice",
        password: "password123",
        orgName: "Org A",
      });
      const orgBId = newId(IdPrefix.org);
      const now = Date.now();
      kernel.db.sqlite
        .query("INSERT INTO organizations (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)")
        .run(orgBId, "Org B", now, now);
      const charlie = await addOrgUser(kernel, {
        username: "charlie",
        password: "password123",
        orgId: orgBId,
        role: "owner",
      });

      const wsRec = kernel.chat.createWorkspace({
        orgId: alice.org.id,
        type: "local",
        name: "WS",
        path: workspaceDir,
        createdBy: alice.user.id,
      });
      const project = kernel.chat.createProject({
        orgId: alice.org.id,
        name: "Alpha",
        workspaceId: wsRec.id,
        createdBy: alice.user.id,
      });
      const channel = kernel.chat.createChannel({
        orgId: alice.org.id,
        projectId: project.id,
        type: "text",
        name: "general",
      });
      const bot = kernel.chat.createAgent({
        orgId: alice.org.id,
        kind: "fake",
        name: "Fake Bot",
        handle: "bot",
        configWorkspaceId: wsRec.id,
      });
      kernel.chat.setConversationMembers("channel", channel.id, [{ agentId: bot.id }]);

      // Hold the silent reply until after a fresh WS connects (simulates browser page reload!)
      let releaseSilentReply = false;
      const offHold = kernel.engine.hooks.register(
        "run.beforeStart",
        "__hold_reload__",
        async (ctx) => {
          while (!releaseSilentReply) await Bun.sleep(10);
          return ctx;
        },
      );

      await kernel.orchestrator.sendMessage({
        orgId: alice.org.id,
        conversationType: "channel",
        conversationId: channel.id,
        senderId: alice.user.id,
        body: "private-before-reload",
        metadata: { suppressNotifications: true },
      });
      await kernel.orchestrator.sendMessage({
        orgId: alice.org.id,
        conversationType: "channel",
        conversationId: channel.id,
        senderId: alice.user.id,
        body: "private-v1-before-reload",
        metadata: { suppress_notifications: true },
      });

      // Fresh browser WS connects AFTER both silent triggers were already sent (0 webhook channels!)
      const connA = await openWs(baseUrl, alice.token);
      const connB = await openWs(baseUrl, charlie.token);
      wsA = connA.ws;
      wsB = connB.ws;

      const shownA: Array<{ title: string; body: string; tag: string }> = [];
      class FakeBrowserNotification {
        static permission: NotificationPermission = "granted";
        static async requestPermission(): Promise<NotificationPermission> {
          return "granted";
        }
        onclick: (() => void) | null = null;
        constructor(title: string, options?: NotificationOptions) {
          shownA.push({ title, body: options?.body ?? "", tag: options?.tag ?? "" });
        }
      }
      const controllerA = createBrowserNotificationController({
        Notification: FakeBrowserNotification as unknown as typeof Notification,
        document: { hidden: true, hasFocus: () => false },
      });

      releaseSilentReply = true;
      offHold();
      await kernel.orchestrator.waitForIdle(4_000);

      // Send a normal public prompt (and an input_request prompt) after reload
      await kernel.orchestrator.sendMessage({
        orgId: alice.org.id,
        conversationType: "channel",
        conversationId: channel.id,
        senderId: alice.user.id,
        body: "public-after-reload",
      });
      await kernel.orchestrator.waitForIdle(4_000);

      await waitFor(() =>
        connA.frames.some(
          (f) =>
            f.type === "plugin.custom" &&
            (f.payload as { name?: string })?.name === "notification.created",
        ),
      );
      await Bun.sleep(150);

      // Feed every real WS frame from Org A into the browser notification controller
      for (const frame of connA.frames) {
        controllerA.handleEvent(frame);
      }

      // Only the public reply fired a browser alert; BOTH silent replies were suppressed!
      expect(shownA).toHaveLength(1);
      expect(shownA[0]?.title).toBe("Fake Bot");
      expect(shownA[0]?.body).toBe("Fake reply: public-after-reload");
      expect(shownA[0]?.tag.startsWith("agentx:msg_")).toBe(true);

      // Org B WS client received ZERO plugin.custom frames from Org A
      const orgBNotifFrames = connB.frames.filter((f) => f.type === "plugin.custom");
      expect(orgBNotifFrames).toHaveLength(0);
    } finally {
      wsA?.close();
      wsB?.close();
      server?.stop(true);
      await kernel.shutdown();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
