import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createKernel } from "@agentx/kernel";
import { createMetricsPlugin, type MetricsRoutes } from "@agentx/plugin-metrics";
import { type AgentRuntimeProvider, hc, type RuntimeEvent } from "@agentx/plugin-sdk";
import { applyPiEvent, createPiTurnState } from "../../../plugins/runtime-pi/src/events.ts";
import { getBuiltinPlugins } from "../src/builtins.ts";

function registerPlugins(kernel: ReturnType<typeof createKernel>, now: () => number) {
  for (const plugin of getBuiltinPlugins()) {
    kernel.engine.register(
      plugin.manifest.id === "metrics" ? createMetricsPlugin({ now }) : plugin,
    );
  }
}

function createUsageTestRuntime(): AgentRuntimeProvider & {
  now(): number;
  blocked: Promise<void>;
  startBackground(): boolean;
} {
  let clock = 1_000_000;
  const blocked = Promise.withResolvers<void>();
  let bgHandler: ((sessionKey: string) => boolean) | null = null;
  const bgPayloads = new Map<string, { text: string; tokens: number }>();

  return {
    kind: "metrics-pro",
    displayName: "Metrics Pro Test Runtime",
    now: () => clock,
    blocked: blocked.promise,
    startBackground() {
      const key = bgPayloads.keys().next().value;
      return key !== undefined && Boolean(bgHandler?.(key));
    },
    onBackgroundTurn(handler) {
      bgHandler = handler;
      return () => {
        if (bgHandler === handler) bgHandler = null;
      };
    },
    async startSession(req, signal) {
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

      const session = {
        async send(input: { prompt: string }, sendSignal?: AbortSignal) {
          if (input.prompt.includes("[FAIL]")) {
            push({ type: "failed", error: "simulated provider failure" });
            return;
          }
          if (input.prompt.includes("[BLOCK]")) {
            blocked.resolve();
            await new Promise<void>((resolve) => {
              const sig = sendSignal ?? signal;
              if (sig?.aborted) {
                resolve();
                return;
              }
              sig?.addEventListener("abort", () => resolve(), { once: true });
            });
            push({ type: "canceled" });
            return;
          }

          push({ type: "delta", text: "Hello " });
          push({ type: "delta", text: input.prompt });
          push({
            type: "completed",
            text: `Hello ${input.prompt}`,
            usage: {
              model: "pro-model-v2",
              inputTokens: 200,
              cacheCreationInputTokens: 100,
              cacheReadInputTokens: 700,
              outputTokens: 80,
              reasoningOutputTokens: 20,
              totalCostUsd: 0.008,
              durationApiMs: 400,
              raw: { provider: "metrics-pro", ok: true },
            },
          });

          if (input.prompt.includes("[TRIGGER_BG]")) {
            bgPayloads.set(req.sessionKey, { text: "Background insight", tokens: 40 });
          }
        },
        async adoptBackgroundTurn() {
          const payload = bgPayloads.get(req.sessionKey);
          if (!payload) throw new Error("No background turn queued");
          bgPayloads.delete(req.sessionKey);
          push({ type: "delta", text: payload.text });
          push({
            type: "completed",
            text: payload.text,
            usage: {
              model: "pro-model-v2",
              inputTokens: 100,
              outputTokens: payload.tokens,
              totalCostUsd: 0.002,
              durationApiMs: 200,
            },
          });
        },
        async *events() {
          while (!done || queue.length > 0) {
            if (queue.length === 0) {
              await new Promise<void>((resolve) => {
                waiter = resolve;
              });
            }
            while (queue.length > 0) {
              const ev = queue.shift();
              if (ev) {
                // Advance on delivery. The two deltas and completion can all run in one real millisecond.
                clock += ev.type === "delta" ? 20 : 10;
                yield ev;
              }
            }
          }
        },
        currentSessionId: () => `mpro:${req.sessionKey}`,
        isAlive: () => true,
        async close() {
          done = true;
          waiter?.();
        },
        async respondToInputRequest() {},
      };
      return session;
    },
  };
}

