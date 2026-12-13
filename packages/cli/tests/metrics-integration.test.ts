import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createKernel } from "@agentx/kernel";
import { createMetricsPlugin, type MetricsRoutes } from "@agentx/plugin-metrics";
import { type AgentRuntimeProvider, hc, type RuntimeEvent } from "@agentx/plugin-sdk";
import { applyPiEvent, createPiTurnState } from "../../../plugins/runtime-pi/src/events.ts";
import { getBuiltinPlugins } from "../src/builtins.ts";

function createUsageTestRuntime(): AgentRuntimeProvider {
  let failNext = false;
  let blockNext = false;
  let bgHandler: ((sessionKey: string) => boolean) | null = null;
  const bgPayloads = new Map<string, { text: string; tokens: number }>();

  return {
    kind: "metrics-pro",
    displayName: "Metrics Pro Test Runtime",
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
          if (input.prompt.includes("[FAIL]") || failNext) {
            failNext = false;
            await Bun.sleep(15);
            push({ type: "failed", error: "simulated provider failure" });
            return;
          }
          if (input.prompt.includes("[BLOCK]") || blockNext) {
            blockNext = false;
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

          await Bun.sleep(20);
          push({ type: "delta", text: "Hello " });
          await Bun.sleep(30);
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
            setTimeout(() => {
              bgPayloads.set(req.sessionKey, { text: "Background insight", tokens: 40 });
              bgHandler?.(req.sessionKey);
            }, 25);
          }
        },
        async adoptBackgroundTurn() {
          const payload = bgPayloads.get(req.sessionKey);
          if (!payload) throw new Error("No background turn queued");
          bgPayloads.delete(req.sessionKey);
          setTimeout(() => {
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
          }, 15);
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
              if (ev) yield ev;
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
    for (const plugin of getBuiltinPlugins()) {
      kernel.engine.register(plugin);
    }
    kernel.runtimes.register(createUsageTestRuntime());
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
      await kernel.orchestrator.waitForIdle();
      // Wait for background turn to fire and finish
      await Bun.sleep(120);
      await kernel.orchestrator.waitForIdle();

      // 2. Successful fake run in text channel
      await kernel.orchestrator.sendMessage({
        orgId: alice.org.id,
        conversationType: "channel",
        conversationId: textChannel.id,
        senderId: alice.user.id,
        body: "@fakebot hello metrics",
      });
      await kernel.orchestrator.waitForIdle();

      // 3. Failed pro run in forum thread
      await kernel.orchestrator.sendMessage({
        orgId: alice.org.id,
        conversationType: "thread",
        conversationId: thread.id,
        senderId: alice.user.id,
        body: "@pro [FAIL]",
      });
      await kernel.orchestrator.waitForIdle();

      // 4. Canceled pro run in forum thread
      const cancelHandle = await kernel.orchestrator.dispatchMessage({
        orgId: alice.org.id,
        conversationType: "thread",
        conversationId: thread.id,
        senderId: alice.user.id,
        body: "@pro [BLOCK]",
      });
      await Bun.sleep(25);
      await cancelHandle.cancel("user canceled");
      await cancelHandle.completion;
      await kernel.orchestrator.waitForIdle();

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
      expect(fgPro?.ttftMs).not.toBeNull();
      expect(fgPro?.projectName).toBe("Metrics Project");
      expect(fgPro?.channelName).toBe("general");

      // Background turn recorded with replyToId === "" and 40 output tokens
      const bgPro = completedPro.find((m) => m.outputTokens === 40);
      expect(bgPro?.messageId).toBe("");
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
      await kernel.engine.reloadPlugin("metrics", createMetricsPlugin());
      await kernel.orchestrator.sendMessage({
        orgId: alice.org.id,
        conversationType: "channel",
        conversationId: textChannel.id,
        senderId: alice.user.id,
        body: "@fakebot after reload",
      });
      await kernel.orchestrator.waitForIdle();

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
      for (const plugin of getBuiltinPlugins()) {
        kernel.engine.register(plugin);
      }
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
    for (const plugin of getBuiltinPlugins()) {
      kernel.engine.register(plugin);
    }
    kernel.runtimes.register(createUsageTestRuntime());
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
            await kernel.engine.reloadPlugin("metrics", createMetricsPlugin());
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
      await kernel.orchestrator.waitForIdle();

      // Run 2: now the reloaded metrics listener is registered AFTER the reload listener!
      const msg2 = await kernel.orchestrator.sendMessage({
        orgId: alice.org.id,
        conversationType: "channel",
        conversationId: channel.id,
        senderId: alice.user.id,
        body: "@pro second reload window",
      });
      await kernel.orchestrator.waitForIdle();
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
        expect(row?.durationMs).not.toBeNull();
        expect((row?.durationMs ?? 0) > 0).toBe(true);
        expect(row?.ttftMs).not.toBeNull();
        expect(row?.tps).toBeCloseTo(200, 3);
      }
    } finally {
      server.stop(true);
      await kernel.shutdown();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("P1 #2 & R2 P1 #1: excludes tool execution, input waits, retry failures, and slow listeners while preserving post-answer short-burst and reply-only timing (bounded TPS)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agentx-metrics-timing-"));
    const dbPath = join(dir, "agentx.db");

    const kernel = createKernel({ dbPath, setupToken: "metrics-timing" });
    for (const plugin of getBuiltinPlugins()) {
      kernel.engine.register(plugin);
    }

    // Custom runtime emitting NO durationApiMs/generationDurationMs so TurnTimer drives TPS
    kernel.runtimes.register({
      kind: "timing-probe",
      displayName: "Timing Probe",
      async startSession(req) {
        const queue: RuntimeEvent[] = [];
        let waiter: (() => void) | null = null;
        let done = false;
        let answerResolve: ((ans: string) => void) | null = null;
        let failFirstAnswer = false;
        const push = (ev: RuntimeEvent) => {
          queue.push(ev);
          if (ev.type === "completed" || ev.type === "failed" || ev.type === "canceled") {
            done = true;
          }
          waiter?.();
          waiter = null;
        };

        return {
          async send(input: { prompt: string }) {
            if (input.prompt.includes("[SHORT_AFTER_INPUT]")) {
              // Step 1: stream ~280ms
              await Bun.sleep(20);
              push({ type: "delta", text: "Step 1 " });
              await Bun.sleep(280);
              // Pause for a 500ms local tool call
              push({
                type: "delta",
                text: "",
                process: [{ type: "tool_call", toolCallId: "tool_1", status: "running" }],
              });
              await Bun.sleep(500);
              push({
                type: "delta",
                text: "",
                process: [{ type: "tool_result", toolCallId: "tool_1" }],
              });
              // Pause for a 450ms user input wait
              push({
                type: "input_request",
                request: { questionId: "q1", question: "Continue?", options: [{ label: "yes" }] },
              });
              await new Promise<string>((resolve) => {
                answerResolve = resolve;
              });
              // 600ms post-answer prefill + 50ms short stream (<250ms fallback -> full 650ms step)
              await Bun.sleep(600);
              push({ type: "delta", text: "Step 2 short" });
              await Bun.sleep(50);
              push({
                type: "completed",
                text: "Step 1 Step 2 short",
                usage: { inputTokens: 100, outputTokens: 100 },
              });
              return;
            }

            if (input.prompt.includes("[REPLY_ONLY_AFTER_INPUT]")) {
              // Step 1: stream ~280ms
              await Bun.sleep(20);
              push({ type: "delta", text: "Asking... " });
              await Bun.sleep(280);
              push({
                type: "input_request",
                request: { questionId: "q2", question: "Confirm?", options: [{ label: "yes" }] },
              });
              await new Promise<string>((resolve) => {
                answerResolve = resolve;
              });
              // 500ms post-answer prefill and NO text delta before completed
              await Bun.sleep(500);
              push({
                type: "completed",
                text: "Confirmed without streaming deltas",
                usage: { inputTokens: 100, outputTokens: 100 },
              });
              return;
            }

            if (input.prompt.includes("[RETRY_FAILED_ANSWER]")) {
              failFirstAnswer = true;
              // Step 1: stream ~280ms
              await Bun.sleep(20);
              push({ type: "delta", text: "Retry flow " });
              await Bun.sleep(280);
              push({
                type: "input_request",
                request: { questionId: "q3", question: "Approve?", options: [{ label: "yes" }] },
              });
              await new Promise<string>((resolve) => {
                answerResolve = resolve;
              });
              // 500ms post-answer prefill + 50ms short stream
              await Bun.sleep(500);
              push({ type: "delta", text: "Approved!" });
              await Bun.sleep(50);
              push({
                type: "completed",
                text: "Retry flow Approved!",
                usage: { inputTokens: 100, outputTokens: 100 },
              });
              return;
            }

            if (input.prompt.includes("[TOOL_PERM_CONTINUED]")) {
              // Step 1: stream ~280ms
              await Bun.sleep(20);
              push({ type: "delta", text: "Running tool " });
              await Bun.sleep(280);
              push({
                type: "delta",
                text: "",
                process: [{ type: "tool_call", toolCallId: "tool_perm", status: "running" }],
              });
              // Permission prompt while tool is open
              push({
                type: "input_request",
                request: { questionId: "q4", question: "Allow bash?", options: [{ label: "yes" }] },
              });
              await new Promise<string>((resolve) => {
                answerResolve = resolve;
              });
              // Tool continues running for 450ms AFTER permission resolved (must stay paused!)
              await Bun.sleep(450);
              push({
                type: "delta",
                text: "",
                process: [{ type: "tool_result", toolCallId: "tool_perm" }],
              });
              // Step 2: stream ~280ms
              await Bun.sleep(20);
              push({ type: "delta", text: "Tool done" });
              await Bun.sleep(280);
              push({
                type: "completed",
                text: "Running tool Tool done",
                usage: { inputTokens: 100, outputTokens: 100 },
              });
              return;
            }

            // Simple fast generation (~280ms) to verify 500ms message.created listener does not skew TPS
            await Bun.sleep(20);
            push({ type: "delta", text: "Quick " });
            await Bun.sleep(280);
            push({
              type: "completed",
              text: "Quick reply",
              usage: { inputTokens: 50, outputTokens: 100 },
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
                if (ev) yield ev;
              }
            }
          },
          currentSessionId: () => `timing:${req.sessionKey}`,
          isAlive: () => true,
          async close() {
            done = true;
            waiter?.();
          },
          async respondToInputRequest(_qid: string, ans: string) {
            if (failFirstAnswer) {
              failFirstAnswer = false;
              throw new Error("transient answer delivery failure");
            }
            answerResolve?.(ans);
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

      // Handle input_request with realistic user wait + failed-answer retry
      const disposeInput = kernel.engine.events.subscribe(
        "run.input_request",
        "roadmap",
        (payload) => {
          const rec = payload as { questionId?: string; question?: string };
          if (!rec.questionId) return;
          const qid = rec.questionId;
          if (rec.question === "Approve?") {
            setTimeout(() => {
              void kernel.orchestrator
                .respondToInputRequest("channel", channel.id, qid, "yes")
                .catch(() => {
                  setTimeout(() => {
                    void kernel.orchestrator.respondToInputRequest(
                      "channel",
                      channel.id,
                      qid,
                      "yes",
                    );
                  }, 350);
                });
            }, 200);
            return;
          }
          const delayMs = rec.question === "Allow bash?" ? 300 : 450;
          setTimeout(() => {
            void kernel.orchestrator.respondToInputRequest("channel", channel.id, qid, "yes");
          }, delayMs);
        },
      );

      // Slow 500ms message.created listener on the simple reply must NOT distort TPS
      const disposeSlow = kernel.engine.events.subscribe(
        "message.created",
        "roadmap",
        async (payload) => {
          const rec = payload as { message?: { senderType?: string; body?: string } };
          if (rec.message?.senderType === "agent" && rec.message.body === "Quick reply") {
            await Bun.sleep(500);
          }
        },
      );

      const mShort = await kernel.orchestrator.sendMessage({
        orgId: alice.org.id,
        conversationType: "channel",
        conversationId: channel.id,
        senderId: alice.user.id,
        body: "@timer [SHORT_AFTER_INPUT]",
      });
      await kernel.orchestrator.waitForIdle();

      const mReplyOnly = await kernel.orchestrator.sendMessage({
        orgId: alice.org.id,
        conversationType: "channel",
        conversationId: channel.id,
        senderId: alice.user.id,
        body: "@timer [REPLY_ONLY_AFTER_INPUT]",
      });
      await kernel.orchestrator.waitForIdle();

      const mRetry = await kernel.orchestrator.sendMessage({
        orgId: alice.org.id,
        conversationType: "channel",
        conversationId: channel.id,
        senderId: alice.user.id,
        body: "@timer [RETRY_FAILED_ANSWER]",
      });
      await kernel.orchestrator.waitForIdle();

      const mToolPerm = await kernel.orchestrator.sendMessage({
        orgId: alice.org.id,
        conversationType: "channel",
        conversationId: channel.id,
        senderId: alice.user.id,
        body: "@timer [TOOL_PERM_CONTINUED]",
      });
      await kernel.orchestrator.waitForIdle();

      const mFast = await kernel.orchestrator.sendMessage({
        orgId: alice.org.id,
        conversationType: "channel",
        conversationId: channel.id,
        senderId: alice.user.id,
        body: "@timer simple",
      });
      await kernel.orchestrator.waitForIdle();
      disposeInput();
      disposeSlow();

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

      // 1. Short stream after answer: 280ms + 650ms = ~930ms (~107.5 tok/s; NOT ~300 tok/s!)
      const shortTps = byMsg.get(mShort.id)?.tps ?? 0;
      expect(shortTps).toBeGreaterThan(85);
      expect(shortTps).toBeLessThan(130);

      // 2. Final reply only (0 text deltas after answer): 280ms + 500ms = ~780ms (~128 tok/s)
      const replyOnlyTps = byMsg.get(mReplyOnly.id)?.tps ?? 0;
      expect(replyOnlyTps).toBeGreaterThan(95);
      expect(replyOnlyTps).toBeLessThan(160);

      // 3. Failed answer retry: 280ms + 550ms = ~830ms (~120 tok/s; excludes 200ms + 350ms retry wait!)
      const retryTps = byMsg.get(mRetry.id)?.tps ?? 0;
      expect(retryTps).toBeGreaterThan(90);
      expect(retryTps).toBeLessThan(150);

      // 4. Permission prompt during open tool: 280ms + 280ms = ~560ms (~178 tok/s; excludes 300ms user + 450ms tool!)
      const toolPermTps = byMsg.get(mToolPerm.id)?.tps ?? 0;
      expect(toolPermTps).toBeGreaterThan(135);
      expect(toolPermTps).toBeLessThan(225);

      // 5. Simple run with 500ms message.created listener: ~280ms (~357 tok/s; excludes 500ms listener!)
      const fastTps = byMsg.get(mFast.id)?.tps ?? 0;
      expect(fastTps).toBeGreaterThan(240);
      expect(fastTps).toBeLessThan(480);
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
    for (const plugin of getBuiltinPlugins()) {
      kernel.engine.register(
        plugin.manifest.id === "metrics" ? createMetricsPlugin({ now: () => clock }) : plugin,
      );
    }

    // Drive real Pi event conversion (applyPiEvent) through real Kernel orchestrator-runner & handleDeltaEvent
    kernel.runtimes.register({
      kind: "pi-plan-probe",
      displayName: "Pi Plan Probe",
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
        const emitPi = async (
          rec: Record<string, unknown>,
          state: ReturnType<typeof createPiTurnState>,
        ) => {
          const applied = applyPiEvent(rec, state);
          for (const ev of applied.events) {
            push(ev);
          }
          // Let orchestrator-runner consume & emit run.delta + run.progress before advancing fake clock
          await Bun.sleep(5);
        };

        return {
          async send(input: { prompt: string }) {
            const state = createPiTurnState();
            const mode = input.prompt.trim();

            if (mode.includes("[STANDALONE_PLAN]")) {
              clock += 200;
              push({
                type: "delta",
                text: "",
                plan: { steps: [{ step: "Draft RFC", status: "in_progress" }] },
              });
              await Bun.sleep(5);
              clock += 300;
              push({
                type: "completed",
                text: "Plan ready",
                usage: { inputTokens: 10, outputTokens: 50 },
              });
              return;
            }

            // Step 1: 100ms prefill + 500ms stream
            clock += 100;
            await emitPi(
              {
                type: "message_update",
                assistantMessageEvent: { type: "text_delta", delta: "Planning..." },
              },
              state,
            );
            clock += 500;

            if (mode.includes("[PARALLEL_BASH_AND_PLAN]")) {
              // Start bash (9000ms) and update_plan (0ms) in parallel
              await emitPi(
                {
                  type: "tool_execution_start",
                  toolCallId: "bash_1",
                  toolName: "bash",
                  args: { command: "sleep 9" },
                },
                state,
              );
              await emitPi(
                {
                  type: "tool_execution_start",
                  toolCallId: "plan_1",
                  toolName: "update_plan",
                  args: { plan: [{ step: "Run command", status: "in_progress" }] },
                },
                state,
              );
              // update_plan finishes immediately while bash still runs for 9000ms
              await emitPi(
                {
                  type: "tool_execution_end",
                  toolCallId: "plan_1",
                  toolName: "update_plan",
                  isError: false,
                },
                state,
              );
              clock += 9000;
              await emitPi(
                {
                  type: "tool_execution_end",
                  toolCallId: "bash_1",
                  toolName: "bash",
                  isError: false,
                },
                state,
              );
            } else {
              const isPlan = mode.includes("[UPDATE_PLAN]");
              const toolDurationMs = mode.includes("9000") ? 9000 : 0;
              await emitPi(
                {
                  type: "tool_execution_start",
                  toolCallId: "t_1",
                  toolName: isPlan ? "update_plan" : "read",
                  args: isPlan
                    ? { plan: [{ step: "Check repo", status: "in_progress" }] }
                    : { path: "README.md" },
                },
                state,
              );
              clock += toolDurationMs;
              await emitPi(
                {
                  type: "tool_execution_end",
                  toolCallId: "t_1",
                  toolName: isPlan ? "update_plan" : "read",
                  isError: false,
                },
                state,
              );
            }

            // Step 2: 100ms prefill + 500ms stream => total active generation = 1000ms
            clock += 100;
            await emitPi(
              {
                type: "message_update",
                assistantMessageEvent: { type: "text_delta", delta: "Finished." },
              },
              state,
            );
            clock += 500;
            push({
              type: "completed",
              text: "Planning...Finished.",
              usage: { inputTokens: 100, outputTokens: 100 },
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
                if (ev) yield ev;
              }
            }
          },
          currentSessionId: () => `piplan:${req.sessionKey}`,
          isAlive: () => true,
          async close() {
            done = true;
            waiter?.();
          },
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
        await kernel.orchestrator.waitForIdle();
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
