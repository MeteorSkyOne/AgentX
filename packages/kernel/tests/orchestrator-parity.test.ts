import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { definePlugin } from "@agentx/plugin-sdk";
import type {
  AgentRuntimeProvider,
  ContextUsage,
  Message,
  ProcessItem,
  RuntimeCommandDescriptor,
  RuntimeEvent,
  RuntimeInput,
} from "@agentx/protocol";
import { type AgentXKernel, createKernel } from "../src/kernel.ts";
import {
  buildPromptWithReplyReference,
  groupAddress,
} from "../src/services/orchestrator-context.ts";
import type { CommandRegistry, RuntimeRegistry } from "../src/services/registries.ts";

interface CapturedCall {
  agentId: string;
  input: RuntimeInput;
}

const tempDirs: string[] = [];
const kernels: AgentXKernel[] = [];

afterEach(async () => {
  while (kernels.length > 0) {
    const k = kernels.pop();
    if (k) await k.shutdown();
  }
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d) rmSync(d, { recursive: true, force: true });
  }
});

function makeTempWs(): string {
  const dir = mkdtempSync(join(tmpdir(), "agentx-orch-parity-"));
  mkdirSync(dir, { recursive: true });
  tempDirs.push(dir);
  return dir;
}

async function setupEnv(
  plugins: Array<
    (ctx: {
      runtimes: RuntimeRegistry;
      commands: CommandRegistry;
      pluginId: string;
    }) => Promise<void> | void
  >,
) {
  const wsDir = makeTempWs();
  const kernel = createKernel({ dbPath: ":memory:", dataDir: wsDir, setupToken: "tok-parity" });
  kernels.push(kernel);

  kernel.engine.register(
    definePlugin({
      manifest: {
        id: "@agentx/test-parity-plugin",
        name: "Test Parity",
        version: "1.0.0",
        inject: { required: ["runtimes", "commands"], optional: [] },
        permissions: ["runtime:register", "orchestrator:intercept"],
      },
      async setup(ctx) {
        const runtimes = ctx.service("runtimes") as RuntimeRegistry;
        const commands = ctx.service("commands") as CommandRegistry;
        for (const fn of plugins) {
          await fn({ runtimes, commands, pluginId: ctx.pluginId });
        }
      },
    }),
  );

  const startRes = await kernel.start();
  expect(startRes.failed).toEqual([]);

  const setupRes = await kernel.httpApp.request("/api/core/auth/setup", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      setupToken: "tok-parity",
      username: "admin",
      displayName: "Admin",
      password: "password123",
    }),
  });
  const { token, org, user } = (await setupRes.json()) as {
    token: string;
    org: { id: string };
    user: { id: string };
  };
  const authHeaders = { authorization: `Bearer ${token}` };
  const jsonHeaders = { ...authHeaders, "content-type": "application/json" };
  const ws = kernel.chat.createWorkspace({
    orgId: org.id,
    name: "WS",
    path: wsDir,
    createdBy: user.id,
  });
  const project = kernel.chat.createProject({
    orgId: org.id,
    name: "Prj",
    workspaceId: ws.id,
    createdBy: user.id,
  });
  const channel = kernel.chat.createChannel({
    orgId: org.id,
    projectId: project.id,
    type: "text",
    name: "general",
  });

  const postMsg = (body: string, replyToId?: string | null) =>
    kernel.httpApp.request(`/api/core/conversations/channel/${channel.id}/messages`, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({ body, ...(replyToId ? { replyToId } : {}) }),
    });

  return { kernel, org, user, ws, project, channel, authHeaders, jsonHeaders, postMsg };
}