describe("@agentx/plugin-metrics full Kernel + SQLite integration (M3 Batch 3)", () => {
  test("tracks real text/forum/failed/canceled/background runs, aggregates accurately, enforces cross-org isolation, survives reload and restart", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agentx-metrics-int-"));
    const dbPath = join(dir, "agentx.db");

    let kernel = createKernel({ dbPath, setupToken: "metrics-setup" });
    const runtime = createUsageTestRuntime();
    registerPlugins(kernel, runtime.now);
    kernel.runtimes.register(runtime);
    await kernel.start();
    let server = kernel.listen(0, "127.0.0.1");

    const makeClient = (port: number, token?: string) =>
      hc<MetricsRoutes>(`http://127.0.0.1:${port}/api/plugins/metrics`, {
        headers: token ? { authorization: `Bearer ${token}` } : undefined,
      });

    try {
      const alice = await kernel.auth.setupAdmin({
        setupToken: "metrics-setup",
        username: "alice",
        displayName: "Alice",
        password: "password123",
        orgName: "Org Alpha",
      });
      const pwHash = await Bun.password.hash("password123", { algorithm: "bcrypt", cost: 4 });
      const nowMs = Date.now();
      kernel.db.sqlite
        .query("INSERT INTO organizations (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)")
        .run("org_beta", "Org Beta", nowMs, nowMs);
      kernel.db.sqlite
        .query(
          "INSERT INTO users (id, username, display_name, password_hash, password_updated_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
        )
        .run("usr_bob", "bob", "Bob", pwHash, nowMs, nowMs, nowMs);
      kernel.db.sqlite
        .query("INSERT INTO org_members (org_id, user_id, role, created_at) VALUES (?, ?, ?, ?)")
        .run("org_beta", "usr_bob", "owner", nowMs);
      const bob = await kernel.auth.login("bob", "password123");

      const ws = kernel.chat.createWorkspace({
        orgId: alice.org.id,
        name: "Alpha WS",
        path: dir,
        createdBy: alice.user.id,
      });
      const project = kernel.chat.createProject({
        orgId: alice.org.id,
        name: "Metrics Project",
        workspaceId: ws.id,
        createdBy: alice.user.id,
      });
      const textChannel = kernel.chat.createChannel({
        orgId: alice.org.id,
        projectId: project.id,
        type: "text",
        name: "general",
      });
      const forumChannel = kernel.chat.createChannel({
        orgId: alice.org.id,
        projectId: project.id,
        type: "forum",
        name: "rfc",
      });
      const thread = kernel.chat.createThread({
        orgId: alice.org.id,
        projectId: project.id,
        channelId: forumChannel.id,
        title: "Observability RFC",
        createdBy: alice.user.id,
      });

      const proAgent = kernel.chat.createAgent({
        orgId: alice.org.id,
        kind: "metrics-pro",
        name: "Pro Analyst",
        handle: "pro",
        model: "pro-model-v1",
        configWorkspaceId: ws.id,
        defaultWorkspaceId: ws.id,
      });
      const fakeAgent = kernel.chat.createAgent({
        orgId: alice.org.id,
        kind: "fake",
        name: "Fake Echo",
        handle: "fakebot",
        configWorkspaceId: ws.id,
        defaultWorkspaceId: ws.id,
      });

      kernel.chat.setConversationMembers("channel", textChannel.id, [
        { agentId: proAgent.id },
        { agentId: fakeAgent.id },
      ]);
      kernel.chat.setConversationMembers("channel", forumChannel.id, [{ agentId: proAgent.id }]);

      // 1. Successful pro run + triggered background turn in text channel
      await kernel.orchestrator.sendMessage({
        orgId: alice.org.id,
        conversationType: "channel",
        conversationId: textChannel.id,
        senderId: alice.user.id,
        body: "@pro analyze [TRIGGER_BG]",
      });
      expect(await kernel.orchestrator.waitForIdle()).toBe(true);
      expect(runtime.startBackground()).toBe(true);
      expect(await kernel.orchestrator.waitForIdle()).toBe(true);

      // 2. Successful fake run in text channel
      await kernel.orchestrator.sendMessage({
        orgId: alice.org.id,
        conversationType: "channel",
        conversationId: textChannel.id,
        senderId: alice.user.id,
        body: "@fakebot hello metrics",
      });
      expect(await kernel.orchestrator.waitForIdle()).toBe(true);

      // 3. Failed pro run in forum thread
      await kernel.orchestrator.sendMessage({
        orgId: alice.org.id,
        conversationType: "thread",
        conversationId: thread.id,
        senderId: alice.user.id,
        body: "@pro [FAIL]",
      });
      expect(await kernel.orchestrator.waitForIdle()).toBe(true);

      // 4. Canceled pro run in forum thread
      const cancelHandle = await kernel.orchestrator.dispatchMessage({
        orgId: alice.org.id,
        conversationType: "thread",
        conversationId: thread.id,
        senderId: alice.user.id,
        body: "@pro [BLOCK]",
      });
      await runtime.blocked;
      await cancelHandle.cancel("user canceled");
      await cancelHandle.completion;
      expect(await kernel.orchestrator.waitForIdle()).toBe(true);

      const serverPort = server.port ?? 0;
      const aliceClient = makeClient(serverPort, alice.token);
      const bobClient = makeClient(serverPort, bob.token);
      const anonClient = makeClient(serverPort);

      // Verify all 5 runs recorded (pro text + pro bg + fake text + pro thread fail + pro thread cancel)
      const allRes = await aliceClient.projects[":projectId"].$get({
        param: { projectId: project.id },
        query: {},
      });
      expect(allRes.status).toBe(200);
      const allData = await allRes.json();
      expect(allData.metrics).toHaveLength(5);

      const completedPro = allData.metrics.filter(
        (m) => m.agentId === proAgent.id && m.status === "completed",
      );
      expect(completedPro).toHaveLength(2);
      const fgPro = completedPro.find((m) => m.outputTokens === 80);
      expect(fgPro?.model).toBe("pro-model-v2");
      expect(fgPro?.cacheHitRate).toBeCloseTo(0.7, 5);
      expect(fgPro?.tps).toBeCloseTo(200, 3); // 80 tokens / 0.4s durationApiMs
      expect(fgPro?.ttftMs).toBe(20);
      expect(fgPro?.durationMs).toBe(50);
      expect(fgPro?.projectName).toBe("Metrics Project");
      expect(fgPro?.channelName).toBe("general");

      // Background turn recorded with replyToId === "" and 40 output tokens
      const bgPro = completedPro.find((m) => m.outputTokens === 40);
      expect(bgPro?.messageId).toBe("");
      expect(bgPro?.ttftMs).toBe(20);
      expect(bgPro?.durationMs).toBe(30);
      expect(bgPro?.responseMessageId).toBeTruthy();

      // Grouped agent summary across project
      const groupRes = await aliceClient.projects[":projectId"].$get({
        param: { projectId: project.id },
        query: { group: "agent" },
      });
      expect(groupRes.status).toBe(200);
      const groupData = await groupRes.json();
      expect(groupData.metrics).toHaveLength(2);

      const proSummary = groupData.metrics.find((m) => m.agentId === proAgent.id);
      expect(proSummary?.runCount).toBe(4);
      expect(proSummary?.completedRuns).toBe(2);
      expect(proSummary?.failedRuns).toBe(1);
      expect(proSummary?.canceledRuns).toBe(1);
      expect(proSummary?.status).toBe("mixed");
      expect(proSummary?.outputTokens).toBe(120);
      expect(proSummary?.totalCostUsd).toBeCloseTo(0.01, 6);
      // Weighted TPS: (80 + 40) / (0.4 + 0.2) = 200
      expect(proSummary?.tps).toBeCloseTo(200, 3);

      // Forum thread conversation scope
      const threadRes = await aliceClient.conversations[":type"][":id"].$get({
        param: { type: "thread", id: thread.id },
        query: {},
      });
      expect(threadRes.status).toBe(200);
      const threadData = await threadRes.json();
      expect(threadData.metrics).toHaveLength(2);
      expect(threadData.metrics.map((m) => m.status).sort()).toEqual(["canceled", "failed"]);
      expect(threadData.metrics[0]?.threadTitle).toBe("Observability RFC");

      // Scopes endpoint
      const scopesRes = await aliceClient.projects[":projectId"].scopes.$get({
        param: { projectId: project.id },
      });
      expect(scopesRes.status).toBe(200);
      const scopes = await scopesRes.json();
      expect(scopes.channels).toHaveLength(2);
      expect(scopes.threads).toEqual([
        { id: thread.id, channelId: forumChannel.id, title: "Observability RFC" },
      ]);

      // Cross-org isolation & unauth checks
      expect(
        (
          await anonClient.projects[":projectId"].$get({
            param: { projectId: project.id },
            query: {},
          })
        ).status,
      ).toBe(401);
      expect(
        (
          await bobClient.projects[":projectId"].$get({
            param: { projectId: project.id },
            query: {},
          })
        ).status,
      ).toBe(404);
      expect(
        (
          await bobClient.channels[":channelId"].$get({
            param: { channelId: textChannel.id },
            query: {},
          })
        ).status,
      ).toBe(404);
      expect(
        (
          await bobClient.conversations[":type"][":id"].$get({
            param: { type: "thread", id: thread.id },
            query: {},
          })
        ).status,
      ).toBe(404);

      // Reload plugin -> no duplicate recording on next run, existing rows preserved
      await kernel.engine.reloadPlugin("metrics", createMetricsPlugin({ now: runtime.now }));
      await kernel.orchestrator.sendMessage({
        orgId: alice.org.id,
        conversationType: "channel",
        conversationId: textChannel.id,
        senderId: alice.user.id,
        body: "@fakebot after reload",
      });
      expect(await kernel.orchestrator.waitForIdle()).toBe(true);

      const afterReloadRes = await aliceClient.projects[":projectId"].$get({
        param: { projectId: project.id },
        query: { provider: "fake" },
      });
      expect(afterReloadRes.status).toBe(200);
      expect((await afterReloadRes.json()).metrics).toHaveLength(2);

      // Restart entire kernel against same SQLite DB -> historical metrics persist
      server.stop(true);
      await kernel.shutdown();

      kernel = createKernel({ dbPath, setupToken: "metrics-setup" });
      registerPlugins(kernel, runtime.now);
      await kernel.start();
      server = kernel.listen(0, "127.0.0.1");

      const restartedClient = makeClient(server.port ?? 0, alice.token);
      const persistedRes = await restartedClient.projects[":projectId"].$get({
        param: { projectId: project.id },
        query: {},
      });
      expect(persistedRes.status).toBe(200);
      expect((await persistedRes.json()).metrics).toHaveLength(6);
    } finally {
      server.stop(true);
      await kernel.shutdown();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("P1 #1: preserves reply usage, cost, messageId, and timing when metrics plugin hot-reloads during message.created", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agentx-metrics-reload-"));
    const dbPath = join(dir, "agentx.db");

    const kernel = createKernel({ dbPath, setupToken: "metrics-reload" });
    const runtime = createUsageTestRuntime();
    registerPlugins(kernel, runtime.now);
    kernel.runtimes.register(runtime);
    await kernel.start();
    const server = kernel.listen(0, "127.0.0.1");

    try {
      const alice = await kernel.auth.setupAdmin({
        setupToken: "metrics-reload",
        username: "alice",
        displayName: "Alice",
        password: "password123",
        orgName: "Org Reload",
      });
      const ws = kernel.chat.createWorkspace({
        orgId: alice.org.id,
        name: "WS",
        path: dir,
        createdBy: alice.user.id,
      });
      const project = kernel.chat.createProject({
        orgId: alice.org.id,
        name: "Reload Project",
        workspaceId: ws.id,
        createdBy: alice.user.id,
      });
      const channel = kernel.chat.createChannel({
        orgId: alice.org.id,
        projectId: project.id,
        type: "text",
        name: "reload-chan",
      });
      const proAgent = kernel.chat.createAgent({
        orgId: alice.org.id,
        kind: "metrics-pro",
        name: "Pro Reload",
        handle: "pro",
        model: "pro-model-v1",
        configWorkspaceId: ws.id,
        defaultWorkspaceId: ws.id,
      });
      kernel.chat.setConversationMembers("channel", channel.id, [{ agentId: proAgent.id }]);

      // Trigger hot reload of metrics plugin right inside agent reply's message.created listener
      let reloadsTriggered = 0;
      const disposeListener = kernel.engine.events.subscribe(
        "message.created",
        "roadmap",
        async (payload) => {
          const rec = payload as { message?: { senderType?: string } };
          if (rec.message?.senderType === "agent") {
            reloadsTriggered += 1;
            await kernel.engine.reloadPlugin("metrics", createMetricsPlugin({ now: runtime.now }));
          }
        },
      );

      // Run 1: reload listener was registered AFTER metrics
      const msg1 = await kernel.orchestrator.sendMessage({
        orgId: alice.org.id,
        conversationType: "channel",
        conversationId: channel.id,
        senderId: alice.user.id,
        body: "@pro first reload window",
      });
      expect(await kernel.orchestrator.waitForIdle()).toBe(true);

      // Run 2: now the reloaded metrics listener is registered AFTER the reload listener!
      const msg2 = await kernel.orchestrator.sendMessage({
        orgId: alice.org.id,
        conversationType: "channel",
        conversationId: channel.id,
        senderId: alice.user.id,
        body: "@pro second reload window",
      });
      expect(await kernel.orchestrator.waitForIdle()).toBe(true);
      disposeListener();

      expect(reloadsTriggered).toBe(2);

      const client = hc<MetricsRoutes>(`http://127.0.0.1:${server.port ?? 0}/api/plugins/metrics`, {
        headers: { authorization: `Bearer ${alice.token}` },
      });
      const res = await client.projects[":projectId"].$get({
        param: { projectId: project.id },
        query: {},
      });
      expect(res.status).toBe(200);
      const { metrics } = await res.json();
      expect(metrics).toHaveLength(2);

      const byMsgId = new Map(metrics.map((m) => [m.messageId, m]));
      for (const expectedUserMsgId of [msg1.id, msg2.id]) {
        const row = byMsgId.get(expectedUserMsgId);
        expect(row).toBeDefined();
        expect(row?.status).toBe("completed");
        expect(row?.outputTokens).toBe(80);
        expect(row?.inputTokens).toBe(200);
        expect(row?.totalCostUsd).toBeCloseTo(0.008, 6);
        expect(row?.cacheHitRate).toBeCloseTo(0.7, 5);
        expect(row?.model).toBe("pro-model-v2");
        expect(row?.responseMessageId).toBeTruthy();
        expect(row?.durationMs).toBe(50);
        expect(row?.ttftMs).toBe(20);
        expect(row?.tps).toBeCloseTo(200, 3);
      }
    } finally {
      server.stop(true);
      await kernel.shutdown();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("P1 #2 & R2 P1 #1: excludes tool execution, input waits, retry failures, and slow listeners while preserving post-answer short-burst and reply-only timing", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agentx-metrics-timing-"));
    const dbPath = join(dir, "agentx.db");

    let clock = 1_000_000;
    const kernel = createKernel({ dbPath, setupToken: "metrics-timing" });
    registerPlugins(kernel, () => clock);

    // Advance only when the kernel asks for the next event. This keeps each event's
    // timestamp stable until the real collector and all other listeners have handled it.
    const answers: string[] = [];
    kernel.runtimes.register({
      kind: "timing-probe",
      displayName: "Timing Probe",
      async startSession(req) {
        let prompt = "";
        let failFirstAnswer = true;
        return {
          async send(input) {
            prompt = input.prompt;
          },
          async *events(): AsyncGenerator<RuntimeEvent> {
            const usage = { inputTokens: 100, outputTokens: 100 };
            clock += 20;
            yield { type: "delta", text: "Step 1 " };
            clock += 280;

            const short = prompt.includes("[SHORT_AFTER_INPUT]");
            const toolPermission = prompt.includes("[TOOL_PERM_CONTINUED]");
            const retry = prompt.includes("[RETRY_FAILED_ANSWER]");
            const replyOnly = prompt.includes("[REPLY_ONLY_AFTER_INPUT]");
            if (!short && !toolPermission && !retry && !replyOnly) {
              yield { type: "completed", text: "Quick reply", usage };
              return;
            }

            const toolResult: RuntimeEvent = {
              type: "delta",
              text: "",
              process: [{ type: "tool_result", toolCallId: "tool_1" }],
            };
            if (short || toolPermission) {
              yield {
                type: "delta",
                text: "",
                process: [{ type: "tool_call", toolCallId: "tool_1", status: "running" }],
              };
              if (short) {
                clock += 500;
                yield toolResult;
              }
            }

            const question = short
              ? "Continue?"
              : replyOnly
                ? "Confirm?"
                : retry
                  ? "Approve?"
                  : "Allow bash?";
            yield {
              type: "input_request",
              request: { questionId: question, question, options: [{ label: "yes" }] },
            };
            if (toolPermission) {
              // The tool remains open after the user has answered.
              clock += 450;
              yield toolResult;
              clock += 20;
              yield { type: "delta", text: "Tool done" };
              clock += 280;
            } else {
              clock += short ? 600 : 500;
              if (!replyOnly) {
                yield { type: "delta", text: "Step 2" };
                clock += 50;
              }
            }
            yield { type: "completed", text: "Finished", usage };
          },
          currentSessionId: () => `timing:${req.sessionKey}`,
          isAlive: () => true,
          async close() {},
          async respondToInputRequest(questionId, answer) {
            answers.push(`${questionId} ${answer}`);
            if (questionId === "Approve?" && failFirstAnswer) {
              failFirstAnswer = false;
              throw new Error("transient answer delivery failure");
            }
          },
        };
      },
    });

    await kernel.start();
    const server = kernel.listen(0, "127.0.0.1");

    try {
      const alice = await kernel.auth.setupAdmin({
        setupToken: "metrics-timing",
        username: "alice",
        displayName: "Alice",
        password: "password123",
        orgName: "Org Timing",
      });
      const ws = kernel.chat.createWorkspace({
        orgId: alice.org.id,
        name: "WS",
        path: dir,
        createdBy: alice.user.id,
      });
      const project = kernel.chat.createProject({
        orgId: alice.org.id,
        name: "Timing Project",
        workspaceId: ws.id,
        createdBy: alice.user.id,
      });
      const channel = kernel.chat.createChannel({
        orgId: alice.org.id,
        projectId: project.id,
        type: "text",
        name: "timing-chan",
      });
      const agent = kernel.chat.createAgent({
        orgId: alice.org.id,
        kind: "timing-probe",
        name: "Timer Bot",
        handle: "timer",
        configWorkspaceId: ws.id,
        defaultWorkspaceId: ws.id,
      });
      kernel.chat.setConversationMembers("channel", channel.id, [{ agentId: agent.id }]);

      const answerFailures: string[] = [];
      const disposeInput = kernel.engine.events.subscribe(
        "run.input_request",
        "roadmap",
        async (payload) => {
          const { questionId, question } = payload as { questionId: string; question: string };
          const answer = () =>
            kernel.orchestrator.respondToInputRequest("channel", channel.id, questionId, "yes");
          if (question === "Approve?") {
            clock += 200;
            try {
              await answer();
            } catch (err) {
              answerFailures.push(String(err));
            }
            clock += 350;
          } else {
            clock += question === "Allow bash?" ? 300 : 450;
          }
          await answer();
        },
      );
      let slowReplies = 0;
      const disposeSlow = kernel.engine.events.subscribe(
        "message.created",
        "roadmap",
        (payload) => {
          const rec = payload as { message?: { senderType?: string; body?: string } };
          if (rec.message?.senderType === "agent" && rec.message.body === "Quick reply") {
            slowReplies++;
            clock += 500;
          }
        },
      );

      // Each row specifies active generation time and total time including pauses.
      const cases = [
        ["[SHORT_AFTER_INPUT]", 280 + 650, 1900],
        ["[REPLY_ONLY_AFTER_INPUT]", 280 + 500, 1250],
        ["[RETRY_FAILED_ANSWER]", 280 + 550, 1400],
        ["[TOOL_PERM_CONTINUED]", 280 + 280, 1350],
        ["simple", 280, 300],
      ] as const;
      const expected = new Map<string, { activeMs: number; elapsedMs: number }>();
      try {
        for (const [prompt, activeMs, elapsedMs] of cases) {
          const message = await kernel.orchestrator.sendMessage({
            orgId: alice.org.id,
            conversationType: "channel",
            conversationId: channel.id,
            senderId: alice.user.id,
            body: `@timer ${prompt}`,
          });
          expect(await kernel.orchestrator.waitForIdle()).toBe(true);
          expected.set(message.id, { activeMs, elapsedMs });
        }
      } finally {
        disposeInput();
        disposeSlow();
      }
      expect(answers).toEqual([
        "Continue? yes",
        "Confirm? yes",
        "Approve? yes",
        "Approve? yes",
        "Allow bash? yes",
      ]);
      expect(answerFailures).toEqual(["Error: transient answer delivery failure"]);
      expect(slowReplies).toBe(1);

      const client = hc<MetricsRoutes>(`http://127.0.0.1:${server.port ?? 0}/api/plugins/metrics`, {
        headers: { authorization: `Bearer ${alice.token}` },
      });
      const res = await client.projects[":projectId"].$get({
        param: { projectId: project.id },
        query: {},
      });
      expect(res.status).toBe(200);
      const { metrics } = await res.json();
      expect(metrics).toHaveLength(5);

      const byMsg = new Map(metrics.map((m) => [m.messageId, m]));

      for (const [messageId, { activeMs, elapsedMs }] of expected) {
        const row = byMsg.get(messageId);
        expect(row?.ttftMs).toBe(20);
        expect(row?.durationMs).toBe(elapsedMs);
        expect(row?.tps ?? 0).toBeCloseTo(100_000 / activeMs, 5);
      }
    } finally {
      server.stop(true);
      await kernel.shutdown();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 15_000);

  test("R2 P1 #2: real Pi applyPiEvent + Kernel handleDeltaEvent split (update_plan & parallel bash) preserves tool pause and standalone plan TTFT", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agentx-metrics-pi-plan-"));
    const dbPath = join(dir, "agentx.db");

    let clock = 1_000_000;
    const kernel = createKernel({ dbPath, setupToken: "metrics-pi-plan" });
    registerPlugins(kernel, () => clock);

    // Drive real Pi event conversion (applyPiEvent) through real Kernel orchestrator-runner & handleDeltaEvent
    kernel.runtimes.register({
      kind: "pi-plan-probe",
      displayName: "Pi Plan Probe",
      async startSession(req) {
        let mode = "";
        return {
          async send(input) {
            mode = input.prompt.trim();
          },
          async *events(): AsyncGenerator<RuntimeEvent> {
            const state = createPiTurnState();
            const convert = (event: Record<string, unknown>) => applyPiEvent(event, state).events;

            if (mode.includes("[STANDALONE_PLAN]")) {
              clock += 200;
              yield {
                type: "delta",
                text: "",
                plan: { steps: [{ step: "Draft RFC", status: "in_progress" }] },
              };
              clock += 300;
              yield {
                type: "completed",
                text: "Plan ready",
                usage: { inputTokens: 10, outputTokens: 50 },
              };
              return;
            }

            // Step 1: 100ms prefill + 500ms stream
            clock += 100;
            yield* convert({
              type: "message_update",
              assistantMessageEvent: { type: "text_delta", delta: "Planning..." },
            });
            clock += 500;

            if (mode.includes("[PARALLEL_BASH_AND_PLAN]")) {
              // Start bash (9000ms) and update_plan (0ms) in parallel
              yield* convert({
                type: "tool_execution_start",
                toolCallId: "bash_1",
                toolName: "bash",
                args: { command: "sleep 9" },
              });
              yield* convert({
                type: "tool_execution_start",
                toolCallId: "plan_1",
                toolName: "update_plan",
                args: { plan: [{ step: "Run command", status: "in_progress" }] },
              });
              // update_plan finishes immediately while bash still runs for 9000ms
              yield* convert({
                type: "tool_execution_end",
                toolCallId: "plan_1",
                toolName: "update_plan",
                isError: false,
              });
              clock += 9000;
              yield* convert({
                type: "tool_execution_end",
                toolCallId: "bash_1",
                toolName: "bash",
                isError: false,
              });
            } else {
              const isPlan = mode.includes("[UPDATE_PLAN]");
              const toolDurationMs = mode.includes("9000") ? 9000 : 0;
              yield* convert({
                type: "tool_execution_start",
                toolCallId: "t_1",
                toolName: isPlan ? "update_plan" : "read",
                args: isPlan
                  ? { plan: [{ step: "Check repo", status: "in_progress" }] }
                  : { path: "README.md" },
              });
              clock += toolDurationMs;
              yield* convert({
                type: "tool_execution_end",
                toolCallId: "t_1",
                toolName: isPlan ? "update_plan" : "read",
                isError: false,
              });
            }

            // Step 2: 100ms prefill + 500ms stream => total active generation = 1000ms
            clock += 100;
            yield* convert({
              type: "message_update",
              assistantMessageEvent: { type: "text_delta", delta: "Finished." },
            });
            clock += 500;
            yield {
              type: "completed",
              text: "Planning...Finished.",
              usage: { inputTokens: 100, outputTokens: 100 },
            };
          },
          currentSessionId: () => `piplan:${req.sessionKey}`,
          isAlive: () => true,
          async close() {},
          async respondToInputRequest() {},
        };
      },
    });

    await kernel.start();
    const server = kernel.listen(0, "127.0.0.1");

    try {
      const alice = await kernel.auth.setupAdmin({
        setupToken: "metrics-pi-plan",
        username: "alice",
        displayName: "Alice",
        password: "password123",
        orgName: "Org Pi Plan",
      });
      const ws = kernel.chat.createWorkspace({
        orgId: alice.org.id,
        name: "WS",
        path: dir,
        createdBy: alice.user.id,
      });
      const project = kernel.chat.createProject({
        orgId: alice.org.id,
        name: "Pi Plan Project",
        workspaceId: ws.id,
        createdBy: alice.user.id,
      });
      const channel = kernel.chat.createChannel({
        orgId: alice.org.id,
        projectId: project.id,
        type: "text",
        name: "pi-plan",
      });
      const agent = kernel.chat.createAgent({
        orgId: alice.org.id,
        kind: "pi-plan-probe",
        name: "Pi Bot",
        handle: "pibot",
        configWorkspaceId: ws.id,
        defaultWorkspaceId: ws.id,
      });
      kernel.chat.setConversationMembers("channel", channel.id, [{ agentId: agent.id }]);

      const cases = [
        "[READ] 0",
        "[READ] 9000",
        "[UPDATE_PLAN] 0",
        "[UPDATE_PLAN] 9000",
        "[PARALLEL_BASH_AND_PLAN]",
        "[STANDALONE_PLAN]",
      ] as const;

      const sentIds = new Map<string, string>();
      for (const body of cases) {
        clock += 5000;
        const msg = await kernel.orchestrator.sendMessage({
          orgId: alice.org.id,
          conversationType: "channel",
          conversationId: channel.id,
          senderId: alice.user.id,
          body: `@pibot ${body}`,
        });
        expect(await kernel.orchestrator.waitForIdle()).toBe(true);
        sentIds.set(body, msg.id);
      }

      const client = hc<MetricsRoutes>(`http://127.0.0.1:${server.port ?? 0}/api/plugins/metrics`, {
        headers: { authorization: `Bearer ${alice.token}` },
      });
      const res = await client.projects[":projectId"].$get({
        param: { projectId: project.id },
        query: {},
      });
      expect(res.status).toBe(200);
      const { metrics } = await res.json();
      expect(metrics).toHaveLength(6);

      const byMsg = new Map(metrics.map((m) => [m.messageId, m]));
      for (const key of [
        "[READ] 0",
        "[READ] 9000",
        "[UPDATE_PLAN] 0",
        "[UPDATE_PLAN] 9000",
        "[PARALLEL_BASH_AND_PLAN]",
      ]) {
        const row = byMsg.get(sentIds.get(key) ?? "");
        expect(row).toBeDefined();
        expect(row?.tps).toBeCloseTo(100, 4);
      }

      const standaloneRow = byMsg.get(sentIds.get("[STANDALONE_PLAN]") ?? "");
      expect(standaloneRow).toBeDefined();
      expect(standaloneRow?.ttftMs).toBe(200);
      expect(standaloneRow?.tps).toBeCloseTo(100, 4);
    } finally {
      server.stop(true);
      await kernel.shutdown();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
