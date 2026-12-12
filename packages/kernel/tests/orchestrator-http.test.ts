import { describe, expect, test } from "bun:test";
import { definePlugin, hc } from "@agentx/plugin-sdk";
import type { AgentRuntimeProvider, RuntimeEvent } from "@agentx/protocol";
import type { KernelApiRoutes } from "../src/http.ts";
import { createKernel } from "../src/kernel.ts";
import type { CommandRegistry, RuntimeRegistry } from "../src/services/registries.ts";

function makeStubRuntime(): AgentRuntimeProvider {
  return {
    kind: "stub",
    displayName: "Stub Runtime",
    async startSession() {
      const queue: RuntimeEvent[] = [];
      let waiter: (() => void) | null = null;
      let done = false;
      let pendingResolve: ((answer: string) => void) | null = null;
      const push = (ev: RuntimeEvent) => {
        queue.push(ev);
        if (ev.type === "completed" || ev.type === "failed" || ev.type === "canceled") {
          done = true;
        }
        waiter?.();
        waiter = null;
      };

      return {
        async send(input) {
          if (input.prompt.includes("ASK_ME")) {
            push({
              type: "input_request",
              request: {
                questionId: "q_1",
                question: "Approve deployment?",
                options: [{ label: "yes" }, { label: "no" }],
              },
            });
            const answer = await new Promise<string>((resolve) => {
              pendingResolve = resolve;
            });
            push({ type: "delta", text: `Answered: ${answer}` });
            push({ type: "completed", text: `Answered: ${answer}` });
            return;
          }
          push({ type: "delta", text: "Echo: " });
          push({ type: "delta", text: input.prompt });
          push({ type: "completed", text: `Echo: ${input.prompt}` });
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
        currentSessionId: () => "stub_sess_1",
        isAlive: () => true,
        async close() {
          done = true;
          waiter?.();
        },
        async respondToInputRequest(_qid, answer) {
          pendingResolve?.(answer);
        },
      };
    },
  };
}

describe("Kernel Orchestrator & Hono RPC HTTP API (TDD)", () => {
  test("runs full auth -> project -> channel -> agent -> streaming chat -> input request -> slash command flow", async () => {
    const kernel = createKernel({ dbPath: ":memory:", setupToken: "setup-m1" });

    // Register stub runtime + custom slash command + prompt hook via plugin API
    kernel.engine.register(
      definePlugin({
        manifest: {
          id: "@agentx/test-stub-plugin",
          name: "Test Stub",
          version: "1.0.0",
          inject: { required: ["runtimes", "commands"], optional: [] },
          permissions: ["runtime:register", "orchestrator:intercept"],
        },
        async setup(ctx) {
          const runtimes = ctx.service("runtimes") as RuntimeRegistry;
          const commands = ctx.service("commands") as CommandRegistry;
          await ctx.effect(() => runtimes.register(makeStubRuntime()));
          await ctx.effect(() =>
            commands.register({
              name: "ping",
              description: "Ping pong command",
              pluginId: ctx.pluginId,
              supportsTargets: false,
              execute: async (args) => ({ body: `PONG ${args.rawArgs || "ok"}` }),
            }),
          );
          ctx.hooks.use<{ prompt: string }>("prompt.beforeBuild", (p) => ({
            ...p,
            prompt: `[CTX] ${p.prompt}`,
          }));
        },
      }),
    );

    const startRes = await kernel.start();
    expect(startRes.failed).toEqual([]);

    try {
      // Typed Hono RPC client against kernel HTTP app
      const authedFetch =
        (token?: string) => (input: string | Request | URL, init?: RequestInit) => {
          const headers = new Headers(init?.headers);
          if (token) headers.set("authorization", `Bearer ${token}`);
          return Promise.resolve(kernel.httpApp.request(input, { ...init, headers }));
        };

      const anonClient = hc<KernelApiRoutes>("http://localhost", { fetch: authedFetch() });
      const statusRes = await anonClient.api.core.auth.status.$get();
      expect(await statusRes.json()).toEqual({ needsSetup: true });

      const setupRes = await kernel.httpApp.request("/api/core/auth/setup", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          setupToken: "setup-m1",
          username: "dev",
          displayName: "Dev",
          password: "password123",
        }),
      });
      expect(setupRes.status).toBe(200);
      const { token, org } = (await setupRes.json()) as {
        token: string;
        org: { id: string };
      };

      const authed = authedFetch(token);
      const wsRes = await authed(`/api/core/orgs/${org.id}/workspaces`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "Repo", path: "/tmp" }),
      });
      const workspace = (await wsRes.json()) as { id: string };

      const prjRes = await authed(`/api/core/orgs/${org.id}/projects`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "App", workspaceId: workspace.id }),
      });
      const project = (await prjRes.json()) as { id: string };

      const chRes = await authed(`/api/core/projects/${project.id}/channels`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "general", type: "text" }),
      });
      const channel = (await chRes.json()) as { id: string };

      const agRes = await authed(`/api/core/orgs/${org.id}/agents`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          kind: "stub",
          name: "Stubby",
          handle: "stubby",
          configWorkspaceId: workspace.id,
        }),
      });
      const agent = (await agRes.json()) as { id: string };

      await authed(`/api/core/channels/${channel.id}/members`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ members: [{ agentId: agent.id }] }),
      });

      // 1. Verify slash command discovery + execution
      const cmdsRes = await authed("/api/core/commands");
      const cmds = (await cmdsRes.json()) as Array<{ name: string }>;
      expect(cmds.map((c) => c.name)).toContain("ping");

      const cmdMsgRes = await authed(`/api/core/conversations/channel/${channel.id}/messages`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ body: "/ping world" }),
      });
      expect(cmdMsgRes.status).toBe(201);
      const cmdMsg = (await cmdMsgRes.json()) as { body: string };
      expect(cmdMsg.body).toBe("PONG world");

      // 2. Verify normal message triggers agent run with prompt.beforeBuild hook applied
      const sendRes = await authed(`/api/core/conversations/channel/${channel.id}/messages`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ body: "hello agent" }),
      });
      expect(sendRes.status).toBe(201);
      await kernel.orchestrator.waitForIdle();

      const msgsRes = await authed(`/api/core/conversations/channel/${channel.id}/messages`);
      const allMsgs = (await msgsRes.json()) as Array<{ senderType: string; body: string }>;
      expect(
        allMsgs.some((m) => m.senderType === "agent" && m.body === "Echo: [CTX] hello agent"),
      ).toBe(true);

      // 3. Verify interactive InputRequest flow
      const askPromise = authed(`/api/core/conversations/channel/${channel.id}/messages`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ body: "ASK_ME now" }),
      });
      await askPromise;
      await Bun.sleep(25);

      const pendingQs = kernel.orchestrator.listPendingInputRequests("channel", channel.id);
      expect(pendingQs).toHaveLength(1);
      const answerRes = await authed(
        `/api/core/conversations/channel/${channel.id}/input-response`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ questionId: pendingQs[0]?.questionId, answer: "yes" }),
        },
      );
      expect(answerRes.status).toBe(200);
      await kernel.orchestrator.waitForIdle();

      const afterAskRes = await authed(`/api/core/conversations/channel/${channel.id}/messages`);
      const afterAsk = (await afterAskRes.json()) as Array<{ senderType: string; body: string }>;
      expect(afterAsk.some((m) => m.senderType === "agent" && m.body === "Answered: yes")).toBe(
        true,
      );
    } finally {
      await kernel.shutdown();
    }
  });

  test("queues concurrent prompts, supports inputRequest.beforeAsk auto-answer, and streams live WebSocket events", async () => {
    const kernel = createKernel({ dbPath: ":memory:", setupToken: "ws-tok" });
    kernel.engine.register(
      definePlugin({
        manifest: {
          id: "@agentx/test-ws-plugin",
          name: "Test WS",
          version: "1.0.0",
          inject: { required: ["runtimes"], optional: [] },
          permissions: ["runtime:register", "orchestrator:intercept"],
        },
        async setup(ctx) {
          const runtimes = ctx.service("runtimes") as RuntimeRegistry;
          await ctx.effect(() => runtimes.register(makeStubRuntime()));
          ctx.hooks.use<{ autoAnswer?: string }>("inputRequest.beforeAsk", (payload) => ({
            ...payload,
            autoAnswer: "auto-approved",
          }));
        },
      }),
    );

    await kernel.start();
    const server = kernel.listen(0, "127.0.0.1");

    try {
      const { token, org, user } = await kernel.auth.setupAdmin({
        setupToken: "ws-tok",
        username: "wsuser",
        displayName: "WS User",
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
        name: "live",
      });
      const agent = kernel.chat.createAgent({
        orgId: org.id,
        kind: "stub",
        name: "Auto",
        handle: "auto",
        configWorkspaceId: ws.id,
      });
      kernel.chat.setConversationMembers("channel", ch.id, [{ agentId: agent.id }]);

      const wsEvents: string[] = [];
      const socket = new WebSocket(`ws://127.0.0.1:${server.port}/api/ws?token=${token}`);
      await new Promise<void>((resolve, reject) => {
        socket.onopen = () => resolve();
        socket.onerror = (e) => reject(e);
      });
      socket.onmessage = (ev) => {
        const parsed = JSON.parse(String(ev.data)) as { type: string };
        wsEvents.push(parsed.type);
      };

      // Send two messages back-to-back; first triggers auto-answered InputRequest, second queues cleanly
      await kernel.orchestrator.sendMessage({
        orgId: org.id,
        conversationType: "channel",
        conversationId: ch.id,
        senderId: user.id,
        body: "ASK_ME auto",
      });
      await kernel.orchestrator.sendMessage({
        orgId: org.id,
        conversationType: "channel",
        conversationId: ch.id,
        senderId: user.id,
        body: "second message",
      });

      await kernel.orchestrator.waitForIdle();
      await Bun.sleep(30);
      socket.close();

      const msgs = kernel.chat.listMessages("channel", ch.id);
      expect(msgs.some((m) => m.body === "Answered: auto-approved")).toBe(true);
      expect(msgs.some((m) => m.body === "Echo: second message")).toBe(true);
      expect(wsEvents).toContain("run.started");
      expect(wsEvents).toContain("run.delta");
      expect(wsEvents).toContain("run.completed");
    } finally {
      await kernel.shutdown();
    }
  });

  test("isolates both synchronous throws and async rejections from onMessageCreated callbacks", async () => {
    const kernel = createKernel({ dbPath: ":memory:", setupToken: "cb-tok" });
    kernel.engine.register(
      definePlugin({
        manifest: {
          id: "@agentx/test-cb-stub",
          name: "Test CB Stub",
          version: "1.0.0",
          inject: { required: ["runtimes"], optional: [] },
          permissions: ["runtime:register"],
        },
        async setup(ctx) {
          const runtimes = ctx.service("runtimes") as RuntimeRegistry;
          await ctx.effect(() => runtimes.register(makeStubRuntime()));
        },
      }),
    );
    await kernel.start();

    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);

    try {
      const { org, user } = await kernel.auth.setupAdmin({
        setupToken: "cb-tok",
        username: "cbuser",
        displayName: "CB User",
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
        name: "cb-isolation",
      });
      const agent = kernel.chat.createAgent({
        orgId: org.id,
        kind: "stub",
        name: "Echo",
        handle: "echo",
        configWorkspaceId: ws.id,
      });
      kernel.chat.setConversationMembers("channel", ch.id, [{ agentId: agent.id }]);

      const createdEvents: string[] = [];
      kernel.engine.events.subscribe("message.created", "stub-runtime", (payload) => {
        const rec = payload as { message?: { id?: string; senderType?: string } };
        if (rec.message?.senderType === "user" && rec.message.id) {
          createdEvents.push(rec.message.id);
        }
      });

      const h1 = await kernel.orchestrator.dispatchMessage({
        orgId: org.id,
        conversationType: "channel",
        conversationId: ch.id,
        senderId: user.id,
        body: "sync throw callback",
        onMessageCreated: () => {
          throw new Error("sync callback error");
        },
      });
      await h1.completion;

      const h2 = await kernel.orchestrator.dispatchMessage({
        orgId: org.id,
        conversationType: "channel",
        conversationId: ch.id,
        senderId: user.id,
        body: "async reject callback",
        onMessageCreated: async () => {
          await Promise.resolve();
          throw new Error("async callback error");
        },
      });
      await h2.completion;
      await Bun.sleep(20);

      expect(createdEvents).toEqual([h1.message.id, h2.message.id]);
      const msgs = kernel.chat.listMessages("channel", ch.id);
      expect(msgs.some((m) => m.body === "Echo: sync throw callback")).toBe(true);
      expect(msgs.some((m) => m.body === "Echo: async reject callback")).toBe(true);
      expect(unhandled).toHaveLength(0);
    } finally {
      process.off("unhandledRejection", onUnhandled);
      await kernel.shutdown();
    }
  });
});
