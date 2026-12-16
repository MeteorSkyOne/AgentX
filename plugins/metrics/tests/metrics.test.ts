import { describe, expect, test } from "bun:test";
import {
  type AuthServiceContract,
  type ChatServiceContract,
  hc,
  type User,
} from "@agentx/plugin-sdk";
import { createTestHost } from "@agentx/plugin-sdk/testing";
import { Hono } from "hono";
import { createMetricsPlugin, type MetricsRoutes } from "../src/server/index.ts";
import { computeOverviewStats } from "../src/web/format.ts";

function makeFixtureServices() {
  const userAlice: User = {
    id: "usr_alice",
    username: "alice",
    displayName: "Alice",
    createdAt: 1,
    updatedAt: 1,
  };
  const userBob: User = {
    id: "usr_bob",
    username: "bob",
    displayName: "Bob",
    createdAt: 1,
    updatedAt: 1,
  };

  const projects = new Map([
    [
      "prj_1",
      {
        id: "prj_1",
        orgId: "org_1",
        name: "Alpha Project",
        workspaceId: "ws_1",
        createdBy: "usr_alice",
        createdAt: 1,
        updatedAt: 1,
      },
    ],
    [
      "prj_2",
      {
        id: "prj_2",
        orgId: "org_2",
        name: "Other Org Project",
        workspaceId: "ws_2",
        createdBy: "usr_bob",
        createdAt: 1,
        updatedAt: 1,
      },
    ],
  ]);

  const channels = new Map([
    [
      "ch_text",
      {
        id: "ch_text",
        orgId: "org_1",
        projectId: "prj_1",
        type: "text" as const,
        name: "general",
        settings: { teamMaxBatches: 3, teamMaxRuns: 10 },
        archivedAt: null,
        createdAt: 1,
        updatedAt: 1,
      },
    ],
    [
      "ch_forum",
      {
        id: "ch_forum",
        orgId: "org_1",
        projectId: "prj_1",
        type: "forum" as const,
        name: "ideas",
        settings: { teamMaxBatches: 3, teamMaxRuns: 10 },
        archivedAt: null,
        createdAt: 1,
        updatedAt: 1,
      },
    ],
    [
      "ch_other",
      {
        id: "ch_other",
        orgId: "org_2",
        projectId: "prj_2",
        type: "text" as const,
        name: "secret",
        settings: { teamMaxBatches: 3, teamMaxRuns: 10 },
        archivedAt: null,
        createdAt: 1,
        updatedAt: 1,
      },
    ],
  ]);

  const threads = new Map([
    [
      "thr_1",
      {
        id: "thr_1",
        orgId: "org_1",
        projectId: "prj_1",
        channelId: "ch_forum",
        title: "Launch Plan",
        createdBy: "usr_alice",
        archivedAt: null,
        createdAt: 1,
        updatedAt: 1,
      },
    ],
  ]);

  const agents = new Map([
    [
      "agt_claude",
      {
        id: "agt_claude",
        orgId: "org_1",
        kind: "claude",
        name: "Claude Engineer",
        handle: "claude",
        description: "",
        model: "claude-sonnet-4",
        effort: "",
        systemPrompt: "",
        systemPromptMode: "append" as const,
        configWorkspaceId: "ws_1",
        defaultWorkspaceId: "ws_1",
        flags: { enabled: true, fastMode: false, yoloMode: false },
        env: {},
        mcpConfig: { disabledTools: [], disabledPlugins: [] },
        runtimeConfig: {},
        createdAt: 1,
        updatedAt: 1,
      },
    ],
    [
      "agt_codex",
      {
        id: "agt_codex",
        orgId: "org_1",
        kind: "codex",
        name: "Codex Reviewer",
        handle: "codex",
        description: "",
        model: "gpt-5-codex",
        effort: "",
        systemPrompt: "",
        systemPromptMode: "append" as const,
        configWorkspaceId: "ws_1",
        defaultWorkspaceId: "ws_1",
        flags: { enabled: true, fastMode: false, yoloMode: false },
        env: {},
        mcpConfig: { disabledTools: [], disabledPlugins: [] },
        runtimeConfig: {},
        createdAt: 1,
        updatedAt: 1,
      },
    ],
  ]);

  const auth: AuthServiceContract = {
    isOrgMember: (userId, orgId) =>
      (userId === "usr_alice" && orgId === "org_1") || (userId === "usr_bob" && orgId === "org_2"),
    listOrganizationsForUser: (userId) =>
      userId === "usr_alice"
        ? [{ id: "org_1", name: "Org 1", createdAt: 1, updatedAt: 1 }]
        : [{ id: "org_2", name: "Org 2", createdAt: 1, updatedAt: 1 }],
  };

  const chat: ChatServiceContract = {
    getWorkspace: () => null,
    listWorkspaces: () => [],
    getProject: (id) => projects.get(id) ?? null,
    listProjects: (orgId) => Array.from(projects.values()).filter((p) => p.orgId === orgId),
    getChannel: (id) => channels.get(id) ?? null,
    listChannels: (projectId) =>
      Array.from(channels.values()).filter((c) => c.projectId === projectId),
    getThread: (id) => threads.get(id) ?? null,
    listThreads: (channelId) =>
      Array.from(threads.values()).filter((t) => t.channelId === channelId),
    resolveConversationOrgId: (type, id) =>
      type === "channel" ? (channels.get(id)?.orgId ?? null) : (threads.get(id)?.orgId ?? null),
    resolveConversationProject: (type, id) => {
      const pid = type === "channel" ? channels.get(id)?.projectId : threads.get(id)?.projectId;
      return pid ? (projects.get(pid) ?? null) : null;
    },
    getAgent: (id) => agents.get(id) ?? null,
    listAgents: (orgId) => Array.from(agents.values()).filter((a) => a.orgId === orgId),
  };

  return { userAlice, userBob, auth, chat };
}

