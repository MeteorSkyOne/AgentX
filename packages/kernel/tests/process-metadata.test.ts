import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { definePlugin } from "@agentx/plugin-sdk";
import {
  type AgentRuntimeProvider,
  MessageMetricsSchema,
  MessageSchema,
  type RuntimeEvent,
} from "@agentx/protocol";
import { type AgentXKernel, createKernel } from "../src/kernel.ts";
import {
  lookupMessageProcessItem,
  redactMessageProcessDetails,
} from "../src/services/orchestrator-metadata.ts";

const tempDirs: string[] = [];
const kernels: AgentXKernel[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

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

describe("Process Metadata Persistence, Redaction, Lazy Lookup & run.input_resolved WS Broadcast", () => {
  test("public progress survives redaction without shifting tool detail indices", () => {
    const reply = MessageSchema.parse({
      id: "reply",
      orgId: "org",
      conversationType: "thread",
      conversationId: "thread",
      senderType: "agent",
      senderId: "agent",
      body: "Done",
      createdAt: 1,
      updatedAt: 1,
      metadata: {
        process: [
          { type: "tool_call", toolName: "Skill", input: { skill: "check", args: "a", extra: 1 } },
          { type: "commentary", text: "Checking files", output: "omitted" },
          { type: "subagent_started", toolCallId: "child" },
          { type: "tool_result", toolName: "Read", output: "unrelated" },
          { type: "tool_result", toolName: "Skill", output: "passed" },
        ],
      },
    });
    expect(redactMessageProcessDetails(reply).metadata.process).toEqual([
      {
        type: "tool_call",
        processIndex: 0,
        toolName: "Skill",
        input: { skill: "check", args: "a" },
        hasDetails: true,
      },
      { type: "commentary", processIndex: 1, text: "Checking files" },
      { type: "subagent_started", processIndex: 2, toolCallId: "child" },
      { type: "tool_result", processIndex: 3, toolName: "Read", hasDetails: true },
      { type: "tool_result", processIndex: 4, toolName: "Skill", hasDetails: true },
    ]);
    expect(lookupMessageProcessItem(reply, 0)?.result).toMatchObject({
      processIndex: 4,
      output: "passed",
    });
    expect(lookupMessageProcessItem(reply, 1)?.result).toBeUndefined();
  });

  test("shutdown preserves the last visible progress exactly once, but user cancel stays silent", async () => {
    const dir = makeTempDir("agentx-interrupt-");
    const dbPath = join(dir, "agentx.db");
    const kernel = createKernel({ dbPath, setupToken: "restart", shutdownDrainTimeoutMs: 20 });
    kernels.push(kernel);
    let streamed!: () => void;
    kernel.runtimes.register({
      kind: "restart",
      displayName: "Restart",
      async startSession(_req, signal) {
        let prompt = "";
        return {
          async send(input) {
            prompt = input.prompt;
          },
          async *events(): AsyncIterable<RuntimeEvent> {
            yield { type: "delta", text: "Deploying" };
            yield {
              type: "delta",
              text: "",
              clearText: true,
              thinking: "Deploying",
              process: [{ type: "thinking", text: "Deploying" }],
            };
            yield {
              type: "delta",
              text: "",
              thinking: "internal",
              process: [{ type: "tool_call", toolName: "shell" }],
            };
            if (prompt === "partial") yield { type: "delta", text: "Latest fragment" };
            streamed();
            await new Promise<void>((resolve) =>
              signal?.addEventListener("abort", () => resolve(), { once: true }),
            );
            yield { type: "canceled" };
          },
          currentSessionId: () => "session-restart",
          isAlive: () => true,
          async close() {},
          async respondToInputRequest() {},
        };
      },
    });
    await kernel.start();
    const { org, user } = await kernel.auth.setupAdmin({
      setupToken: "restart",
      username: "admin",
      displayName: "Admin",
      password: "password123",
    });
    const ws = kernel.chat.createWorkspace({
      orgId: org.id,
      name: "Repo",
      path: dir,
      createdBy: user.id,
    });
    const project = kernel.chat.createProject({
      orgId: org.id,
      name: "P",
      workspaceId: ws.id,
      createdBy: user.id,
    });
    const agent = kernel.chat.createAgent({
      orgId: org.id,
      name: "Restart",
      handle: "restart",
      kind: "restart",
      configWorkspaceId: ws.id,
    });
    async function launch(body: string) {
      const channel = kernel.chat.createChannel({
        orgId: org.id,
        projectId: project.id,
        type: "text",
        name: body,
      });
      kernel.chat.setConversationMembers("channel", channel.id, [{ agentId: agent.id }]);
      const ready = new Promise<void>((resolve) => {
        streamed = resolve;
      });
      const handle = await kernel.orchestrator.dispatchMessage({
        orgId: org.id,
        conversationType: "channel",
        conversationId: channel.id,
        senderId: user.id,
        body,
      });
      await ready;
      return handle;
    }
    const manual = await launch("manual");
    await manual.cancel();
    const progress = await launch("progress");
    const partial = await launch("partial");
    const [live] = kernel.orchestrator.listActiveRuns("channel", progress.message.conversationId);
    await kernel.shutdown();
    expect(await progress.completion).toMatchObject([{ status: "canceled" }]);
    const reopened = createKernel({ dbPath });
    kernels.push(reopened);
    const replies = (id: string) =>
      reopened.chat.listMessages("channel", id).filter((m) => m.senderType === "agent");
    expect(replies(manual.message.conversationId)).toHaveLength(0);
    const messages = replies(progress.message.conversationId);
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({
      replyToId: progress.message.id,
      body: "Deploying",
      metadata: {
        interrupted: true,
        runId: live?.runId,
        error: "Server shutdown interrupted this response.",
      },
    });
    expect(messages[0]?.metadata.process).toHaveLength(2);
    const duration = MessageMetricsSchema.parse(messages[0]?.metadata.metrics).durationMs;
    expect(duration).toBeGreaterThanOrEqual(live?.elapsedMs ?? 0);
    expect(replies(partial.message.conversationId).map((m) => m.body)).toEqual(["Latest fragment"]);
  });

  test("persists thinking/process/TTFT/TPS metrics, redacts message lists, fetches process-items/:index, and broadcasts run.input_resolved", async () => {
    const wsDir = makeTempDir("agentx-proc-ws-");
    const kernel = createKernel({ dbPath: ":memory:", setupToken: "setup-proc" });
    kernels.push(kernel);

    let pendingResolve: ((answer: string) => void) | null = null;
    const stubRuntime: AgentRuntimeProvider = {
      kind: "stub",
      displayName: "Stub",
      async startSession() {
        await Bun.sleep(30);
        const queue: RuntimeEvent[] = [];
        let waiter: (() => void) | null = null;
        let done = false;
        const push = (ev: RuntimeEvent) => {
          queue.push(ev);
          if (ev.type === "completed" || ev.type === "failed" || ev.type === "canceled")
            done = true;
          waiter?.();
          waiter = null;
        };
        return {
          async send(input) {
            if (input.prompt.includes("ASK")) {
              push({
                type: "input_request",
                request: { questionId: "rq_1", question: "Continue?", options: [{ label: "yes" }] },
              });
              const ans = await new Promise<string>((r) => {
                pendingResolve = r;
              });
              push({ type: "delta", text: `Done: ${ans}` });
              push({ type: "completed", text: `Done: ${ans}` });
              return;
            }
            await Bun.sleep(15);
            push({
              type: "delta",
              text: "",
              thinking: "Step 1 thinking",
              process: [
                {
                  type: "tool_call",
                  toolName: "read_file",
                  toolCallId: "call_1",
                  status: "running",
                  input: { path: "huge-secret-input.txt", hugeBlob: "x".repeat(200) },
                },
                {
                  type: "tool_result",
                  toolName: "read_file",
                  toolCallId: "call_1",
                  status: "completed",
                  output: "full file contents here",
                },
              ],
            });
            await Bun.sleep(20);
            push({ type: "delta", text: "Answer text" });
            push({
              type: "completed",
              text: "Answer text",
              usage: {
                inputTokens: 120,
                outputTokens: 60,
                totalCostUsd: 0.012,
                durationMs: 40,
              },
            });
          },
          async *events() {
            while (!done || queue.length > 0) {
              if (queue.length === 0) {
                await new Promise<void>((r) => {
                  waiter = r;
                });
              }
              while (queue.length > 0) {
                const ev = queue.shift();
                if (ev) yield ev;
              }
            }
          },
          currentSessionId: () => "stub_proc_1",
          isAlive: () => true,
          async close() {
            done = true;
            waiter?.();
          },
          async respondToInputRequest(_qid, answer) {
            await Bun.sleep(40);
            pendingResolve?.(answer);
          },
        };
      },
    };

    kernel.engine.register(
      definePlugin({
        manifest: {
          id: "test-proc-runtime",
          name: "Test Proc",
          version: "1.0.0",
          inject: { required: ["runtimes"], optional: [] },
          permissions: ["runtime:register"],
        },
        async setup(ctx) {
          await ctx.effect(() => ctx.service("runtimes").register(stubRuntime));
        },
      }),
    );
    await kernel.start();
    const server = kernel.listen(0, "127.0.0.1");

    const baseUrl = `http://127.0.0.1:${server.port}`;
    const setupRes = await fetch(`${baseUrl}/api/core/auth/setup`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        setupToken: "setup-proc",
        username: "admin",
        displayName: "Admin",
        password: "password123",
      }),
    });
    const { token, org } = (await setupRes.json()) as { token: string; org: { id: string } };
    const authHeaders = { Authorization: `Bearer ${token}` };
    const jsonHeaders = { ...authHeaders, "Content-Type": "application/json" };

    const wsObj = (await (
      await fetch(`${baseUrl}/api/core/orgs/${org.id}/workspaces`, {
        method: "POST",
        headers: jsonHeaders,
        body: JSON.stringify({ name: "WS", path: wsDir }),
      })
    ).json()) as { id: string };
    const prj = (await (
      await fetch(`${baseUrl}/api/core/orgs/${org.id}/projects`, {
        method: "POST",
        headers: jsonHeaders,
        body: JSON.stringify({ name: "Prj", workspaceId: wsObj.id }),
      })
    ).json()) as { id: string };
    const ch = (await (
      await fetch(`${baseUrl}/api/core/projects/${prj.id}/channels`, {
        method: "POST",
        headers: jsonHeaders,
        body: JSON.stringify({ name: "general", type: "text" }),
      })
    ).json()) as { id: string };
    const agt = (await (
      await fetch(`${baseUrl}/api/core/orgs/${org.id}/agents`, {
        method: "POST",
        headers: jsonHeaders,
        body: JSON.stringify({
          kind: "stub",
          name: "Stub",
          handle: "stub",
          configWorkspaceId: wsObj.id,
          defaultWorkspaceId: wsObj.id,
        }),
      })
    ).json()) as { id: string };
    await fetch(`${baseUrl}/api/core/channels/${ch.id}/members`, {
      method: "PUT",
      headers: jsonHeaders,
      body: JSON.stringify({ members: [{ agentId: agt.id }] }),
    });

    // Connect WS to observe run.input_resolved
    const receivedEvents: Array<{ type: string; payload: Record<string, unknown> }> = [];
    const clientWs = new WebSocket(`ws://127.0.0.1:${server.port}/api/ws?token=${token}`);
    await new Promise<void>((resolve, reject) => {
      clientWs.addEventListener("open", () => resolve());
      clientWs.addEventListener("error", () => reject(new Error("WS failed")));
    });
    clientWs.addEventListener("message", (ev) => {
      receivedEvents.push(
        JSON.parse(String(ev.data)) as { type: string; payload: Record<string, unknown> },
      );
    });

    // 1. Trigger message that yields thinking, process, usage, and metrics
    await fetch(`${baseUrl}/api/core/conversations/channel/${ch.id}/messages`, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({ body: "analyze" }),
    });
    await kernel.orchestrator.waitForIdle(2_000);

    const msgsRes = await fetch(`${baseUrl}/api/core/conversations/channel/${ch.id}/messages`, {
      headers: authHeaders,
    });
    const msgs = (await msgsRes.json()) as Array<{
      id: string;
      senderType: string;
      metadata: {
        thinking?: string;
        process?: Array<Record<string, unknown>>;
        metrics?: {
          ttftMs?: number;
          tps?: number;
          inputTokens?: number;
          outputTokens?: number;
          costUsd?: number;
        };
      };
    }>;
    const reply = msgs.find((m) => m.senderType === "agent");
    if (!reply) throw new Error("missing agent reply");
    expect(reply.metadata.thinking).toBe("Step 1 thinking");
    expect(reply.metadata.metrics?.inputTokens).toBe(120);
    expect(reply.metadata.metrics?.outputTokens).toBe(60);
    expect(reply.metadata.metrics?.costUsd).toBe(0.012);
    expect(typeof reply.metadata.metrics?.ttftMs).toBe("number");
    expect(reply.metadata.metrics?.ttftMs ?? -1).toBeGreaterThanOrEqual(0);
    expect(typeof reply.metadata.metrics?.tps).toBe("number");
    expect(reply.metadata.metrics?.tps ?? 0).toBeGreaterThan(0);

    // List endpoint redacts heavy blobs
    expect(reply.metadata.process).toHaveLength(2);
    expect(reply.metadata.process?.[0]?.hasDetails).toBe(true);
    expect(reply.metadata.process?.[0]?.processIndex).toBe(0);
    expect(reply.metadata.process?.[0]?.input).toBeUndefined();
    expect(reply.metadata.process?.[1]?.output).toBeUndefined();

    // Lazy process item lookup returns full item + paired tool_result
    const itemRes = await fetch(`${baseUrl}/api/core/messages/${reply.id}/process-items/0`, {
      headers: authHeaders,
    });
    expect(itemRes.status).toBe(200);
    const detail = (await itemRes.json()) as {
      item: { toolName: string; input: { path: string } };
      result?: { output: string };
    };
    expect(detail.item.toolName).toBe("read_file");
    expect(detail.item.input.path).toBe("huge-secret-input.txt");
    expect(detail.result?.output).toBe("full file contents here");

    // Out-of-bounds returns 404
    const oobRes = await fetch(`${baseUrl}/api/core/messages/${reply.id}/process-items/99`, {
      headers: authHeaders,
    });
    expect(oobRes.status).toBe(404);

    // 2. Trigger ASK -> respondToInputRequest -> verify run.input_resolved broadcast
    await fetch(`${baseUrl}/api/core/conversations/channel/${ch.id}/messages`, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({ body: "ASK" }),
    });
    let questionId = "";
    for (let i = 0; i < 40; i++) {
      const pending = (await (
        await fetch(`${baseUrl}/api/core/conversations/channel/${ch.id}/input-requests`, {
          headers: authHeaders,
        })
      ).json()) as Array<{ questionId: string }>;
      if (pending[0]) {
        questionId = pending[0].questionId;
        break;
      }
      await Bun.sleep(20);
    }
    expect(questionId).toBeTruthy();
    const activeRes = await fetch(
      `${baseUrl}/api/core/conversations/channel/${ch.id}/active-runs`,
      { headers: authHeaders },
    );
    const [active] = (await activeRes.json()) as {
      runId: string;
      startedAt: number;
      elapsedMs: number;
    }[];
    if (!active) throw new Error("missing running request");
    const started = receivedEvents.find(
      (e) => e.type === "run.started" && e.payload.runId === active.runId,
    );
    expect(started?.payload.startedAt).toBe(active.startedAt);
    expect(active.elapsedMs).toBeGreaterThanOrEqual(25);

    const [inp1, inp2] = await Promise.all([
      fetch(`${baseUrl}/api/core/conversations/channel/${ch.id}/input-response`, {
        method: "POST",
        headers: jsonHeaders,
        body: JSON.stringify({ questionId, answer: "yes" }),
      }),
      fetch(`${baseUrl}/api/core/conversations/channel/${ch.id}/input-response`, {
        method: "POST",
        headers: jsonHeaders,
        body: JSON.stringify({ questionId, answer: "yes" }),
      }),
    ]);
    expect([inp1.status, inp2.status].sort()).toEqual([200, 409]);
    await kernel.orchestrator.waitForIdle(2_000);
    await Bun.sleep(30);

    const resolvedEv = receivedEvents.find((e) => e.type === "run.input_resolved");
    expect(resolvedEv).toBeDefined();
    expect(resolvedEv?.payload.questionId).toBe(questionId);
    const delta = receivedEvents.find(
      (e) => e.type === "run.delta" && e.payload.runId === active.runId,
    );
    expect(delta?.payload.startedAt).toBe(active.startedAt);
    expect(delta?.payload.elapsedMs as number).toBeGreaterThanOrEqual(active.elapsedMs);
    const final = kernel.chat.listMessages("channel", ch.id).at(-1);
    expect(MessageMetricsSchema.parse(final?.metadata.metrics).durationMs).toBeGreaterThanOrEqual(
      active.elapsedMs + 30,
    );

    clientWs.close();
  });

  test("computeMessageMetrics and RunGenerationTimer match v1 Working/TTFT/TPS semantics", async () => {
    const { computeMessageMetrics } = await import("../src/services/orchestrator-metadata.ts");
    const { RunGenerationTimer } = await import("../src/services/orchestrator-stream.ts");

    // 1. Wall-clock durationMs always powers Working; durationApiMs takes precedence over raw wall-clock for TPS
    const claudeMetrics = computeMessageMetrics({
      startedAt: 10_000,
      firstTokenAt: 50_000,
      completedAt: 348_000,
      usage: {
        outputTokens: 1114,
        durationMs: 120_000,
        durationApiMs: 20_000,
      },
    });
    expect(claudeMetrics?.durationMs).toBe(338_000);
    expect(claudeMetrics?.ttftMs).toBe(40_000);
    expect(claudeMetrics?.tps).toBe(55.7);

    // 2. RunGenerationTimer excludes local tool execution pauses from observedGenerationMs
    const timer = new RunGenerationTimer(1_000);
    timer.observeDelta({ type: "delta", text: "step1" }, 1_200);
    timer.observeDelta(
      {
        type: "delta",
        text: "",
        process: [{ type: "tool_call", toolName: "Bash", toolCallId: "tc_1", status: "running" }],
      },
      2_200,
    );
    // 30s local tool pause should NOT count as LLM generation time
    timer.observeDelta(
      {
        type: "delta",
        text: "",
        process: [{ type: "tool_result", toolCallId: "tc_1", status: "completed" }],
      },
      32_200,
    );
    timer.observeDelta({ type: "delta", text: "step2" }, 32_500);
    const observedGenMs = timer.finish(34_500);
    // Step 1: 2200 - 1200 = 1000ms; Step 2: 34500 - 32500 = 2000ms => 3000ms total
    expect(observedGenMs).toBe(3_000);

    const toolTurnMetrics = computeMessageMetrics({
      startedAt: 1_000,
      firstTokenAt: 1_200,
      observedGenerationMs: observedGenMs,
      completedAt: 34_500,
      usage: { outputTokens: 150 },
    });
    expect(toolTurnMetrics?.durationMs).toBe(33_500);
    expect(toolTurnMetrics?.tps).toBe(50);
  });
});