describe("Orchestrator v1 Parity Regressions (D-17..D-24, D-41b)", () => {
  test("D-17 & D-18: runtime listCommands pass-through, CommandRegistry builtin safety, metadata, and supportsTargets validation", async () => {
    const captured: CapturedCall[] = [];
    let listCommandsThrows = false;
    const commandsList: RuntimeCommandDescriptor[] = [
      { name: "AskDemo", description: "Interactive demo" },
      { name: "/custom-ext", description: "Extension cmd" },
    ];

    const rt: AgentRuntimeProvider = {
      kind: "pi_mock",
      displayName: "Pi Mock",
      async listCommands() {
        if (listCommandsThrows) throw new Error("probe error");
        return commandsList;
      },
      async startSession(req) {
        const queue: RuntimeEvent[] = [];
        let wake: (() => void) | null = null;
        let done = false;
        const push = (ev: RuntimeEvent) => {
          queue.push(ev);
          if (ev.type === "completed" || ev.type === "failed" || ev.type === "canceled")
            done = true;
          wake?.();
          wake = null;
        };
        return {
          async send(input) {
            captured.push({ agentId: req.agentId, input });
            push({ type: "completed", text: `ran:${input.prompt}` });
          },
          async *events() {
            while (!done || queue.length > 0) {
              if (queue.length === 0)
                await new Promise<void>((r) => {
                  wake = r;
                });
              while (queue.length > 0) {
                const ev = queue.shift();
                if (ev) yield ev;
              }
            }
          },
          currentSessionId: () => "sess_1",
          isAlive: () => !done,
          async close() {
            done = true;
            wake?.();
          },
          async respondToInputRequest() {},
        };
      },
    };

    const env = await setupEnv([
      ({ runtimes, commands, pluginId }) => {
        runtimes.register(rt);
        commands.register({
          name: "new",
          description: "Should not shadow builtin",
          supportsTargets: false,
          pluginId,
          execute: async () => ({ body: "SHADOWED" }),
        });
        commands.register({
          name: "ping",
          description: "Ping",
          supportsTargets: false,
          pluginId,
          execute: async (c) => ({ body: `PONG ${c.rawArgs}`.trim(), metadata: { custom: 1 } }),
        });
        commands.register({
          name: "greet",
          description: "Greet targets",
          supportsTargets: true,
          pluginId,
          execute: async (c) => ({ body: `HI ${c.targetHandles.join(",")}` }),
        });
      },
    ]);

    const alpha = env.kernel.chat.createAgent({
      orgId: env.org.id,
      kind: "pi_mock",
      name: "Alpha",
      handle: "alpha",
      configWorkspaceId: env.ws.id,
    });
    env.kernel.chat.setConversationMembers("channel", env.channel.id, [{ agentId: alpha.id }]);

    // D-18: builtin "new" is filtered from commands.list()
    const listCmds = env.kernel.commands.list().map((c) => c.name);
    expect(listCmds).not.toContain("new");
    expect(listCmds).toEqual(["greet", "ping"]);

    // D-18: plugin command emits command: true + commandName metadata
    const pingOk = await env.postMsg("/ping hello");
    expect(pingOk.status).toBe(201);
    const pingMsg = (await pingOk.json()) as Message;
    expect(pingMsg.metadata).toMatchObject({
      command: true,
      commandName: "ping",
      command_name: "ping",
      custom: 1,
    });

    // D-18: supportsTargets === false rejects @targets with 400; supportsTargets === true allows them
    const pingTarget = await env.postMsg("/ping @alpha");
    expect(pingTarget.status).toBe(400);
    const greetTarget = await env.postMsg("/greet @alpha");
    expect(greetTarget.status).toBe(201);
    expect(((await greetTarget.json()) as Message).body).toBe("HI alpha");

    // D-17: runtime listCommands matches case-insensitively and passes verbatim body.trim()
    const askRes = await env.postMsg("  /askdemo arg1  ");
    expect(askRes.status).toBe(201);
    await env.kernel.orchestrator.waitForIdle(2_000);
    expect(captured.at(-1)?.input.prompt).toBe("/askdemo arg1");

    const extRes = await env.postMsg("/custom-ext foo");
    expect(extRes.status).toBe(201);
    await env.kernel.orchestrator.waitForIdle(2_000);
    expect(captured.at(-1)?.input.prompt).toBe("/custom-ext foo");

    // D-17: unknown command still rejects 400, and listCommands error degrades cleanly to 400
    expect((await env.postMsg("/unknown-cmd")).status).toBe(400);
    listCommandsThrows = true;
    expect((await env.postMsg("/askdemo")).status).toBe(400);
  });

  test("stale single-agent resume recovers history once and excludes system prompts", async () => {
    const calls: RuntimeInput[] = [];
    const env = await setupEnv([
      ({ runtimes }) => {
        runtimes.register({
          kind: "resume",
          displayName: "Resume",
          async startSession(req) {
            return {
              async send(input) {
                calls.push(input);
              },
              async *events() {
                if (req.previousSessionId)
                  yield { type: "failed" as const, staleSession: true, error: "expired" };
                else yield { type: "completed" as const, text: "answer" };
              },
              currentSessionId: () => "session",
              isAlive: () => true,
              async close() {},
              async respondToInputRequest() {},
            };
          },
        });
      },
    ]);
    const agent = env.kernel.chat.createAgent({
      orgId: env.org.id,
      kind: "resume",
      name: "Assistant",
      handle: "assistant",
      configWorkspaceId: env.ws.id,
    });
    env.kernel.chat.setConversationMembers("channel", env.channel.id, [{ agentId: agent.id }]);
    await env.postMsg("remember me");
    await env.kernel.orchestrator.waitForIdle();
    env.kernel.chat.createMessage({
      orgId: env.org.id,
      conversationType: "channel",
      conversationId: env.channel.id,
      senderType: "system",
      senderId: "job",
      body: "private system prompt",
    });
    await env.postMsg("follow up");
    await env.kernel.orchestrator.waitForIdle();
    expect(calls).toHaveLength(3);
    expect(calls[1]?.context).toBeUndefined();
    expect(calls[2]?.context).toContain("remember me");
    expect(calls[2]?.context).toContain("answer");
    expect(calls[2]?.context).not.toContain("private system prompt");
    expect(calls[2]?.context).not.toContain("follow up");
  });

  test("D-19, D-20, D-21: failed run persistence, agentId & failed-turn retry, runtimeContext with contextStartedAt/freshContext, and replyTo injection", async () => {
    const captured: CapturedCall[] = [];
    const failAgents = new Set<string>();
    let steerHoldRelease: (() => void) | null = null;
    let holdReady: (() => void) | null = null;
    const steeredPrompts: string[] = [];

    const rt: AgentRuntimeProvider = {
      kind: "ctx_rt",
      displayName: "Ctx Runtime",
      async startSession(req) {
        const queue: RuntimeEvent[] = [];
        let wake: (() => void) | null = null;
        let done = false;
        const push = (ev: RuntimeEvent) => {
          queue.push(ev);
          if (ev.type === "completed" || ev.type === "failed" || ev.type === "canceled")
            done = true;
          wake?.();
          wake = null;
        };
        return {
          canSteer: () => !done && steerHoldRelease !== null,
          async steer(input) {
            steeredPrompts.push(input.prompt);
          },
          async send(input, signal) {
            captured.push({ agentId: req.agentId, input });
            if (input.prompt.includes("HOLD_FOR_STEER")) {
              push({ type: "steer_ready" });
              holdReady?.();
              holdReady = null;
              await new Promise<void>((r) => {
                steerHoldRelease = r;
                signal?.addEventListener("abort", () => r(), { once: true });
              });
              steerHoldRelease = null;
              if (signal?.aborted) {
                push({ type: "canceled" });
              } else {
                push({ type: "completed", text: "hold-done" });
              }
              return;
            }
            if (failAgents.has(req.agentId)) {
              push({
                type: "delta",
                text: "partial-answer",
                thinking: "partial-thought",
                goal: { objective: "Investigate", status: "active" },
                process: [
                  {
                    type: "tool_call",
                    toolName: "read",
                    toolCallId: "tc_1",
                    status: "running",
                  } as ProcessItem,
                ],
              });
              push({ type: "failed", error: `boom:${req.agentId}` });
              return;
            }
            push({ type: "delta", text: "ok" });
            push({
              type: "completed",
              text: `reply:${req.agentId}:${input.prompt.split("\n").at(-1)}`,
            });
          },
          async *events() {
            while (!done || queue.length > 0) {
              if (queue.length === 0)
                await new Promise<void>((r) => {
                  wake = r;
                });
              while (queue.length > 0) {
                const ev = queue.shift();
                if (ev) yield ev;
              }
            }
          },
          currentSessionId: () => `sess_${req.agentId}`,
          isAlive: () => !done,
          async close() {
            done = true;
            wake?.();
          },
          async respondToInputRequest() {},
        };
      },
    };

    const env = await setupEnv([
      ({ runtimes }) => {
        runtimes.register(rt);
      },
    ]);

    const alpha = env.kernel.chat.createAgent({
      orgId: env.org.id,
      kind: "ctx_rt",
      name: "Alpha",
      handle: "alpha",
      configWorkspaceId: env.ws.id,
    });
    const beta = env.kernel.chat.createAgent({
      orgId: env.org.id,
      kind: "ctx_rt",
      name: "Beta",
      handle: "beta",
      configWorkspaceId: env.ws.id,
    });
    env.kernel.chat.setConversationMembers("channel", env.channel.id, [
      { agentId: alpha.id },
      { agentId: beta.id },
    ]);

    // Turn 1: alpha fails, beta succeeds
    const failedEvents: Array<{ persisted?: boolean; error?: string; agentId?: string }> = [];
    env.kernel.engine.events.subscribe("run.failed", "test-fail", (raw) => {
      failedEvents.push(raw as { persisted?: boolean; error?: string; agentId?: string });
    });

    failAgents.add(alpha.id);
    const t1Res = await env.postMsg("hello team");
    expect(t1Res.status).toBe(201);
    const t1User = (await t1Res.json()) as Message;
    await env.kernel.orchestrator.waitForIdle(2_000);

    // D-19: failed run persisted message & emitted persisted: true
    expect(failedEvents).toHaveLength(1);
    expect(failedEvents[0]?.persisted).toBe(true);
    expect(failedEvents[0]?.error).toBe(`boom:${alpha.id}`);
    const msgsAfterT1 = env.kernel.chat.listMessages("channel", env.channel.id);
    const alphaFailMsg = msgsAfterT1.find(
      (m) => m.senderType === "agent" && m.senderId === alpha.id,
    );
    const betaOkMsg = msgsAfterT1.find((m) => m.senderType === "agent" && m.senderId === beta.id);
    expect(alphaFailMsg).toBeDefined();
    expect(alphaFailMsg?.body).toBe("partial-answer");
    expect(alphaFailMsg?.metadata.goal).toEqual({ objective: "Investigate", status: "active" });
    expect(alphaFailMsg?.metadata).toMatchObject({
      error: `boom:${alpha.id}`,
      thinking: "partial-thought",
    });
    expect(betaOkMsg).toBeDefined();

    // D-19: retry failed alpha by messageId even though beta replied after alpha
    failAgents.delete(alpha.id);
    const retryFailedRes = await env.kernel.httpApp.request(
      `/api/core/conversations/channel/${env.channel.id}/retry`,
      {
        method: "POST",
        headers: env.jsonHeaders,
        body: JSON.stringify({ messageId: alphaFailMsg?.id }),
      },
    );
    expect(retryFailedRes.status).toBe(200);
    await env.kernel.orchestrator.waitForIdle(2_000);
    const msgsAfterRetryMsg = env.kernel.chat.listMessages("channel", env.channel.id);
    expect(msgsAfterRetryMsg.some((m) => m.id === alphaFailMsg?.id)).toBe(false);
    expect(msgsAfterRetryMsg.some((m) => m.id === betaOkMsg?.id)).toBe(true);

    // D-19 & D-20: retry by agentId deletes only beta's reply and passes runtimeContext without beta's old reply
    const retryAgentRes = await env.kernel.httpApp.request(
      `/api/core/conversations/channel/${env.channel.id}/retry`,
      {
        method: "POST",
        headers: env.jsonHeaders,
        body: JSON.stringify({ agentId: beta.id }),
      },
    );
    expect(retryAgentRes.status).toBe(200);
    await env.kernel.orchestrator.waitForIdle(2_000);
    const betaRetryCall = captured.at(-1);
    expect(betaRetryCall?.agentId).toBe(beta.id);
    expect(betaRetryCall?.input.context).toContain("hello team");
    expect(betaRetryCall?.input.context).not.toContain(`reply:${beta.id}:hello team`);

    // Invalid agentId on retry -> 409
    const badRetry = await env.kernel.httpApp.request(
      `/api/core/conversations/channel/${env.channel.id}/retry`,
      {
        method: "POST",
        headers: env.jsonHeaders,
        body: JSON.stringify({ agentId: "agt_nonexistent" }),
      },
    );
    expect(badRetry.status).toBe(409);

    // D-20: /new resets contextStartedAt; turn 1 after /new has no context, turn 2 includes only post-/new messages
    await env.postMsg("/new");
    await env.postMsg("@alpha after-new-1");
    await env.kernel.orchestrator.waitForIdle(2_000);
    const afterNew1 = captured.at(-1);
    expect(afterNew1?.input.context).toBeUndefined();

    await env.postMsg("@alpha after-new-2");
    await env.kernel.orchestrator.waitForIdle(2_000);
    const afterNew2 = captured.at(-1);
    expect(afterNew2?.input.context).toContain("after-new-1");
    expect(afterNew2?.input.context).not.toContain("hello team");

    // D-21: replyToId injects referenced message into normal turn AND steer
    const replyTurnRes = await env.postMsg("@alpha follow up", t1User.id);
    expect(replyTurnRes.status).toBe(201);
    await env.kernel.orchestrator.waitForIdle(2_000);
    const replyCall = captured.at(-1);
    expect(replyCall?.input.prompt).toContain(
      "The current user message is replying to this referenced message.",
    );
    expect(replyCall?.input.prompt).toContain(`Referenced message ID: ${t1User.id}`);
    expect(replyCall?.input.prompt).toContain("hello team");
    expect(replyCall?.input.prompt).toContain("User message:\n@alpha follow up");

    const scope = {
      orgId: env.org.id,
      conversationType: "channel" as const,
      conversationId: env.channel.id,
    };
    const job = await env.kernel.orchestrator.dispatchMessage({
      ...scope,
      senderType: "system",
      senderId: "job",
      body: "automated prompt",
      freshContext: true,
      targetAgentIds: [alpha.id],
    });
    await job.completion;
    expect(captured.at(-1)?.input.context).toBeUndefined();
    await env.postMsg("@alpha after job");
    await env.kernel.orchestrator.waitForIdle(2_000);
    const afterJob = captured.at(-1)?.input.context;
    expect(afterJob).toContain("reply:");
    expect(afterJob).not.toContain("after-new-1");
    expect(afterJob).not.toContain("user: automated prompt");
    const last = env.kernel.chat.listMessages("channel", env.channel.id).at(-1);
    if (!last?.replyToId) throw new Error("missing trigger");
    env.kernel.chat.deleteMessage(last.replyToId);
    await expect(
      env.kernel.orchestrator.retryRun("channel", env.channel.id, last.id),
    ).rejects.toThrow("No matching");
    expect(env.kernel.chat.getMessage(last.id)).not.toBeNull();

    // D-21: steer with replyToId + D-19: canceled run does NOT persist message
    const holdPromise = new Promise<void>((r) => {
      holdReady = r;
    });
    await env.postMsg("@alpha HOLD_FOR_STEER");
    await holdPromise;
    await env.postMsg("@alpha steer reply", t1User.id);
    const queued = env.kernel.orchestrator.listQueuedPrompts("channel", env.channel.id);
    expect(queued).toHaveLength(1);
    const firstQueueId = queued[0]?.queueId ?? "";
    expect(firstQueueId).toBeTruthy();
    const edit = await env.kernel.httpApp.request(`/api/core/messages/${queued[0]?.messageId}`, {
      method: "PATCH",
      headers: env.jsonHeaders,
      body: JSON.stringify({ body: "edited steering" }),
    });
    expect(edit.status).toBe(200);
    expect(env.kernel.orchestrator.listQueuedPrompts("channel", env.channel.id)[0]?.body).toBe(
      "edited steering",
    );
    await env.kernel.orchestrator.steerQueuedPrompt("channel", env.channel.id, firstQueueId);
    expect(steeredPrompts.at(-1)).toContain("edited steering");
    expect(steeredPrompts.at(-1)).toContain(
      "The current user message is replying to this referenced message.",
    );
    expect(steeredPrompts.at(-1)).toContain(`Referenced message ID: ${t1User.id}`);

    const deleted = await env.kernel.orchestrator.dispatchMessage({
      ...scope,
      senderId: env.user.id,
      body: "@alpha do not execute",
    });
    const remove = await env.kernel.httpApp.request(`/api/core/messages/${deleted.message.id}`, {
      method: "DELETE",
      headers: env.jsonHeaders,
    });
    expect(remove.status).toBe(204);
    expect(env.kernel.orchestrator.listQueuedPrompts("channel", env.channel.id)).toHaveLength(0);
    expect(await deleted.completion).toMatchObject([{ status: "canceled" }]);
    await env.postMsg("@alpha next-in-line");
    await env.postMsg("@alpha later-prompt");
    const msgCountBeforeCancel = env.kernel.chat.listMessages("channel", env.channel.id).length;
    await env.kernel.orchestrator.cancelRun("channel", env.channel.id, alpha.id);
    await env.kernel.orchestrator.waitForIdle(2_000);
    expect(env.kernel.chat.listMessages("channel", env.channel.id)).toHaveLength(
      msgCountBeforeCancel + 2,
    );
    const next = captured.find((call) => call.input.prompt === "@alpha next-in-line");
    expect(next?.input.context).toContain("edited steering");
    expect(next?.input.context).not.toContain("later-prompt");
    expect(captured.at(-1)?.input.prompt).toBe("@alpha later-prompt");
  });

  test("group chat separates recipients from the task and suppresses split echoes before dispatch", async () => {
    const captured: CapturedCall[] = [];
    const runtime: AgentRuntimeProvider = {
      kind: "echo_addresses",
      displayName: "Echo",
      async startSession(req) {
        return {
          async send(input) {
            captured.push({ agentId: req.agentId, input });
          },
          async *events(): AsyncGenerator<RuntimeEvent> {
            if (req.agentId === luna.id) {
              yield { type: "delta", text: "draft" };
              yield { type: "delta", clearText: true, text: "@" };
              for (const text of ["lu", "na @", "dsf_", "pi 今晚", "吃火锅"]) {
                yield { type: "delta", text };
              }
              yield { type: "completed" };
            } else {
              yield { type: "completed", text: "@LUNA、@dsf_pi：烧烤" };
            }
          },
          currentSessionId: () => req.agentId,
          isAlive: () => true,
          async close() {},
          async respondToInputRequest() {},
        };
      },
    };
    const { kernel, org, ws, channel, authHeaders } = await setupEnv([
      ({ runtimes }) => {
        runtimes.register(runtime);
      },
    ]);
    const add = (handle: string) =>
      kernel.chat.createAgent({
        orgId: org.id,
        kind: runtime.kind,
        name: handle,
        handle,
        configWorkspaceId: ws.id,
      });
    const luna = add("luna");
    const pi = add("dsf_pi");
    kernel.chat.setConversationMembers("channel", channel.id, [
      { agentId: luna.id },
      { agentId: pi.id },
    ]);
    const deltas: string[] = [];
    kernel.engine.events.subscribe("run.delta", "echo", (ev) => {
      deltas.push((ev as { text: string }).text);
    });
    const body = "@luna @dsf_pi 讨论下今晚吃什么";
    const form = new FormData();
    form.set("body", body);
    form.append("files", new File(["火锅、烧烤"], "menu.txt", { type: "text/plain" }));
    const response = await kernel.httpApp.request(
      `/api/core/conversations/channel/${channel.id}/messages`,
      { method: "POST", headers: authHeaders, body: form },
    );
    expect(response.status).toBe(201);
    await kernel.orchestrator.waitForIdle(3000);
    expect(captured).toHaveLength(2);
    for (const agent of [luna, pi]) {
      const input = captured.find((c) => c.agentId === agent.id)?.input;
      expect(input?.prompt).toBe("讨论下今晚吃什么");
      expect(input?.attachments[0]?.filename).toBe("menu.txt");
      expect(input?.context).toContain(`You are @${agent.handle}.`);
    }
    expect(deltas.filter(Boolean)).toEqual(["draft", "今晚", "吃火锅"]);
    const messages = kernel.chat.listMessages("channel", channel.id);
    expect(messages).toHaveLength(3);
    const user = messages.find((m) => m.senderType === "user");
    if (!user) throw new Error("missing original message");
    expect(user.body).toBe(body);
    expect(messages.find((m) => m.senderId === luna.id)?.body).toBe("今晚吃火锅");
    expect(messages.find((m) => m.senderId === pi.id)?.body).toBe("烧烤");

    const address = groupAddress(kernel.chat, user, "luna");
    if (!address) throw new Error("expected group address");
    const missing = buildPromptWithReplyReference(
      kernel.chat,
      { ...user, replyToId: "msg_deleted" },
      address.prompt,
    );
    expect(missing).toContain("deleted or is unavailable");
    expect(missing.endsWith("User message:\n讨论下今晚吃什么")).toBe(true);
    expect(address.visibleReply("@dsf_pi @Luna, 火锅")).toBe("火锅");
    expect(address.visibleReply("@luna 火锅")).toBe("火锅");
    for (const text of [
      "@dsf_pi 你呢",
      "请问 @luna",
      "> @luna @dsf_pi 引用",
      "@luna2 你好",
      "@luna @unknown 问题",
      "@luna.example",
      "@luna @dsf_pi",
      "`@luna`",
    ]) {
      expect(address.visibleReply(text)).toBe(text);
    }
    for (const text of [
      "@luna 单聊",
      "@luna @unknown 问题",
      "@luna @dsf_pi /goal test",
      "@luna @dsf_pi",
    ]) {
      expect(groupAddress(kernel.chat, { ...user, body: text }, "luna")).toBeUndefined();
    }
  });

  test("multi-recipient transport failures persist only visible text, even if cleanup also fails", async () => {
    const preparing = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const runtime: AgentRuntimeProvider = {
      kind: "broken_chat",
      displayName: "Broken chat",
      async startSession(req) {
        if (req.agentId === slow.id) {
          preparing.resolve();
          await resume.promise;
        }
        return {
          async send() {
            if (req.agentId === offline.id) throw new Error("send failed");
          },
          async *events(): AsyncGenerator<RuntimeEvent> {
            if (req.agentId === offline.id) return;
            yield { type: "delta", text: "@slow @offline @partial 一半" };
            throw new Error("stream failed");
          },
          currentSessionId: () => req.agentId,
          isAlive: () => false,
          async close() {
            throw new Error("close failed");
          },
          async respondToInputRequest() {},
        };
      },
    };
    const { kernel, org, ws, channel, postMsg } = await setupEnv([
      ({ runtimes }) => {
        runtimes.register(runtime);
      },
    ]);
    const add = (handle: string) =>
      kernel.chat.createAgent({
        orgId: org.id,
        kind: runtime.kind,
        name: handle,
        handle,
        configWorkspaceId: ws.id,
      });
    const slow = add("slow");
    const offline = add("offline");
    const partial = add("partial");
    kernel.chat.setConversationMembers(
      "channel",
      channel.id,
      [slow, offline, partial].map((agent) => ({ agentId: agent.id })),
    );
    await postMsg("@slow @offline @partial test");
    await preparing.promise;
    await kernel.orchestrator.cancelRun("channel", channel.id, slow.id);
    resume.resolve();
    await kernel.orchestrator.waitForIdle(3000);
    const replies = kernel.chat
      .listMessages("channel", channel.id)
      .filter((m) => m.senderType === "agent");
    expect(replies).toHaveLength(2);
    expect(replies.find((m) => m.senderId === offline.id)).toMatchObject({
      body: "",
      metadata: { error: "send failed" },
    });
    expect(replies.find((m) => m.senderId === partial.id)).toMatchObject({
      body: "一半",
      metadata: { error: "stream failed" },
    });
  });

  test("D-22: agent-to-agent @mention chaining excludes sender, skips commands/teams, and enforces mentionDepth <= 5", async () => {
    let hops = 0;
    const rt: AgentRuntimeProvider = {
      kind: "chain_rt",
      displayName: "Chain",
      async startSession(req) {
        const queue: RuntimeEvent[] = [];
        let wake: (() => void) | null = null;
        let done = false;
        const push = (ev: RuntimeEvent) => {
          queue.push(ev);
          if (ev.type === "completed") done = true;
          wake?.();
          wake = null;
        };
        return {
          async send(input) {
            hops += 1;
            const text = input.prompt.includes("Create a concrete implementation plan")
              ? "plan says ask @beta"
              : req.agentId === alpha.id
                ? `from alpha (${hops}) -> @alpha @beta`
                : `from beta (${hops}) -> @beta @alpha`;
            push({ type: "completed", text });
          },
          async *events() {
            while (!done || queue.length > 0) {
              if (queue.length === 0)
                await new Promise<void>((r) => {
                  wake = r;
                });
              while (queue.length > 0) {
                const ev = queue.shift();
                if (ev) yield ev;
              }
            }
          },
          currentSessionId: () => `chain_${req.agentId}`,
          isAlive: () => !done,
          async close() {
            done = true;
            wake?.();
          },
          async respondToInputRequest() {},
        };
      },
    };

    const env = await setupEnv([
      ({ runtimes }) => {
        runtimes.register(rt);
      },
    ]);
    const alpha = env.kernel.chat.createAgent({
      orgId: env.org.id,
      kind: "chain_rt",
      name: "Alpha",
      handle: "alpha",
      configWorkspaceId: env.ws.id,
    });
    const beta = env.kernel.chat.createAgent({
      orgId: env.org.id,
      kind: "chain_rt",
      name: "Beta",
      handle: "beta",
      configWorkspaceId: env.ws.id,
    });
    env.kernel.chat.setConversationMembers("channel", env.channel.id, [
      { agentId: alpha.id },
      { agentId: beta.id },
    ]);

    await env.postMsg("@alpha start chain");
    await env.kernel.orchestrator.waitForIdle(3_000);

    // 1 initial turn (depth 0) + 5 chained hops (depth 1..5) = 6 total runs
    expect(hops).toBe(6);
    const agentMsgs = env.kernel.chat
      .listMessages("channel", env.channel.id)
      .filter((m) => m.senderType === "agent");
    expect(agentMsgs).toHaveLength(6);
    expect(agentMsgs.map((m) => m.metadata.mentionDepth ?? 0)).toEqual([0, 1, 2, 3, 4, 5]);

    const automated = await env.kernel.orchestrator.dispatchMessage({
      orgId: env.org.id,
      conversationType: "channel",
      conversationId: env.channel.id,
      senderType: "system",
      senderId: "job",
      body: "@alpha silent job",
      replyMetadata: { suppressNotifications: true },
    });
    await automated.completion;
    await env.kernel.orchestrator.waitForIdle(3_000);
    const chain = env.kernel.chat.listMessages("channel", env.channel.id).slice(-6);
    expect(chain).toHaveLength(6);
    expect(chain.every((m) => m.metadata.suppressNotifications === true)).toBe(true);
    const first = chain[0];
    if (!first) throw new Error("Missing first reply");
    await expect(
      env.kernel.orchestrator.retryRun("channel", env.channel.id, first.id),
    ).rejects.toThrow("No matching");
    expect(env.kernel.chat.getMessage(first.id)).toEqual(first);

    // Command turns (e.g. /plan) do NOT chain @mentions even if reply mentions @beta
    hops = 0;
    const planRes = await env.postMsg("/plan @alpha build feature");
    expect(planRes.status).toBe(201);
    await env.kernel.orchestrator.waitForIdle(2_000);
    expect(hops).toBe(1);
  });

  test("D-22 queue deletion guard: deleting a queued @mention handoff never deletes the completed agent reply message", async () => {
    const betaHold: { release?: () => void; started?: () => void } = {};
    const alphaDone: { resolve?: () => void } = {};
    const rt: AgentRuntimeProvider = {
      kind: "q_mention_rt",
      displayName: "Queued Mention",
      async startSession(req) {
        const queue: RuntimeEvent[] = [];
        let wake: (() => void) | null = null;
        let done = false;
        const push = (ev: RuntimeEvent) => {
          queue.push(ev);
          if (ev.type === "completed") done = true;
          wake?.();
          wake = null;
        };
        return {
          async send(input) {
            if (input.prompt.includes("BETA_HOLD")) {
              betaHold.started?.();
              await new Promise<void>((r) => {
                betaHold.release = r;
              });
              push({ type: "completed", text: "beta held done" });
              return;
            }
            push({ type: "completed", text: "handoff to @beta" });
            alphaDone.resolve?.();
          },
          async *events() {
            while (!done || queue.length > 0) {
              if (queue.length === 0) {
                await new Promise<void>((r) => {
                  wake = r;
                });
              }
              while (queue.length > 0) {
                const ev = queue.shift();
                if (ev) yield ev;
              }
            }
          },
          currentSessionId: () => `q_${req.agentId}`,
          isAlive: () => !done,
          async close() {
            done = true;
            wake?.();
          },
          async respondToInputRequest() {},
        };
      },
    };

    const env = await setupEnv([
      ({ runtimes }) => {
        runtimes.register(rt);
      },
    ]);
    const alpha = env.kernel.chat.createAgent({
      orgId: env.org.id,
      kind: "q_mention_rt",
      name: "Alpha",
      handle: "alpha",
      configWorkspaceId: env.ws.id,
    });
    const beta = env.kernel.chat.createAgent({
      orgId: env.org.id,
      kind: "q_mention_rt",
      name: "Beta",
      handle: "beta",
      configWorkspaceId: env.ws.id,
    });
    env.kernel.chat.setConversationMembers("channel", env.channel.id, [
      { agentId: alpha.id },
      { agentId: beta.id },
    ]);

    const betaStartedP = new Promise<void>((r) => {
      betaHold.started = r;
    });
    await env.postMsg("@beta BETA_HOLD");
    await betaStartedP;

    const alphaDoneP = new Promise<void>((r) => {
      alphaDone.resolve = r;
    });
    await env.postMsg("@alpha trigger handoff");
    await alphaDoneP;
    await Bun.sleep(20);

    const alphaReply = env.kernel.chat
      .listMessages("channel", env.channel.id)
      .find((m) => m.senderType === "agent" && m.senderId === alpha.id);
    expect(alphaReply).toBeDefined();
    expect(alphaReply?.body).toBe("handoff to @beta");

    const queued = env.kernel.orchestrator.listQueuedPrompts("channel", env.channel.id);
    expect(queued).toHaveLength(1);
    expect(queued[0]?.agentId).toBe(beta.id);
    expect(queued[0]?.messageId).toBe(alphaReply?.id);

    await env.kernel.orchestrator.deleteQueuedPrompt(
      "channel",
      env.channel.id,
      queued[0]?.queueId ?? "",
    );
    expect(env.kernel.orchestrator.listQueuedPrompts("channel", env.channel.id)).toHaveLength(0);
    // Alpha's completed reply MUST remain persisted in DB!
    expect(env.kernel.chat.getMessage(alphaReply?.id ?? "")?.id).toBe(alphaReply?.id);

    betaHold.release?.();
    await env.kernel.orchestrator.waitForIdle(2_000);
  });

  test("D-23, D-24, D-41(b): contextUsage metadata, background turn full metadata, beforeMessageEmit rollback, getActiveRunCount & resetIdle", async () => {
    const bgHolder: { offer?: (sessionKey: string) => boolean } = {};
    let resetIdleCalls = 0;
    const holdHolder: { release?: () => void; markStarted?: () => void } = {};

    const bgUsage: ContextUsage = {
      totalTokens: 12000,
      contextWindowTokens: 100000,
      usedPercent: 12,
    };
    const fgUsage: ContextUsage = {
      totalTokens: 8000,
      contextWindowTokens: 200000,
      usedPercent: 4,
    };

    const rt: AgentRuntimeProvider = {
      kind: "meta_rt",
      displayName: "Meta Runtime",
      onBackgroundTurn(handler) {
        bgHolder.offer = handler;
        return () => {
          bgHolder.offer = undefined;
        };
      },
      async resetIdle() {
        resetIdleCalls += 1;
      },
      async startSession() {
        const queue: RuntimeEvent[] = [];
        let wake: (() => void) | null = null;
        let done = false;
        const push = (ev: RuntimeEvent) => {
          queue.push(ev);
          if (ev.type === "completed") done = true;
          wake?.();
          wake = null;
        };
        return {
          async send(input) {
            if (input.prompt.includes("HOLD_COUNT")) {
              holdHolder.markStarted?.();
              await new Promise<void>((r) => {
                holdHolder.release = r;
              });
              push({
                type: "completed",
                text: "held-done",
                usage: { inputTokens: 10, outputTokens: 5, context: fgUsage },
              });
              return;
            }
            push({
              type: "completed",
              text: "fg-done",
              usage: { inputTokens: 20, outputTokens: 10, context: fgUsage },
            });
          },
          async adoptBackgroundTurn() {
            push({
              type: "delta",
              text: "bg-body",
              thinking: "bg-thought",
              process: [
                { type: "tool_call", toolName: "bash", toolCallId: "tc_bg", status: "completed" },
              ],
            });
            push({
              type: "completed",
              text: "bg-body",
              usage: { inputTokens: 50, outputTokens: 25, totalCostUsd: 0.05, context: bgUsage },
            });
          },
          async *events() {
            while (!done || queue.length > 0) {
              if (queue.length === 0)
                await new Promise<void>((r) => {
                  wake = r;
                });
              while (queue.length > 0) {
                const ev = queue.shift();
                if (ev) yield ev;
              }
            }
          },
          currentSessionId: () => "meta_sess",
          isAlive: () => !done,
          async close() {
            done = true;
            wake?.();
          },
          async respondToInputRequest() {},
        };
      },
    };

    const env = await setupEnv([
      ({ runtimes }) => {
        runtimes.register(rt);
      },
    ]);
    const agent = env.kernel.chat.createAgent({
      orgId: env.org.id,
      kind: "meta_rt",
      name: "Meta",
      handle: "meta",
      configWorkspaceId: env.ws.id,
    });
    env.kernel.chat.setConversationMembers("channel", env.channel.id, [{ agentId: agent.id }]);

    // D-41(b): getActiveRunCount & resetIdle
    const startedP = new Promise<void>((r) => {
      holdHolder.markStarted = r;
    });
    await env.postMsg("HOLD_COUNT");
    await startedP;
    expect(env.kernel.orchestrator.getActiveRunCount()).toBe(1);
    holdHolder.release?.();
    await env.kernel.orchestrator.waitForIdle(2_000);
    expect(env.kernel.orchestrator.getActiveRunCount()).toBe(0);

    await env.kernel.runtimes.resetIdle("meta_rt");
    await env.kernel.runtimes.resetIdle("unknown_rt");
    expect(resetIdleCalls).toBe(1);

    // D-23: foreground metadata.contextUsage
    const fgMsg = env.kernel.chat
      .listMessages("channel", env.channel.id)
      .find((m) => m.senderType === "agent");
    expect(fgMsg?.metadata.contextUsage).toEqual(fgUsage);

    // D-23: background turn populates thinking, process, metrics, contextUsage, and agent session contextUsage
    expect(bgHolder.offer?.(`channel:${env.channel.id}:${agent.id}`)).toBe(true);
    await env.kernel.orchestrator.waitForIdle(2_000);
    const bgMsg = env.kernel.chat
      .listMessages("channel", env.channel.id)
      .filter((m) => m.senderType === "agent")
      .at(-1);
    expect(bgMsg?.metadata).toMatchObject({
      backgroundTurn: true,
      thinking: "bg-thought",
      contextUsage: bgUsage,
      metrics: { inputTokens: 50, outputTokens: 25, costUsd: 0.05 },
    });
    expect(Array.isArray(bgMsg?.metadata.process)).toBe(true);
    expect(
      env.kernel.chat.getAgentSession(agent.id, "channel", env.channel.id)?.contextUsage,
    ).toEqual(bgUsage);

    // D-24: beforeMessageEmit failure rolls back message and emits zero message.created events
    const createdIds: string[] = [];
    env.kernel.engine.events.subscribe("message.created", "test-before-emit", (p) => {
      createdIds.push((p as { message: Message }).message.id);
    });
    const beforeCount = env.kernel.chat.listMessages("channel", env.channel.id).length;
    await expect(
      env.kernel.orchestrator.sendMessage({
        orgId: env.org.id,
        conversationType: "channel",
        conversationId: env.channel.id,
        senderId: env.user.id,
        body: "should-rollback",
        beforeMessageEmit: async () => {
          throw new Error("disk full");
        },
      }),
    ).rejects.toThrow("disk full");
    await env.kernel.orchestrator.waitForIdle(2_000);
    expect(createdIds).toEqual([]);
    expect(env.kernel.chat.listMessages("channel", env.channel.id)).toHaveLength(beforeCount);
  });
});