describe("@agentx/plugin-metrics (North Star #1 TDD)", () => {
  test("collects completed/failed/canceled/mid-flight runs, aggregates by agent, hydrates scopes, enforces org isolation & validation, and unwinds cleanly on reload", async () => {
    const host = createTestHost();
    const { userAlice, userBob, auth, chat } = makeFixtureServices();
    host.engine.provideHostService("auth", auth);
    host.engine.provideHostService("chat", chat);

    let clock = 100_000;
    const now = () => clock;

    const app = new Hono<{ Variables: { user?: User } }>();
    app.use("/api/plugins/*", async (c, next) => {
      const token = c.req.header("authorization");
      if (token === "Bearer alice") c.set("user", userAlice);
      if (token === "Bearer bob") c.set("user", userBob);
      await next();
    });
    app.route("/api/plugins", host.routers.createDispatcher());

    const plugin = createMetricsPlugin({ now });
    host.register(plugin);
    const startResult = await host.start();
    expect(startResult.failed).toHaveLength(0);

    const makeClient = (bearer?: string) =>
      hc<MetricsRoutes>("http://localhost/api/plugins/metrics", {
        fetch: (input: RequestInfo | URL, init?: RequestInit) => {
          const req = new Request(input, init);
          if (bearer) req.headers.set("authorization", `Bearer ${bearer}`);
          return Promise.resolve(app.fetch(req));
        },
      });

    const aliceClient = makeClient("alice");
    const bobClient = makeClient("bob");
    const anonClient = makeClient();

    try {
      // Run 1: Completed run on text channel (empty plan delta ignored for TTFT)
      clock = 100_000;
      await host.engine.events.emit("run.started", {
        orgId: "org_1",
        conversationType: "channel",
        conversationId: "ch_text",
        runId: "run_1",
        agentId: "agt_claude",
      });
      clock = 100_200;
      await host.engine.events.emit("run.delta", {
        orgId: "org_1",
        conversationType: "channel",
        conversationId: "ch_text",
        runId: "run_1",
        agentId: "agt_claude",
        text: "",
      });
      clock = 100_500;
      await host.engine.events.emit("run.delta", {
        orgId: "org_1",
        conversationType: "channel",
        conversationId: "ch_text",
        runId: "run_1",
        agentId: "agt_claude",
        text: "Hello",
      });
      clock = 102_500;
      await host.engine.events.emit("message.created", {
        orgId: "org_1",
        conversationType: "channel",
        conversationId: "ch_text",
        message: {
          id: "msg_rep_1",
          orgId: "org_1",
          conversationType: "channel",
          conversationId: "ch_text",
          senderType: "agent",
          senderId: "agt_claude",
          kind: "text",
          body: "Hello world",
          content: {},
          metadata: {
            runId: "run_1",
            usage: {
              model: "claude-sonnet-4",
              inputTokens: 200,
              cacheCreationInputTokens: 100,
              cacheReadInputTokens: 700,
              outputTokens: 100,
              totalCostUsd: 0.01,
            },
          },
          attachments: [],
          replyToId: "msg_usr_1",
          createdAt: 102_500,
          updatedAt: 102_500,
        },
      });
      await host.engine.events.emit("run.completed", {
        orgId: "org_1",
        conversationType: "channel",
        conversationId: "ch_text",
        runId: "run_1",
        agentId: "agt_claude",
        messageId: "msg_rep_1",
      });

      // Run 2: Failed run for same agent on forum thread (tests mixed status + thread scope)
      clock = 105_000;
      await host.engine.events.emit("run.started", {
        orgId: "org_1",
        conversationType: "thread",
        conversationId: "thr_1",
        runId: "run_2",
        agentId: "agt_claude",
      });
      clock = 106_000;
      const scope = {
        orgId: "org_1",
        conversationType: "thread" as const,
        conversationId: "thr_1",
      };
      await host.engine.events.emit("message.created", {
        ...scope,
        message: {
          ...scope,
          id: "msg_rep_2",
          senderType: "agent",
          senderId: "agt_claude",
          kind: "text",
          body: "partial",
          content: {},
          metadata: { runId: "run_2", error: "boom" },
          attachments: [],
          replyToId: "msg_usr_2",
          createdAt: clock,
          updatedAt: clock,
        },
      });
      // A reload can happen before the terminal event. The reply already indicates failure.
      const snapshot = await aliceClient.projects[":projectId"].$get({
        param: { projectId: "prj_1" },
        query: {},
      });
      expect((await snapshot.json()).metrics.find((m) => m.runId === "run_2")?.status).toBe(
        "failed",
      );
      await host.engine.events.emit("run.failed", {
        orgId: "org_1",
        conversationType: "thread",
        conversationId: "thr_1",
        runId: "run_2",
        agentId: "agt_claude",
        error: "boom",
        persisted: true,
      });

      // Run 3: Completed Codex run on forum thread
      clock = 110_000;
      await host.engine.events.emit("run.started", {
        orgId: "org_1",
        conversationType: "thread",
        conversationId: "thr_1",
        runId: "run_3",
        agentId: "agt_codex",
      });
      clock = 110_400;
      await host.engine.events.emit("run.delta", {
        orgId: "org_1",
        conversationType: "thread",
        conversationId: "thr_1",
        runId: "run_3",
        agentId: "agt_codex",
        text: "Reviewing",
      });
      clock = 111_400;
      await host.engine.events.emit("message.created", {
        orgId: "org_1",
        conversationType: "thread",
        conversationId: "thr_1",
        message: {
          id: "msg_rep_3",
          orgId: "org_1",
          conversationType: "thread",
          conversationId: "thr_1",
          senderType: "agent",
          senderId: "agt_codex",
          kind: "text",
          body: "LGTM",
          content: {},
          metadata: {
            runId: "run_3",
            usage: {
              model: "gpt-5-codex",
              inputTokens: 1000,
              cachedInputTokens: 600,
              outputTokens: 50,
              reasoningOutputTokens: 20,
              totalTokens: 1050,
              totalCostUsd: 0.005,
            },
          },
          attachments: [],
          replyToId: "msg_usr_3",
          createdAt: 111_400,
          updatedAt: 111_400,
        },
      });
      await host.engine.events.emit("run.completed", {
        orgId: "org_1",
        conversationType: "thread",
        conversationId: "thr_1",
        runId: "run_3",
        agentId: "agt_codex",
        messageId: "msg_rep_3",
      });

      // Run 4: Canceled run on text channel
      clock = 115_000;
      await host.engine.events.emit("run.started", {
        orgId: "org_1",
        conversationType: "channel",
        conversationId: "ch_text",
        runId: "run_4",
        agentId: "agt_codex",
      });
      clock = 115_300;
      await host.engine.events.emit("run.canceled", {
        orgId: "org_1",
        conversationType: "channel",
        conversationId: "ch_text",
        runId: "run_4",
        agentId: "agt_codex",
      });

      // Run 5: Mid-flight completion (missed run.started) still persists token usage cleanly
      clock = 120_000;
      await host.engine.events.emit("message.created", {
        orgId: "org_1",
        conversationType: "channel",
        conversationId: "ch_text",
        message: {
          id: "msg_rep_5",
          orgId: "org_1",
          conversationType: "channel",
          conversationId: "ch_text",
          senderType: "agent",
          senderId: "agt_claude",
          kind: "text",
          body: "Late start reply",
          content: {},
          metadata: {
            runId: "run_5",
            usage: {
              model: "claude-opus-4",
              inputTokens: 300,
              outputTokens: 150,
              durationMs: 1500,
            },
          },
          attachments: [],
          replyToId: "msg_usr_5",
          createdAt: 120_000,
          updatedAt: 120_000,
        },
      });
      await host.engine.events.emit("run.completed", {
        orgId: "org_1",
        conversationType: "channel",
        conversationId: "ch_text",
        runId: "run_5",
        agentId: "agt_claude",
        messageId: "msg_rep_5",
      });

      // 1. Raw project runs
      const rawRes = await aliceClient.projects[":projectId"].$get({
        param: { projectId: "prj_1" },
        query: {},
      });
      expect(rawRes.status).toBe(200);
      const rawData = await rawRes.json();
      expect(rawData.metrics).toHaveLength(5);
      const run1 = rawData.metrics.find((m) => m.runId === "run_1");
      expect(run1?.ttftMs).toBe(500);
      expect(run1?.durationMs).toBe(2500);
      expect(run1?.tps).toBeCloseTo(50, 5);
      expect(run1?.cacheHitRate).toBeCloseTo(0.7, 5);
      expect(run1?.projectName).toBe("Alpha Project");
      expect(run1?.channelName).toBe("general");
      expect(run1?.messageId).toBe("msg_usr_1");
      expect(run1?.responseMessageId).toBe("msg_rep_1");

      const run3 = rawData.metrics.find((m) => m.runId === "run_3");
      expect(run3?.threadTitle).toBe("Launch Plan");
      expect(run3?.channelName).toBe("ideas");

      // 2. Agent-grouped project summary
      const groupedRes = await aliceClient.projects[":projectId"].$get({
        param: { projectId: "prj_1" },
        query: { group: "agent" },
      });
      expect(groupedRes.status).toBe(200);
      const groupedData = await groupedRes.json();
      expect(groupedData.metrics).toHaveLength(2);

      const claudeSummary = groupedData.metrics.find((m) => m.agentId === "agt_claude");
      expect(claudeSummary?.runCount).toBe(3);
      expect(claudeSummary?.completedRuns).toBe(2);
      expect(claudeSummary?.failedRuns).toBe(1);
      expect(claudeSummary?.canceledRuns).toBe(0);
      expect(claudeSummary?.status).toBe("mixed");
      expect(claudeSummary?.model).toBe("mixed");
      expect(claudeSummary?.inputTokens).toBe(500);
      expect(claudeSummary?.outputTokens).toBe(250);
      // Aggregated cache hit rate: 700 / (500 + 100 + 700) = 700/1300
      expect(claudeSummary?.cacheHitRate).toBeCloseTo(700 / 1300, 5);
      // Weighted TPS: (100 + 150) / (2.0 + 1.5) = 250 / 3.5
      expect(claudeSummary?.tps).toBeCloseTo(250 / 3.5, 4);

      const codexSummary = groupedData.metrics.find((m) => m.agentId === "agt_codex");
      expect(codexSummary?.runCount).toBe(2);
      expect(codexSummary?.completedRuns).toBe(1);
      expect(codexSummary?.canceledRuns).toBe(1);
      expect(codexSummary?.status).toBe("mixed");
      expect(codexSummary?.model).toBe("gpt-5-codex");

      // 3. Provider filter (including legacy alias normalization)
      const claudeOnlyRes = await aliceClient.projects[":projectId"].$get({
        param: { projectId: "prj_1" },
        query: { provider: "claude-persistent" },
      });
      expect(claudeOnlyRes.status).toBe(200);
      expect((await claudeOnlyRes.json()).metrics).toHaveLength(3);

      // 4. Channel & Conversation scopes
      const chForumRes = await aliceClient.channels[":channelId"].$get({
        param: { channelId: "ch_forum" },
        query: {},
      });
      expect(chForumRes.status).toBe(200);
      expect((await chForumRes.json()).metrics).toHaveLength(2);

      const threadConvRes = await aliceClient.conversations[":type"][":id"].$get({
        param: { type: "thread", id: "thr_1" },
        query: { group: "agent" },
      });
      expect(threadConvRes.status).toBe(200);
      expect((await threadConvRes.json()).metrics).toHaveLength(2);

      // 5. Project scopes endpoint
      const scopesRes = await aliceClient.projects[":projectId"].scopes.$get({
        param: { projectId: "prj_1" },
      });
      expect(scopesRes.status).toBe(200);
      const scopesData = await scopesRes.json();
      expect(scopesData.channels.map((c) => c.id).sort()).toEqual(["ch_forum", "ch_text"]);
      expect(scopesData.threads).toEqual([
        { id: "thr_1", channelId: "ch_forum", title: "Launch Plan" },
      ]);

      // 6. Auth & cross-org isolation (401 unauth, 404 cross-org without leaking existence)
      const unauthRes = await anonClient.projects[":projectId"].$get({
        param: { projectId: "prj_1" },
        query: {},
      });
      expect(unauthRes.status).toBe(401);

      const bobProjectRes = await bobClient.projects[":projectId"].$get({
        param: { projectId: "prj_1" },
        query: {},
      });
      expect(bobProjectRes.status).toBe(404);

      const bobScopesRes = await bobClient.projects[":projectId"].scopes.$get({
        param: { projectId: "prj_1" },
      });
      expect(bobScopesRes.status).toBe(404);

      const bobChannelRes = await bobClient.channels[":channelId"].$get({
        param: { channelId: "ch_text" },
        query: {},
      });
      expect(bobChannelRes.status).toBe(404);

      const bobConvRes = await bobClient.conversations[":type"][":id"].$get({
        param: { type: "thread", id: "thr_1" },
        query: {},
      });
      expect(bobConvRes.status).toBe(404);

      // 7. Strict query validation (400)
      const badLimitRes = await aliceClient.projects[":projectId"].$get({
        param: { projectId: "prj_1" },
        query: { limit: "-5" },
      });
      expect(badLimitRes.status).toBe(400);

      const badGroupRes = await aliceClient.projects[":projectId"].$get({
        param: { projectId: "prj_1" },
        query: { group: "invalid" },
      });
      expect(badGroupRes.status).toBe(400);

      const badProviderRes = await aliceClient.projects[":projectId"].$get({
        param: { projectId: "prj_1" },
        query: { provider: "../bad" },
      });
      expect(badProviderRes.status).toBe(400);

      const badConvTypeRes = await aliceClient.conversations[":type"][":id"].$get({
        param: { type: "dm", id: "ch_text" },
        query: {},
      });
      expect(badConvTypeRes.status).toBe(400);

      // 8. Reload LIFO cleanup: listeners unwound cleanly, zero duplicate listeners, data persists
      const listenersBefore = host.engine.events.listenerCount();
      await host.engine.reloadPlugin("metrics", createMetricsPlugin({ now }));
      expect(host.engine.events.listenerCount()).toBe(listenersBefore);

      const afterReloadRes = await aliceClient.projects[":projectId"].$get({
        param: { projectId: "prj_1" },
        query: {},
      });
      expect(afterReloadRes.status).toBe(200);
      expect((await afterReloadRes.json()).metrics).toHaveLength(5);

      await host.engine.stopPlugin("metrics");
      expect(host.engine.events.listenerCount()).toBe(0);
    } finally {
      await host.close();
    }
  });

  test("excludes durationless mid-flight runs from weighted TPS numerator so TPS is never inflated", async () => {
    const host = createTestHost();
    const { userAlice, auth, chat } = makeFixtureServices();
    host.engine.provideHostService("auth", auth);
    host.engine.provideHostService("chat", chat);

    let clock = 200_000;
    const now = () => clock;

    const app = new Hono<{ Variables: { user?: User } }>();
    app.use("/api/plugins/*", async (c, next) => {
      c.set("user", userAlice);
      await next();
    });
    app.route("/api/plugins", host.routers.createDispatcher());

    host.register(createMetricsPlugin({ now }));
    await host.start();

    const client = hc<MetricsRoutes>("http://localhost/api/plugins/metrics", {
      fetch: (input: RequestInfo | URL, init?: RequestInit) =>
        Promise.resolve(app.fetch(new Request(input, init))),
    });

    try {
      // Run A: 100 output tokens over 2.0s => 50 TPS
      clock = 200_000;
      await host.engine.events.emit("run.started", {
        orgId: "org_1",
        conversationType: "channel",
        conversationId: "ch_text",
        runId: "run_a",
        agentId: "agt_claude",
      });
      clock = 200_500;
      await host.engine.events.emit("run.delta", {
        orgId: "org_1",
        conversationType: "channel",
        conversationId: "ch_text",
        runId: "run_a",
        agentId: "agt_claude",
        text: "A",
      });
      clock = 202_500;
      await host.engine.events.emit("message.created", {
        orgId: "org_1",
        conversationType: "channel",
        conversationId: "ch_text",
        message: {
          id: "msg_a",
          orgId: "org_1",
          conversationType: "channel",
          conversationId: "ch_text",
          senderType: "agent",
          senderId: "agt_claude",
          kind: "text",
          body: "A",
          content: {},
          metadata: { runId: "run_a", usage: { outputTokens: 100, inputTokens: 50 } },
          attachments: [],
          replyToId: "u_a",
          createdAt: 202_500,
          updatedAt: 202_500,
        },
      });
      await host.engine.events.emit("run.completed", {
        orgId: "org_1",
        conversationType: "channel",
        conversationId: "ch_text",
        runId: "run_a",
        agentId: "agt_claude",
        messageId: "msg_a",
      });

      // Run B: missed run.started AND no durationMs => 1000 output tokens with 0s known duration
      clock = 205_000;
      await host.engine.events.emit("message.created", {
        orgId: "org_1",
        conversationType: "channel",
        conversationId: "ch_text",
        message: {
          id: "msg_b",
          orgId: "org_1",
          conversationType: "channel",
          conversationId: "ch_text",
          senderType: "agent",
          senderId: "agt_claude",
          kind: "text",
          body: "B",
          content: {},
          metadata: { runId: "run_b", usage: { outputTokens: 1000, inputTokens: 100 } },
          attachments: [],
          replyToId: "u_b",
          createdAt: 205_000,
          updatedAt: 205_000,
        },
      });
      await host.engine.events.emit("run.completed", {
        orgId: "org_1",
        conversationType: "channel",
        conversationId: "ch_text",
        runId: "run_b",
        agentId: "agt_claude",
        messageId: "msg_b",
      });

      const res = await client.projects[":projectId"].$get({
        param: { projectId: "prj_1" },
        query: { group: "agent" },
      });
      expect(res.status).toBe(200);
      const data = await res.json();
      expect(data.metrics).toHaveLength(1);
      // Total output tokens still includes both runs (1100), while TPS stays accurate at 50 (not 550!)
      expect(data.metrics[0]?.outputTokens).toBe(1100);
      expect(data.metrics[0]?.tps).toBeCloseTo(50, 5);
    } finally {
      await host.close();
    }
  });

  test("P1 #3 & P2 #1/#2: computes sample-weighted TTFT, full-scope overview independent of LIMIT, and distinguishes explicit zero cost/tokens from NULL", async () => {
    const host = createTestHost();
    const { userAlice, auth, chat } = makeFixtureServices();
    host.engine.provideHostService("auth", auth);
    host.engine.provideHostService("chat", chat);

    let clock = 300_000;
    const now = () => clock;

    const app = new Hono<{ Variables: { user?: User } }>();
    app.use("/api/plugins/*", async (c, next) => {
      c.set("user", userAlice);
      await next();
    });
    app.route("/api/plugins", host.routers.createDispatcher());

    host.register(createMetricsPlugin({ now }));
    await host.start();

    const client = hc<MetricsRoutes>("http://localhost/api/plugins/metrics", {
      fetch: (input: RequestInfo | URL, init?: RequestInit) =>
        Promise.resolve(app.fetch(new Request(input, init))),
    });

    try {
      const emitCompleted = async (params: {
        runId: string;
        agentId: string;
        ttftMs: number;
        totalTokens: number;
        totalCostUsd: number;
        inputTokens?: number;
        outputTokens?: number;
        cachedInputTokens?: number;
      }) => {
        const start = clock;
        await host.engine.events.emit("run.started", {
          orgId: "org_1",
          conversationType: "channel",
          conversationId: "ch_text",
          runId: params.runId,
          agentId: params.agentId,
        });
        clock = start + params.ttftMs;
        await host.engine.events.emit("run.delta", {
          orgId: "org_1",
          conversationType: "channel",
          conversationId: "ch_text",
          runId: params.runId,
          agentId: params.agentId,
          text: "ok",
        });
        clock = start + params.ttftMs + 300;
        await host.engine.events.emit("message.created", {
          orgId: "org_1",
          conversationType: "channel",
          conversationId: "ch_text",
          message: {
            id: `msg_${params.runId}`,
            orgId: "org_1",
            conversationType: "channel",
            conversationId: "ch_text",
            senderType: "agent",
            senderId: params.agentId,
            kind: "text",
            body: "ok",
            content: {},
            metadata: {
              runId: params.runId,
              usage: {
                inputTokens: params.inputTokens ?? 20,
                outputTokens: params.outputTokens ?? 10,
                totalTokens: params.totalTokens,
                totalCostUsd: params.totalCostUsd,
                ...(params.cachedInputTokens !== undefined
                  ? { cachedInputTokens: params.cachedInputTokens }
                  : {}),
              },
            },
            attachments: [],
            replyToId: `usr_${params.runId}`,
            createdAt: clock,
            updatedAt: clock,
          },
        });
        await host.engine.events.emit("run.completed", {
          orgId: "org_1",
          conversationType: "channel",
          conversationId: "ch_text",
          runId: params.runId,
          agentId: params.agentId,
          messageId: `msg_${params.runId}`,
        });
        clock += 1000;
      };

      // Agent A (claude): 1 completed run with TTFT=1000ms + 1 failed run with TTFT=null
      await emitCompleted({
        runId: "r_a_1",
        agentId: "agt_claude",
        ttftMs: 1000,
        totalTokens: 30,
        totalCostUsd: 0,
        inputTokens: 0,
        outputTokens: 0,
        cachedInputTokens: 0,
      });
      await host.engine.events.emit("run.started", {
        orgId: "org_1",
        conversationType: "channel",
        conversationId: "ch_text",
        runId: "r_a_fail",
        agentId: "agt_claude",
      });
      clock += 200;
      await host.engine.events.emit("run.failed", {
        orgId: "org_1",
        conversationType: "channel",
        conversationId: "ch_text",
        runId: "r_a_fail",
        agentId: "agt_claude",
        error: "failed before first token",
        persisted: false,
      });
      clock += 1000;

      // Agent B (codex): 99 completed runs, each TTFT=10ms, 30 tokens, explicit $0 cost
      for (let i = 0; i < 99; i++) {
        await emitCompleted({
          runId: `r_b_${i}`,
          agentId: "agt_codex",
          ttftMs: 10,
          totalTokens: 30,
          totalCostUsd: 0,
        });
      }

      // Total: 101 runs (100 completed with TTFT samples, 1 failed without TTFT), 3000 tokens, explicit $0.0000 cost
      const groupedRes = await client.projects[":projectId"].$get({
        param: { projectId: "prj_1" },
        query: { group: "agent", limit: "100" },
      });
      expect(groupedRes.status).toBe(200);
      const groupedBody = (await groupedRes.json()) as {
        metrics: Array<{
          agentId: string;
          runCount?: number;
          ttftMs: number | null;
          ttftSumMs?: number | null;
          ttftSampleCount?: number;
          inputTokens: number | null;
          outputTokens: number | null;
          cachedInputTokens: number | null;
          totalTokens: number | null;
          totalCostUsd: number | null;
        }>;
        overview?: {
          totalRuns: number;
          completedRuns: number;
          failedRuns: number;
          canceledRuns: number;
          totalTokens: number | null;
          totalCostUsd: number | null;
          ttftSumMs: number | null;
          ttftSampleCount: number;
          avgTtftMs: number | null;
        };
      };

      const rawRes = await client.projects[":projectId"].$get({
        param: { projectId: "prj_1" },
        query: { limit: "100" },
      });
      expect(rawRes.status).toBe(200);
      const rawBody = (await rawRes.json()) as typeof groupedBody;

      // P2 #1: Raw list is paginated to 100 rows, while overview reflects all 101 runs identically in both views
      expect(rawBody.metrics).toHaveLength(100);
      expect(groupedBody.overview).toEqual({
        totalRuns: 101,
        completedRuns: 100,
        failedRuns: 1,
        canceledRuns: 0,
        totalTokens: 3000,
        totalCostUsd: 0,
        ttftSumMs: 1990,
        ttftSampleCount: 100,
        avgTtftMs: 20,
      });
      expect(rawBody.overview).toEqual(groupedBody.overview);

      // P1 #3: Grouped agent rows expose exact TTFT sample sum & count (ignoring failed run without TTFT)
      const claudeRow = groupedBody.metrics.find((m) => m.agentId === "agt_claude");
      const codexRow = groupedBody.metrics.find((m) => m.agentId === "agt_codex");
      expect(claudeRow?.runCount).toBe(2);
      expect(claudeRow?.ttftSumMs).toBe(1000);
      expect(claudeRow?.ttftSampleCount).toBe(1);
      expect(codexRow?.runCount).toBe(99);
      expect(codexRow?.ttftSumMs).toBe(990);
      expect(codexRow?.ttftSampleCount).toBe(99);

      // Client-side computeOverviewStats also uses ttftSumMs / ttftSampleCount -> 20ms (NOT 505ms!)
      const clientOverview = computeOverviewStats(groupedBody.metrics as never, true);
      expect(clientOverview.avgTtftMs).toBe(20);
      expect(clientOverview.totalCostUsd).toBe(0);

      // P2 #2: Explicit zero cost/tokens preserved as 0 (NOT null!)
      expect(claudeRow?.totalCostUsd).toBe(0);
      expect(claudeRow?.inputTokens).toBe(0);
      expect(claudeRow?.outputTokens).toBe(0);
      expect(claudeRow?.cachedInputTokens).toBe(0);
      expect(codexRow?.totalCostUsd).toBe(0);

      // Contrast: thread scope with a failed run having ALL NULL usage returns NULL (NOT 0!)
      await host.engine.events.emit("run.started", {
        orgId: "org_1",
        conversationType: "thread",
        conversationId: "thr_1",
        runId: "r_null_usage",
        agentId: "agt_claude",
      });
      clock += 50;
      await host.engine.events.emit("run.failed", {
        orgId: "org_1",
        conversationType: "thread",
        conversationId: "thr_1",
        runId: "r_null_usage",
        agentId: "agt_claude",
        error: "no usage",
        persisted: false,
      });
      const nullScopeRes = await client.conversations[":type"][":id"].$get({
        param: { type: "thread", id: "thr_1" },
        query: { group: "agent" },
      });
      expect(nullScopeRes.status).toBe(200);
      const nullScopeBody = (await nullScopeRes.json()) as typeof groupedBody;
      expect(nullScopeBody.metrics[0]?.totalCostUsd).toBeNull();
      expect(nullScopeBody.metrics[0]?.inputTokens).toBeNull();
      expect(nullScopeBody.metrics[0]?.totalTokens).toBeNull();
      expect(nullScopeBody.overview?.totalCostUsd).toBeNull();
      expect(nullScopeBody.overview?.totalTokens).toBeNull();
      expect(nullScopeBody.overview?.avgTtftMs).toBeNull();
      expect(nullScopeBody.overview?.ttftSampleCount).toBe(0);
    } finally {
      await host.close();
    }
  });

  test("collector tracks run.progress/input_request/input_resolved and store-sql mappers handle null overview & fallback status", async () => {
    const { mapMetricRow, mapOverviewRow } = await import("../src/server/store-sql.ts");
    const emptyOverview = mapOverviewRow(null);
    expect(emptyOverview.totalRuns).toBe(0);
    expect(emptyOverview.avgTtftMs).toBeNull();

    const mapped = mapMetricRow(
      {
        run_id: "r_x",
        org_id: "org_1",
        project_id: "prj_1",
        channel_id: "ch_1",
        thread_id: "",
        conversation_type: "dm",
        conversation_id: "dm_1",
        message_id: "m1",
        response_message_id: "m2",
        agent_id: "agt_1",
        agent_name: "Bot",
        provider: "fake",
        model: "m",
        status: "other_unknown",
        started_at: 100,
        first_token_at: null,
        completed_at: 200,
        ttft_ms: null,
        duration_ms: 100,
        tps: null,
        input_tokens: 0,
        cached_input_tokens: 0,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 0,
        output_tokens: 0,
        reasoning_output_tokens: 0,
        total_tokens: 0,
        cache_hit_rate: 0,
        total_cost_usd: 0,
        raw_usage_json: "{}",
        created_at: 200,
      },
      "",
    );
    expect(mapped.status).toBe("mixed");
    expect(mapped.conversationType).toBe("");

    let clock = 500_000;
    const host = createTestHost();
    const { auth, chat } = makeFixtureServices();
    host.engine.provideHostService("auth", auth);
    host.engine.provideHostService("chat", chat);
    host.register(createMetricsPlugin({ now: () => clock }));
    await host.start();
    try {
      await host.engine.events.emit("run.started", {
        orgId: "org_1",
        conversationType: "channel",
        conversationId: "ch_text",
        runId: "run_prog",
        agentId: "agt_claude",
      });
      clock += 200;
      await host.engine.events.emit("run.progress", {
        runId: "run_prog",
        plan: [{ step: "Inspect", status: "in_progress" }],
      });
      clock += 100;
      await host.engine.events.emit("run.input_request", {
        runId: "run_prog",
        questionId: "q_1",
      });
      clock += 1_000;
      await host.engine.events.emit("run.input_resolved", {
        runId: "run_prog",
        questionId: "q_1",
      });
      clock += 300;
      await host.engine.events.emit("run.completed", {
        orgId: "org_1",
        conversationType: "channel",
        conversationId: "ch_text",
        runId: "run_prog",
        agentId: "agt_claude",
        messageId: "msg_prog",
      });
      const app = new Hono<{ Variables: { user?: User } }>();
      app.use("/api/plugins/*", async (c, next) => {
        c.set("user", {
          id: "usr_alice",
          username: "alice",
          displayName: "Alice",
          createdAt: 1,
          updatedAt: 1,
        });
        await next();
      });
      app.route("/api/plugins", host.routers.createDispatcher());
      const res = await app.request("/api/plugins/metrics/projects/prj_1");
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        metrics: Array<{ runId: string; ttftMs: number | null }>;
      };
      expect(body.metrics[0]?.runId).toBe("run_prog");
      expect(body.metrics[0]?.ttftMs).toBe(200);
    } finally {
      await host.close();
    }
  });
});
