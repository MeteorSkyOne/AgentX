import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClaudeRuntimePlugin } from "@agentx/plugin-runtime-claude";
import { createCodexRuntimePlugin } from "@agentx/plugin-runtime-codex";
import type { ScheduledTask, ScheduledTaskRun } from "@agentx/plugin-scheduled-tasks/schema";
import type {
  AgentRuntimeProvider,
  AgentSessionHandle,
  RuntimeEvent,
  StartSessionRequest,
} from "@agentx/plugin-sdk";
import { assembleAgentX } from "../src/cli.ts";

async function waitFor<T>(fn: () => T | Promise<T>, pred: (v: T) => boolean, timeoutMs = 4_000) {
  const deadline = Date.now() + timeoutMs;
  let last!: T;
  while (Date.now() < deadline) {
    last = await fn();
    if (pred(last)) return last;
    await Bun.sleep(20);
  }
  return last;
}

function writeStatefulMockClaudeCli(dir: string): string {
  const scriptPath = join(dir, "mock-claude-stateful.mjs");
  const script = `#!/usr/bin/env ${process.execPath}
import { createInterface } from "node:readline";
const history = [];
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let parsed;
  try { parsed = JSON.parse(trimmed); } catch { return; }
  if (parsed.type !== "user") return;
  const content = parsed.message?.content ?? "";
  const text = typeof content === "string" ? content : Array.isArray(content) ? content.map((c) => c.text ?? "").join("") : "";
  const reply = \`PID=\${process.pid}|HIST=\${JSON.stringify(history)}|CUR=\${text}\`;
  history.push(text);
  process.stdout.write(JSON.stringify({
    type: "assistant",
    session_id: \`claude-sid-\${process.pid}\`,
    message: { content: [{ type: "text", text: reply }] },
  }) + "\\n");
  process.stdout.write(JSON.stringify({
    type: "result",
    subtype: "success",
    session_id: \`claude-sid-\${process.pid}\`,
    result: reply,
    is_error: false,
  }) + "\\n");
});
`;
  writeFileSync(scriptPath, script, "utf8");
  chmodSync(scriptPath, 0o755);
  return scriptPath;
}

function writeStatefulMockCodexCli(
  dir: string,
  options: { turnReadyFile?: string; initDelayMarkerFile?: string; initStartedFile?: string } = {},
): string {
  const scriptPath = join(dir, "mock-codex-stateful.mjs");
  const readyFileLiteral = JSON.stringify(options.turnReadyFile ?? "");
  const initDelayMarkerLiteral = JSON.stringify(options.initDelayMarkerFile ?? "");
  const initStartedLiteral = JSON.stringify(options.initStartedFile ?? "");
  const script = `#!/usr/bin/env ${process.execPath}
import { existsSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
const readyFile = ${readyFileLiteral};
const initDelayMarker = ${initDelayMarkerLiteral};
const initStartedFile = ${initStartedLiteral};
let threadSeq = 0;
let turnSeq = 0;
let activeTurn = null;
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");

rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let req;
  try { req = JSON.parse(trimmed); } catch { return; }
  if (req.method === "initialize") {
    if (initStartedFile) {
      try { writeFileSync(initStartedFile, String(process.pid), "utf8"); } catch {}
    }
    const delayMs = initDelayMarker && existsSync(initDelayMarker) ? 700 : 0;
    const replyInit = () => send({ jsonrpc: "2.0", id: req.id, result: { userAgent: "mock-codex" } });
    if (delayMs > 0) setTimeout(replyInit, delayMs);
    else replyInit();
    return;
  }
  if (req.method === "thread/start") {
    const tid = \`thread-\${++threadSeq}\`;
    send({ jsonrpc: "2.0", id: req.id, result: { thread: { id: tid }, model: "mock-codex" } });
    return;
  }
  if (req.method === "thread/resume") {
    const tid = req.params?.threadId ?? \`thread-\${++threadSeq}\`;
    send({ jsonrpc: "2.0", id: req.id, result: { thread: { id: tid }, model: "mock-codex" } });
    return;
  }
  if (req.method === "turn/start") {
    const tid = req.params?.threadId ?? "thread-1";
    const turnId = \`turn-\${++turnSeq}\`;
    const parts = Array.isArray(req.params?.input) ? req.params.input : [];
    const text = parts.map((p) => p.text ?? "").join("");
    send({ jsonrpc: "2.0", id: req.id, result: { turn: { id: turnId } } });
    send({ jsonrpc: "2.0", method: "turn/started", params: { threadId: tid, turn: { id: turnId } } });
    if (readyFile && text.includes("slow-ordinary")) {
      try { writeFileSync(readyFile, turnId, "utf8"); } catch {}
    }
    activeTurn = { threadId: tid, turnId, texts: [text] };
    const delayMs = text.includes("slow-ordinary") ? 450 : 30;
    setTimeout(() => {
      if (!activeTurn || activeTurn.turnId !== turnId) return;
      const body = \`\${tid} \${turnId} \${activeTurn.texts.join(" + ")}\`;
      const itemId = \`item-\${turnId}\`;
      send({
        jsonrpc: "2.0",
        method: "item/agentMessage/delta",
        params: { threadId: tid, turnId, itemId, delta: body },
      });
      send({
        jsonrpc: "2.0",
        method: "item/completed",
        params: { threadId: tid, turnId, item: { id: itemId, type: "agentMessage", text: body } },
      });
      send({
        jsonrpc: "2.0",
        method: "turn/completed",
        params: { threadId: tid, turn: { id: turnId, status: "completed" } },
      });
      activeTurn = null;
    }, delayMs);
    return;
  }
  if (req.method === "turn/steer") {
    const parts = Array.isArray(req.params?.input) ? req.params.input : [];
    const text = parts.map((p) => p.text ?? "").join("");
    if (activeTurn) activeTurn.texts.push(text);
    send({ jsonrpc: "2.0", id: req.id, result: { accepted: true } });
    return;
  }
});
`;
  writeFileSync(scriptPath, script, "utf8");
  chmodSync(scriptPath, 0o755);
  return scriptPath;
}

describe("Scheduled Tasks R2 Hardening (TDD): persistent freshContext, allowSteer=false, dynamic queue re-resolution, and dispatch-phase cancellation", () => {
  test("P1 #1: resets stateful persistent Claude process context on consecutive freshContext runs while preserving ordinary reuse", async () => {
    const base = mkdtempSync(join(tmpdir(), "agentx-sched-r2-claude-"));
    const dbPath = join(base, "agentx.db");
    const wsDir = join(base, "ws");
    mkdirSync(wsDir, { recursive: true });
    const mockClaude = writeStatefulMockClaudeCli(base);

    const kernel = await assembleAgentX({ dbPath, setupToken: "r2-claude" });
    await kernel.start();
    try {
      await kernel.engine.reloadPlugin(
        "@agentx/plugin-runtime-claude",
        createClaudeRuntimePlugin({ command: mockClaude }),
      );

      const setup = await kernel.auth.setupAdmin({
        setupToken: "r2-claude",
        username: "alice",
        displayName: "Alice",
        password: "password123",
        orgName: "Org Claude",
      });
      const headers = {
        authorization: `Bearer ${setup.token}`,
        "content-type": "application/json",
      };
      const ws = kernel.chat.createWorkspace({
        orgId: setup.org.id,
        name: "WS",
        path: wsDir,
        createdBy: setup.user.id,
      });
      const project = kernel.chat.createProject({
        orgId: setup.org.id,
        name: "Proj Claude",
        workspaceId: ws.id,
        createdBy: setup.user.id,
      });
      const ch = kernel.chat.createChannel({
        orgId: setup.org.id,
        projectId: project.id,
        type: "text",
        name: "claude-ch",
      });
      const agent = kernel.chat.createAgent({
        orgId: setup.org.id,
        kind: "claude",
        name: "ClaudeBot",
        handle: "claudebot",
        configWorkspaceId: ws.id,
        defaultWorkspaceId: ws.id,
      });
      kernel.chat.setConversationMembers("channel", ch.id, [{ agentId: agent.id }]);

      // 1. Warmup ordinary message -> empty history
      await kernel.orchestrator.sendMessage({
        orgId: setup.org.id,
        conversationType: "channel",
        conversationId: ch.id,
        senderId: setup.user.id,
        body: "warmup",
      });
      await kernel.orchestrator.waitForIdle(4_000);

      // 2. Ordinary (non-fresh) scheduled task -> MUST reuse same PID and see ["warmup"]
      const ordRes = await kernel.httpApp.request(
        `/api/plugins/scheduled-tasks/projects/${project.id}/tasks`,
        {
          method: "POST",
          headers,
          body: JSON.stringify({
            name: "Ordinary",
            kind: "agent_prompt",
            schedule: "@daily",
            conversationType: "channel",
            conversationId: ch.id,
            agentId: agent.id,
            prompt: "ordinary",
            freshContext: false,
          }),
        },
      );
      const ordTask = ((await ordRes.json()) as { task: ScheduledTask }).task;
      const ordRunRes = await kernel.httpApp.request(
        `/api/plugins/scheduled-tasks/tasks/${ordTask.id}/run`,
        { method: "POST", headers },
      );
      const ordRun = ((await ordRunRes.json()) as { run: ScheduledTaskRun }).run;
      await waitFor(
        async () => {
          const r = await kernel.httpApp.request(
            `/api/plugins/scheduled-tasks/tasks/${ordTask.id}/runs`,
            { headers },
          );
          return ((await r.json()) as { runs: ScheduledTaskRun[] }).runs.find(
            (x) => x.id === ordRun.id,
          );
        },
        (r) => r?.status === "completed",
      );

      // 3. Fresh scheduled task -> run TWICE consecutively -> BOTH MUST get empty history [] on brand-new processes!
      const freshRes = await kernel.httpApp.request(
        `/api/plugins/scheduled-tasks/projects/${project.id}/tasks`,
        {
          method: "POST",
          headers,
          body: JSON.stringify({
            name: "Fresh Task",
            kind: "agent_prompt",
            schedule: "@daily",
            conversationType: "channel",
            conversationId: ch.id,
            agentId: agent.id,
            prompt: "fresh-run",
            freshContext: true,
          }),
        },
      );
      const freshTask = ((await freshRes.json()) as { task: ScheduledTask }).task;

      for (let i = 0; i < 2; i++) {
        const rRes = await kernel.httpApp.request(
          `/api/plugins/scheduled-tasks/tasks/${freshTask.id}/run`,
          { method: "POST", headers },
        );
        const run = ((await rRes.json()) as { run: ScheduledTaskRun }).run;
        const done = await waitFor(
          async () => {
            const r = await kernel.httpApp.request(
              `/api/plugins/scheduled-tasks/tasks/${freshTask.id}/runs`,
              { headers },
            );
            return ((await r.json()) as { runs: ScheduledTaskRun[] }).runs.find(
              (x) => x.id === run.id,
            );
          },
          (r) => r?.status === "completed",
        );
        expect(done?.status).toBe("completed");
      }

      const replies = kernel.chat
        .listMessages("channel", ch.id, 50)
        .filter((m) => m.senderType === "agent")
        .map((m) => m.body);
      expect(replies.length).toBe(4);
      const parseReply = (b: string) => {
        const m = /^PID=(\d+)\|HIST=(\[.*\])\|CUR=(.*)$/.exec(b);
        return { pid: m?.[1] ?? "", hist: JSON.parse(m?.[2] ?? "[]") as string[] };
      };
      const r0 = parseReply(replies[0] ?? "");
      const r1 = parseReply(replies[1] ?? "");
      const r2 = parseReply(replies[2] ?? "");
      const r3 = parseReply(replies[3] ?? "");

      expect(r0.hist).toEqual([]);
      expect(r1.pid).toBe(r0.pid);
      expect(r1.hist).toEqual(["warmup"]);
      expect(r2.hist).toEqual([]);
      expect(r2.pid).not.toBe(r1.pid);
      expect(r3.hist).toEqual([]);
      expect(r3.pid).not.toBe(r2.pid);
    } finally {
      await kernel.shutdown();
      rmSync(base, { recursive: true, force: true });
    }
  });

  test("P1 #2: disables Steer for queued scheduled tasks on Codex so freshContext, run tracking, and notify=false remain intact", async () => {
    const base = mkdtempSync(join(tmpdir(), "agentx-sched-r2-codex-"));
    const dbPath = join(base, "agentx.db");
    const wsDir = join(base, "ws");
    mkdirSync(wsDir, { recursive: true });
    const turnReadyFile = join(base, "codex-turn-ready");
    const mockCodex = writeStatefulMockCodexCli(base, { turnReadyFile });

    const kernel = await assembleAgentX({ dbPath, setupToken: "r2-codex" });
    await kernel.start();
    try {
      await kernel.engine.reloadPlugin(
        "@agentx/plugin-runtime-codex",
        createCodexRuntimePlugin({ command: mockCodex }),
      );

      const setup = await kernel.auth.setupAdmin({
        setupToken: "r2-codex",
        username: "alice",
        displayName: "Alice",
        password: "password123",
        orgName: "Org Codex",
      });
      const headers = {
        authorization: `Bearer ${setup.token}`,
        "content-type": "application/json",
      };
      const ws = kernel.chat.createWorkspace({
        orgId: setup.org.id,
        name: "WS",
        path: wsDir,
        createdBy: setup.user.id,
      });
      const project = kernel.chat.createProject({
        orgId: setup.org.id,
        name: "Proj Codex",
        workspaceId: ws.id,
        createdBy: setup.user.id,
      });
      const ch = kernel.chat.createChannel({
        orgId: setup.org.id,
        projectId: project.id,
        type: "text",
        name: "codex-ch",
      });
      const agent = kernel.chat.createAgent({
        orgId: setup.org.id,
        kind: "codex",
        name: "CodexBot",
        handle: "codexbot",
        configWorkspaceId: ws.id,
        defaultWorkspaceId: ws.id,
      });
      kernel.chat.setConversationMembers("channel", ch.id, [{ agentId: agent.id }]);

      const taskRes = await kernel.httpApp.request(
        `/api/plugins/scheduled-tasks/projects/${project.id}/tasks`,
        {
          method: "POST",
          headers,
          body: JSON.stringify({
            name: "Fresh Quiet Codex",
            kind: "agent_prompt",
            schedule: "@daily",
            conversationType: "channel",
            conversationId: ch.id,
            agentId: agent.id,
            prompt: "scheduled-fresh",
            freshContext: true,
            notify: false,
          }),
        },
      );
      const task = ((await taskRes.json()) as { task: ScheduledTask }).task;

      // Start ordinary slow turn (400ms) -> becomes steerable on Codex
      const ordMsg = await kernel.orchestrator.sendMessage({
        orgId: setup.org.id,
        conversationType: "channel",
        conversationId: ch.id,
        senderId: setup.user.id,
        body: "slow-ordinary",
      });
      await waitFor(
        () => kernel.orchestrator.listActiveRuns("channel", ch.id),
        (runs) => runs.length === 1,
      );

      // Wait deterministically until Codex turn/started has fired and session is steerable
      await waitFor(
        () => existsSync(turnReadyFile),
        (v) => v === true,
        3_000,
      );
      await Bun.sleep(40);

      // Enqueue scheduled task while ordinary turn is active & steerable
      const runRes = await kernel.httpApp.request(
        `/api/plugins/scheduled-tasks/tasks/${task.id}/run`,
        { method: "POST", headers },
      );
      const run = ((await runRes.json()) as { run: ScheduledTaskRun }).run;

      const queued = await waitFor(
        () => kernel.orchestrator.listQueuedPrompts("channel", ch.id),
        (q) => q.length === 1,
      );
      expect(queued[0]?.canSteer).toBe(false);

      // HTTP queue snapshot MUST also report canSteer=false, and POST /steer MUST reject with 409!
      const httpQueueRes = await kernel.httpApp.request(
        `/api/core/conversations/channel/${ch.id}/queue`,
        { headers },
      );
      expect(httpQueueRes.status).toBe(200);
      const httpQueue = (await httpQueueRes.json()) as Array<{
        queueId: string;
        canSteer: boolean;
      }>;
      expect(httpQueue[0]?.canSteer).toBe(false);

      const steerRes = await kernel.httpApp.request(
        `/api/core/conversations/channel/${ch.id}/queue/${queued[0]?.queueId}/steer`,
        { method: "POST", headers },
      );
      expect(steerRes.status).toBe(409);

      // Scheduled run MUST remain 'running' until its own fresh Codex turn finishes
      const midRunsRes = await kernel.httpApp.request(
        `/api/plugins/scheduled-tasks/tasks/${task.id}/runs`,
        { headers },
      );
      expect(
        ((await midRunsRes.json()) as { runs: ScheduledTaskRun[] }).runs.find(
          (r) => r.id === run.id,
        )?.status,
      ).toBe("running");

      // Wait for both ordinary and scheduled fresh turns to finish
      const doneRun = await waitFor(
        async () => {
          const r = await kernel.httpApp.request(
            `/api/plugins/scheduled-tasks/tasks/${task.id}/runs`,
            { headers },
          );
          return ((await r.json()) as { runs: ScheduledTaskRun[] }).runs.find(
            (x) => x.id === run.id,
          );
        },
        (r) => r?.status === "completed",
        4_000,
      );
      expect(doneRun?.status).toBe("completed");

      const replies = kernel.chat
        .listMessages("channel", ch.id, 50)
        .filter((m) => m.senderType === "agent");
      expect(replies.length).toBe(2);
      // Reply 0 belongs to ordinary message on thread-1 without suppressNotifications
      expect(replies[0]?.replyToId).toBe(ordMsg.id);
      expect(replies[0]?.body).toContain("thread-1");
      expect(replies[0]?.body).not.toContain("scheduled-fresh");
      expect(replies[0]?.metadata.suppressNotifications).toBeUndefined();
      // Reply 1 belongs to scheduled message on brand-new thread-2 WITH suppressNotifications
      expect(replies[1]?.replyToId).toBe(doneRun?.messageId ?? "");
      expect(replies[1]?.body).toContain("thread-2");
      expect(replies[1]?.body).toContain("scheduled-fresh");
      expect(replies[1]?.metadata.suppressNotifications).toBe(true);
    } finally {
      await kernel.shutdown();
      rmSync(base, { recursive: true, force: true });
    }
  });

  test("P1 #3: re-resolves channel/thread membership, enabled flag, and runWorkspaceId when queued task acquires slot", async () => {
    const base = mkdtempSync(join(tmpdir(), "agentx-sched-r2-member-"));
    const dbPath = join(base, "agentx.db");
    const ws1Dir = join(base, "ws1");
    const ws2Dir = join(base, "ws2");
    mkdirSync(ws1Dir, { recursive: true });
    mkdirSync(ws2Dir, { recursive: true });

    const kernel = await assembleAgentX({ dbPath, setupToken: "r2-member" });
    await kernel.start();
    try {
      const setup = await kernel.auth.setupAdmin({
        setupToken: "r2-member",
        username: "alice",
        displayName: "Alice",
        password: "password123",
        orgName: "Org Mem",
      });
      const headers = {
        authorization: `Bearer ${setup.token}`,
        "content-type": "application/json",
      };
      const ws1 = kernel.chat.createWorkspace({
        orgId: setup.org.id,
        name: "WS1",
        path: ws1Dir,
        createdBy: setup.user.id,
      });
      const ws2 = kernel.chat.createWorkspace({
        orgId: setup.org.id,
        name: "WS2",
        path: ws2Dir,
        createdBy: setup.user.id,
      });
      const project = kernel.chat.createProject({
        orgId: setup.org.id,
        name: "Proj Mem",
        workspaceId: ws1.id,
        createdBy: setup.user.id,
      });
      const chRemoved = kernel.chat.createChannel({
        orgId: setup.org.id,
        projectId: project.id,
        type: "text",
        name: "ch-removed",
      });
      const chRebound = kernel.chat.createChannel({
        orgId: setup.org.id,
        projectId: project.id,
        type: "text",
        name: "ch-rebound",
      });

      const observedWorkspaces: string[] = [];
      const fakeProvider = kernel.runtimes.get("fake") as AgentRuntimeProvider;
      kernel.runtimes.register({
        kind: "ws-spy",
        displayName: "WS Spy",
        async startSession(
          req: StartSessionRequest,
          signal?: AbortSignal,
        ): Promise<AgentSessionHandle> {
          observedWorkspaces.push(req.workspacePath);
          const inner = await fakeProvider.startSession(req, signal);
          return {
            send: (input, s) => inner.send(input, s),
            events: (): AsyncIterable<RuntimeEvent> => inner.events(),
            currentSessionId: () => inner.currentSessionId(),
            isAlive: () => inner.isAlive(),
            close: () => inner.close(),
            respondToInputRequest: (qid, ans) => inner.respondToInputRequest(qid, ans),
          };
        },
      });

      const alpha = kernel.chat.createAgent({
        orgId: setup.org.id,
        kind: "ws-spy",
        name: "Alpha",
        handle: "alpha",
        configWorkspaceId: ws1.id,
        defaultWorkspaceId: ws1.id,
      });
      const beta = kernel.chat.createAgent({
        orgId: setup.org.id,
        kind: "ws-spy",
        name: "Beta",
        handle: "beta",
        configWorkspaceId: ws1.id,
        defaultWorkspaceId: ws1.id,
      });
      kernel.chat.setConversationMembers("channel", chRemoved.id, [{ agentId: alpha.id }]);
      kernel.chat.setConversationMembers("channel", chRebound.id, [
        { agentId: alpha.id, runWorkspaceId: ws1.id },
      ]);

      // 3a. Member removed while scheduled task is queued -> MUST fail without executing or resetting session
      kernel.chat.upsertAgentSession({
        agentId: alpha.id,
        conversationType: "channel",
        conversationId: chRemoved.id,
        providerSessionId: "keep-alpha-session",
        status: "idle",
      });
      const removedTaskRes = await kernel.httpApp.request(
        `/api/plugins/scheduled-tasks/projects/${project.id}/tasks`,
        {
          method: "POST",
          headers,
          body: JSON.stringify({
            name: "Queued Removed",
            kind: "agent_prompt",
            schedule: "@daily",
            conversationType: "channel",
            conversationId: chRemoved.id,
            agentId: alpha.id,
            prompt: "queued for alpha",
            freshContext: true,
          }),
        },
      );
      const removedTask = ((await removedTaskRes.json()) as { task: ScheduledTask }).task;

      await kernel.orchestrator.sendMessage({
        orgId: setup.org.id,
        conversationType: "channel",
        conversationId: chRemoved.id,
        senderId: setup.user.id,
        body: "[ask] ordinary?",
      });
      const qRemoved = await waitFor(
        () => kernel.orchestrator.listPendingInputRequests("channel", chRemoved.id),
        (qs) => qs.length === 1,
      );
      const rRemRes = await kernel.httpApp.request(
        `/api/plugins/scheduled-tasks/tasks/${removedTask.id}/run`,
        { method: "POST", headers },
      );
      const rRem = ((await rRemRes.json()) as { run: ScheduledTaskRun }).run;
      await waitFor(
        () => kernel.orchestrator.listQueuedPrompts("channel", chRemoved.id),
        (q) => q.length === 1,
      );

      // Remove alpha from channel while scheduled task is queued
      const putRes = await kernel.httpApp.request(`/api/core/channels/${chRemoved.id}/members`, {
        method: "PUT",
        headers,
        body: JSON.stringify({ members: [{ agentId: beta.id }] }),
      });
      expect(putRes.status).toBe(200);

      // Answer foreground -> alpha finishes, queued scheduled task MUST fail without running alpha!
      await kernel.orchestrator.respondToInputRequest(
        "channel",
        chRemoved.id,
        qRemoved[0]?.questionId ?? "",
        "proceed",
      );
      const settledRemoved = await waitFor(
        async () => {
          const res = await kernel.httpApp.request(
            `/api/plugins/scheduled-tasks/tasks/${removedTask.id}/runs`,
            { headers },
          );
          return ((await res.json()) as { runs: ScheduledTaskRun[] }).runs.find(
            (r) => r.id === rRem.id,
          );
        },
        (r) => r?.status === "failed" || r?.status === "completed",
        3_000,
      );
      expect(settledRemoved?.status).toBe("failed");
      const removedReplies = kernel.chat
        .listMessages("channel", chRemoved.id, 50)
        .filter((m) => m.senderType === "agent");
      expect(removedReplies.length).toBe(1);
      expect(removedReplies[0]?.body).toContain("Fake received answer: proceed");

      // 3a-ii. Agent disabled while scheduled task is queued -> MUST fail without executing!
      const chDisable = kernel.chat.createChannel({
        orgId: setup.org.id,
        projectId: project.id,
        type: "text",
        name: "ch-disable",
      });
      const gamma = kernel.chat.createAgent({
        orgId: setup.org.id,
        kind: "ws-spy",
        name: "Gamma",
        handle: "gamma",
        configWorkspaceId: ws1.id,
        defaultWorkspaceId: ws1.id,
      });
      kernel.chat.setConversationMembers("channel", chDisable.id, [{ agentId: gamma.id }]);
      const disTaskRes = await kernel.httpApp.request(
        `/api/plugins/scheduled-tasks/projects/${project.id}/tasks`,
        {
          method: "POST",
          headers,
          body: JSON.stringify({
            name: "Queued Disabled",
            kind: "agent_prompt",
            schedule: "@daily",
            conversationType: "channel",
            conversationId: chDisable.id,
            agentId: gamma.id,
            prompt: "queued for disabled gamma",
            freshContext: true,
          }),
        },
      );
      const disTask = ((await disTaskRes.json()) as { task: ScheduledTask }).task;
      await kernel.orchestrator.sendMessage({
        orgId: setup.org.id,
        conversationType: "channel",
        conversationId: chDisable.id,
        senderId: setup.user.id,
        body: "[ask] hold gamma?",
      });
      const qDis = await waitFor(
        () => kernel.orchestrator.listPendingInputRequests("channel", chDisable.id),
        (qs) => qs.length === 1,
      );
      const rDisRes = await kernel.httpApp.request(
        `/api/plugins/scheduled-tasks/tasks/${disTask.id}/run`,
        { method: "POST", headers },
      );
      const rDis = ((await rDisRes.json()) as { run: ScheduledTaskRun }).run;
      await waitFor(
        () => kernel.orchestrator.listQueuedPrompts("channel", chDisable.id),
        (q) => q.length === 1,
      );
      kernel.db.sqlite
        .query("UPDATE agents SET flags_json = ? WHERE id = ?")
        .run(JSON.stringify({ ...gamma.flags, enabled: false }), gamma.id);
      await kernel.orchestrator.respondToInputRequest(
        "channel",
        chDisable.id,
        qDis[0]?.questionId ?? "",
        "proceed",
      );
      const settledDis = await waitFor(
        async () => {
          const res = await kernel.httpApp.request(
            `/api/plugins/scheduled-tasks/tasks/${disTask.id}/runs`,
            { headers },
          );
          return ((await res.json()) as { runs: ScheduledTaskRun[] }).runs.find(
            (r) => r.id === rDis.id,
          );
        },
        (r) => r?.status === "failed" || r?.status === "completed",
        3_000,
      );
      expect(settledDis?.status).toBe("failed");
      expect(
        kernel.chat
          .listMessages("channel", chDisable.id, 50)
          .filter((m) => m.senderType === "agent").length,
      ).toBe(1);

      // 3a-iii. Thread member removed while queued -> MUST fail without executing!
      const chForum = kernel.chat.createChannel({
        orgId: setup.org.id,
        projectId: project.id,
        type: "forum",
        name: "forum-rem",
      });
      const thr = kernel.chat.createThread({
        orgId: setup.org.id,
        projectId: project.id,
        channelId: chForum.id,
        title: "Thread Member Test",
        createdBy: setup.user.id,
      });
      // Both agents remain in the parent forum. Only the post roster changes while queued.
      kernel.chat.setConversationMembers("channel", chForum.id, [
        { agentId: alpha.id },
        { agentId: beta.id },
      ]);
      kernel.chat.setConversationMembers("thread", thr.id, [{ agentId: alpha.id }]);
      const thrTaskRes = await kernel.httpApp.request(
        `/api/plugins/scheduled-tasks/projects/${project.id}/tasks`,
        {
          method: "POST",
          headers,
          body: JSON.stringify({
            name: "Queued Thread Removed",
            kind: "agent_prompt",
            schedule: "@daily",
            conversationType: "thread",
            conversationId: thr.id,
            agentId: alpha.id,
            prompt: "queued thread prompt",
          }),
        },
      );
      expect(thrTaskRes.ok).toBe(true);
      const thrTask = ((await thrTaskRes.json()) as { task: ScheduledTask }).task;
      await kernel.orchestrator.sendMessage({
        orgId: setup.org.id,
        conversationType: "thread",
        conversationId: thr.id,
        senderId: setup.user.id,
        body: "[ask] hold thread?",
      });
      const qThr = await waitFor(
        () => kernel.orchestrator.listPendingInputRequests("thread", thr.id),
        (qs) => qs.length === 1,
      );
      const rThrRes = await kernel.httpApp.request(
        `/api/plugins/scheduled-tasks/tasks/${thrTask.id}/run`,
        { method: "POST", headers },
      );
      const rThr = ((await rThrRes.json()) as { run: ScheduledTaskRun }).run;
      await waitFor(
        () => kernel.orchestrator.listQueuedPrompts("thread", thr.id),
        (q) => q.length === 1,
      );
      kernel.chat.setConversationMembers("thread", thr.id, [{ agentId: beta.id }]);
      await kernel.orchestrator.respondToInputRequest(
        "thread",
        thr.id,
        qThr[0]?.questionId ?? "",
        "proceed",
      );
      const settledThr = await waitFor(
        async () => {
          const res = await kernel.httpApp.request(
            `/api/plugins/scheduled-tasks/tasks/${thrTask.id}/runs`,
            { headers },
          );
          return ((await res.json()) as { runs: ScheduledTaskRun[] }).runs.find(
            (r) => r.id === rThr.id,
          );
        },
        (r) => r?.status === "failed" || r?.status === "completed",
        3_000,
      );
      expect(settledThr?.status).toBe("failed");
      expect(
        kernel.chat.listMessages("thread", thr.id, 50).filter((m) => m.senderType === "agent")
          .length,
      ).toBe(1);

      // 3b. Workspace rebound from ws1 -> ws2 while queued -> MUST execute in ws2!
      observedWorkspaces.length = 0;
      const reboundTaskRes = await kernel.httpApp.request(
        `/api/plugins/scheduled-tasks/projects/${project.id}/tasks`,
        {
          method: "POST",
          headers,
          body: JSON.stringify({
            name: "Queued Rebound WS",
            kind: "agent_prompt",
            schedule: "@daily",
            conversationType: "channel",
            conversationId: chRebound.id,
            agentId: alpha.id,
            prompt: "run in updated ws",
          }),
        },
      );
      const reboundTask = ((await reboundTaskRes.json()) as { task: ScheduledTask }).task;
      await kernel.orchestrator.sendMessage({
        orgId: setup.org.id,
        conversationType: "channel",
        conversationId: chRebound.id,
        senderId: setup.user.id,
        body: "[ask] hold ws1?",
      });
      const qReb = await waitFor(
        () => kernel.orchestrator.listPendingInputRequests("channel", chRebound.id),
        (qs) => qs.length === 1,
      );
      const rRebRes = await kernel.httpApp.request(
        `/api/plugins/scheduled-tasks/tasks/${reboundTask.id}/run`,
        { method: "POST", headers },
      );
      const rReb = ((await rRebRes.json()) as { run: ScheduledTaskRun }).run;
      await waitFor(
        () => kernel.orchestrator.listQueuedPrompts("channel", chRebound.id),
        (q) => q.length === 1,
      );

      kernel.chat.setConversationMembers("channel", chRebound.id, [
        { agentId: alpha.id, runWorkspaceId: ws2.id },
      ]);
      await kernel.orchestrator.respondToInputRequest(
        "channel",
        chRebound.id,
        qReb[0]?.questionId ?? "",
        "proceed",
      );
      const settledReb = await waitFor(
        async () => {
          const res = await kernel.httpApp.request(
            `/api/plugins/scheduled-tasks/tasks/${reboundTask.id}/runs`,
            { headers },
          );
          return ((await res.json()) as { runs: ScheduledTaskRun[] }).runs.find(
            (r) => r.id === rReb.id,
          );
        },
        (r) => r?.status === "completed",
        3_000,
      );
      expect(settledReb?.status).toBe("completed");
      expect(observedWorkspaces).toEqual([ws1Dir, ws2Dir]);
    } finally {
      await kernel.shutdown();
      rmSync(base, { recursive: true, force: true });
    }
  });

  test("P1 #4: honors cancellation during message.beforeSend, reloadPlugin, and run.started without leaking messages or clobbering sessions", async () => {
    const base = mkdtempSync(join(tmpdir(), "agentx-sched-r2-prep-"));
    const dbPath = join(base, "agentx.db");
    const wsDir = join(base, "ws");
    mkdirSync(wsDir, { recursive: true });

    const kernel = await assembleAgentX({ dbPath, setupToken: "r2-prep" });
    await kernel.start();
    try {
      const setup = await kernel.auth.setupAdmin({
        setupToken: "r2-prep",
        username: "alice",
        displayName: "Alice",
        password: "password123",
        orgName: "Org Prep",
      });
      const headers = {
        authorization: `Bearer ${setup.token}`,
        "content-type": "application/json",
      };
      const ws = kernel.chat.createWorkspace({
        orgId: setup.org.id,
        name: "WS",
        path: wsDir,
        createdBy: setup.user.id,
      });
      const project = kernel.chat.createProject({
        orgId: setup.org.id,
        name: "Proj Prep",
        workspaceId: ws.id,
        createdBy: setup.user.id,
      });
      const chA = kernel.chat.createChannel({
        orgId: setup.org.id,
        projectId: project.id,
        type: "text",
        name: "prep-a",
      });
      const chB = kernel.chat.createChannel({
        orgId: setup.org.id,
        projectId: project.id,
        type: "text",
        name: "prep-b",
      });
      const chC = kernel.chat.createChannel({
        orgId: setup.org.id,
        projectId: project.id,
        type: "text",
        name: "prep-c",
      });
      const alpha = kernel.chat.createAgent({
        orgId: setup.org.id,
        kind: "fake",
        name: "Alpha",
        handle: "alpha",
        configWorkspaceId: ws.id,
        defaultWorkspaceId: ws.id,
      });
      kernel.chat.setConversationMembers("channel", chA.id, [{ agentId: alpha.id }]);
      kernel.chat.setConversationMembers("channel", chB.id, [{ agentId: alpha.id }]);
      kernel.chat.setConversationMembers("channel", chC.id, [{ agentId: alpha.id }]);

      const gates = {
        beforeSend: null as (() => void) | null,
        msgCreated: null as (() => void) | null,
        runStarted: null as (() => void) | null,
      };
      const releaseGate = (key: keyof typeof gates) => {
        const fn = gates[key];
        gates[key] = null;
        fn?.();
      };
      let hookEntered = false;
      let holdTargetChannel = "";
      const disposeHook = kernel.engine.hooks.register(
        "message.beforeSend",
        "roadmap",
        async (payload) => {
          const p = payload as { conversationId: string };
          if (p.conversationId === holdTargetChannel) {
            hookEntered = true;
            await new Promise<void>((resolve) => {
              gates.beforeSend = resolve;
            });
          }
          return payload;
        },
        { priority: 100, timeoutMs: 5_000, onError: "fail_closed" },
      );

      let msgCreatedEntered = false;
      let holdMsgCreatedChannel = "";
      const disposeMsgCreated = kernel.engine.events.subscribe(
        "message.created",
        "roadmap",
        async (payload) => {
          const ev = payload as { conversationId: string };
          if (ev.conversationId === holdMsgCreatedChannel) {
            msgCreatedEntered = true;
            await new Promise<void>((resolve) => {
              gates.msgCreated = resolve;
            });
          }
        },
      );

      let runStartedEntered = false;
      const disposeRunStarted = kernel.engine.events.subscribe(
        "run.started",
        "roadmap",
        async (payload) => {
          const ev = payload as { conversationId: string };
          if (ev.conversationId === chC.id) {
            runStartedEntered = true;
            await new Promise<void>((resolve) => {
              gates.runStarted = resolve;
            });
          }
        },
      );

      try {
        // 4a. DELETE task while message.beforeSend hook is paused -> ZERO message created, seed-session untouched!
        kernel.chat.upsertAgentSession({
          agentId: alpha.id,
          conversationType: "channel",
          conversationId: chA.id,
          providerSessionId: "seed-session",
          status: "idle",
        });
        const tARes = await kernel.httpApp.request(
          `/api/plugins/scheduled-tasks/projects/${project.id}/tasks`,
          {
            method: "POST",
            headers,
            body: JSON.stringify({
              name: "Delete Mid Hook",
              kind: "agent_prompt",
              schedule: "@daily",
              conversationType: "channel",
              conversationId: chA.id,
              agentId: alpha.id,
              prompt: "should never be posted",
              freshContext: true,
            }),
          },
        );
        const taskA = ((await tARes.json()) as { task: ScheduledTask }).task;
        holdTargetChannel = chA.id;
        hookEntered = false;
        await kernel.httpApp.request(`/api/plugins/scheduled-tasks/tasks/${taskA.id}/run`, {
          method: "POST",
          headers,
        });
        await waitFor(
          () => hookEntered,
          (v) => v === true,
        );

        const delRes = await kernel.httpApp.request(
          `/api/plugins/scheduled-tasks/tasks/${taskA.id}`,
          { method: "DELETE", headers },
        );
        expect(delRes.status).toBe(200);
        releaseGate("beforeSend");
        await Bun.sleep(100);
        await kernel.orchestrator.waitForIdle(2_000);

        expect(kernel.chat.listMessages("channel", chA.id, 50).length).toBe(0);
        expect(kernel.chat.getAgentSession(alpha.id, "channel", chA.id)?.providerSessionId).toBe(
          "seed-session",
        );

        // 4b. reloadPlugin while message.beforeSend hook is paused -> release hook AFTER reload -> ZERO message created, seed-session untouched!
        kernel.chat.upsertAgentSession({
          agentId: alpha.id,
          conversationType: "channel",
          conversationId: chB.id,
          providerSessionId: "seed-session",
          status: "idle",
        });
        const tBRes = await kernel.httpApp.request(
          `/api/plugins/scheduled-tasks/projects/${project.id}/tasks`,
          {
            method: "POST",
            headers,
            body: JSON.stringify({
              name: "Reload Mid Hook",
              kind: "agent_prompt",
              schedule: "@daily",
              conversationType: "channel",
              conversationId: chB.id,
              agentId: alpha.id,
              prompt: "should never post after reload",
              freshContext: true,
            }),
          },
        );
        const taskB = ((await tBRes.json()) as { task: ScheduledTask }).task;
        holdTargetChannel = chB.id;
        hookEntered = false;
        await kernel.httpApp.request(`/api/plugins/scheduled-tasks/tasks/${taskB.id}/run`, {
          method: "POST",
          headers,
        });
        await waitFor(
          () => hookEntered,
          (v) => v === true,
        );

        // Wait for reloadPlugin to COMPLETE first, THEN release stale hook!
        await kernel.engine.reloadPlugin("scheduled-tasks");
        releaseGate("beforeSend");
        await Bun.sleep(100);
        await kernel.orchestrator.waitForIdle(2_000);

        expect(kernel.chat.listMessages("channel", chB.id, 50).length).toBe(0);
        expect(kernel.chat.getAgentSession(alpha.id, "channel", chB.id)?.providerSessionId).toBe(
          "seed-session",
        );

        // 4c. cancelRun during run.started listener -> freshContext MUST NOT overwrite seed-session!
        holdTargetChannel = "";
        kernel.chat.upsertAgentSession({
          agentId: alpha.id,
          conversationType: "channel",
          conversationId: chC.id,
          providerSessionId: "seed-session",
          status: "idle",
        });
        const tCRes = await kernel.httpApp.request(
          `/api/plugins/scheduled-tasks/projects/${project.id}/tasks`,
          {
            method: "POST",
            headers,
            body: JSON.stringify({
              name: "Cancel In RunStarted",
              kind: "agent_prompt",
              schedule: "@daily",
              conversationType: "channel",
              conversationId: chC.id,
              agentId: alpha.id,
              prompt: "cancel before fresh reset",
              freshContext: true,
            }),
          },
        );
        const taskC = ((await tCRes.json()) as { task: ScheduledTask }).task;
        runStartedEntered = false;
        const rCRes = await kernel.httpApp.request(
          `/api/plugins/scheduled-tasks/tasks/${taskC.id}/run`,
          { method: "POST", headers },
        );
        const rC = ((await rCRes.json()) as { run: ScheduledTaskRun }).run;
        await waitFor(
          () => runStartedEntered,
          (v) => v === true,
        );

        const canceledCount = await kernel.orchestrator.cancelRun("channel", chC.id, alpha.id);
        expect(canceledCount).toBe(1);
        releaseGate("runStarted");

        const settledC = await waitFor(
          async () => {
            const res = await kernel.httpApp.request(
              `/api/plugins/scheduled-tasks/tasks/${taskC.id}/runs`,
              { headers },
            );
            return ((await res.json()) as { runs: ScheduledTaskRun[] }).runs.find(
              (r) => r.id === rC.id,
            );
          },
          (r) => r?.status === "failed",
          3_000,
        );
        expect(settledC?.status).toBe("failed");
        expect(settledC?.messageId).toBeTruthy();
        const cReplies = kernel.chat
          .listMessages("channel", chC.id, 50)
          .filter((m) => m.senderType === "agent");
        expect(cReplies.length).toBe(0);
        expect(kernel.chat.getAgentSession(alpha.id, "channel", chC.id)?.providerSessionId).toBe(
          "seed-session",
        );

        // 4d. cancel/delete during message.created listener -> messageId preserved, ZERO runs started, seed-session untouched!
        const chD = kernel.chat.createChannel({
          orgId: setup.org.id,
          projectId: project.id,
          type: "text",
          name: "prep-d",
        });
        kernel.chat.setConversationMembers("channel", chD.id, [{ agentId: alpha.id }]);
        kernel.chat.upsertAgentSession({
          agentId: alpha.id,
          conversationType: "channel",
          conversationId: chD.id,
          providerSessionId: "seed-session",
          status: "idle",
        });
        const tDRes = await kernel.httpApp.request(
          `/api/plugins/scheduled-tasks/projects/${project.id}/tasks`,
          {
            method: "POST",
            headers,
            body: JSON.stringify({
              name: "Reload Mid MsgCreated",
              kind: "agent_prompt",
              schedule: "@daily",
              conversationType: "channel",
              conversationId: chD.id,
              agentId: alpha.id,
              prompt: "stop after message created",
              freshContext: true,
            }),
          },
        );
        const taskD = ((await tDRes.json()) as { task: ScheduledTask }).task;
        holdMsgCreatedChannel = chD.id;
        msgCreatedEntered = false;
        const rDRes = await kernel.httpApp.request(
          `/api/plugins/scheduled-tasks/tasks/${taskD.id}/run`,
          { method: "POST", headers },
        );
        const rD = ((await rDRes.json()) as { run: ScheduledTaskRun }).run;
        await waitFor(
          () => msgCreatedEntered,
          (v) => v === true,
        );
        const reloadDP = kernel.engine.reloadPlugin("scheduled-tasks");
        await Bun.sleep(40);
        releaseGate("msgCreated");
        await reloadDP;
        await kernel.orchestrator.waitForIdle(2_000);

        const dMsgs = kernel.chat.listMessages("channel", chD.id, 50);
        // Only the user message was created; ZERO agent replies!
        expect(dMsgs.length).toBe(1);
        expect(dMsgs[0]?.senderType).toBe("system");
        expect(kernel.chat.getAgentSession(alpha.id, "channel", chD.id)?.providerSessionId).toBe(
          "seed-session",
        );
        const dRunsRes = await kernel.httpApp.request(
          `/api/plugins/scheduled-tasks/tasks/${taskD.id}/runs`,
          { headers },
        );
        const dRun = ((await dRunsRes.json()) as { runs: ScheduledTaskRun[] }).runs.find(
          (r) => r.id === rD.id,
        );
        expect(dRun?.status).toBe("failed");
        expect(dRun?.messageId).toBe(dMsgs[0]?.id ?? "");
      } finally {
        releaseGate("beforeSend");
        releaseGate("msgCreated");
        releaseGate("runStarted");
        disposeHook();
        disposeMsgCreated();
        disposeRunStarted();
      }
    } finally {
      await kernel.shutdown();
      rmSync(base, { recursive: true, force: true });
    }
  });

  test("R3 P1 #1 & #2: canceling during Runtime startSession preserves queued ordinary messages and existing session IDs", async () => {
    const base = mkdtempSync(join(tmpdir(), "agentx-sched-r3-init-"));
    const dbPath = join(base, "agentx.db");
    const wsDir = join(base, "ws");
    mkdirSync(wsDir, { recursive: true });
    const initDelayMarkerFile = join(base, "delay-init");
    const initStartedFile = join(base, "init-started");
    const mockCodex = writeStatefulMockCodexCli(base, {
      initDelayMarkerFile,
      initStartedFile,
    });

    const kernel = await assembleAgentX({ dbPath, setupToken: "r3-init" });
    await kernel.start();
    try {
      await kernel.engine.reloadPlugin(
        "@agentx/plugin-runtime-codex",
        createCodexRuntimePlugin({ command: mockCodex }),
      );

      const setup = await kernel.auth.setupAdmin({
        setupToken: "r3-init",
        username: "alice",
        displayName: "Alice",
        password: "password123",
        orgName: "Org R3",
      });
      const headers = {
        authorization: `Bearer ${setup.token}`,
        "content-type": "application/json",
      };
      const ws = kernel.chat.createWorkspace({
        orgId: setup.org.id,
        name: "WS",
        path: wsDir,
        createdBy: setup.user.id,
      });
      const project = kernel.chat.createProject({
        orgId: setup.org.id,
        name: "Proj R3",
        workspaceId: ws.id,
        createdBy: setup.user.id,
      });
      const chCodex = kernel.chat.createChannel({
        orgId: setup.org.id,
        projectId: project.id,
        type: "text",
        name: "r3-codex",
      });
      const codexAgent = kernel.chat.createAgent({
        orgId: setup.org.id,
        kind: "codex",
        name: "CodexR3",
        handle: "codexr3",
        configWorkspaceId: ws.id,
        defaultWorkspaceId: ws.id,
      });
      kernel.chat.setConversationMembers("channel", chCodex.id, [{ agentId: codexAgent.id }]);

      // 1. Ordinary warmup establishes real thread-1 persisted in SQLite
      await kernel.orchestrator.sendMessage({
        orgId: setup.org.id,
        conversationType: "channel",
        conversationId: chCodex.id,
        senderId: setup.user.id,
        body: "warmup",
      });
      await kernel.orchestrator.waitForIdle(4_000);
      expect(
        kernel.chat.getAgentSession(codexAgent.id, "channel", chCodex.id)?.providerSessionId,
      ).toBe("thread-1");

      // 2. Reload Codex runtime with 700ms init delay while keeping thread-1 in SQLite
      writeFileSync(initDelayMarkerFile, "1", "utf8");
      await kernel.engine.reloadPlugin(
        "@agentx/plugin-runtime-codex",
        createCodexRuntimePlugin({ command: mockCodex }),
      );
      rmSync(initStartedFile, { force: true });

      const freshTaskRes = await kernel.httpApp.request(
        `/api/plugins/scheduled-tasks/projects/${project.id}/tasks`,
        {
          method: "POST",
          headers,
          body: JSON.stringify({
            name: "Fresh Init Cancel",
            kind: "agent_prompt",
            schedule: "@daily",
            conversationType: "channel",
            conversationId: chCodex.id,
            agentId: codexAgent.id,
            prompt: "fresh interrupted during init",
            freshContext: true,
          }),
        },
      );
      const freshTask = ((await freshTaskRes.json()) as { task: ScheduledTask }).task;

      const events: string[] = [];
      const unsub1 = kernel.engine.events.subscribe("run.canceled", "roadmap", () => {
        events.push("run.canceled");
      });
      const unsub2 = kernel.engine.events.subscribe("run.failed", "roadmap", () => {
        events.push("run.failed");
      });

      try {
        await kernel.httpApp.request(`/api/plugins/scheduled-tasks/tasks/${freshTask.id}/run`, {
          method: "POST",
          headers,
        });
        await waitFor(
          () => existsSync(initStartedFile),
          (v) => v === true,
          3_000,
        );

        // Enqueue an ordinary user message behind the initializing Fresh scheduled task
        const ordMsg = await kernel.orchestrator.sendMessage({
          orgId: setup.org.id,
          conversationType: "channel",
          conversationId: chCodex.id,
          senderId: setup.user.id,
          body: "ordinary after init cancel",
        });
        await waitFor(
          () => kernel.orchestrator.listQueuedPrompts("channel", chCodex.id),
          (q) => q.length === 1,
        );

        // Remove init delay for subsequent ordinary turn, then reload scheduled-tasks to cancel Fresh mid-init!
        rmSync(initDelayMarkerFile, { force: true });
        await kernel.engine.reloadPlugin("scheduled-tasks");
        await kernel.orchestrator.waitForIdle(4_000);

        // Fresh cancellation MUST emit run.canceled (NOT run.failed), preserve ordinary message, AND resume thread-1!
        expect(events).toContain("run.canceled");
        expect(events).not.toContain("run.failed");

        const replies = kernel.chat
          .listMessages("channel", chCodex.id, 50)
          .filter((m) => m.senderType === "agent");
        const ordReply = replies.find((m) => m.replyToId === ordMsg.id);
        expect(ordReply).toBeDefined();
        expect(ordReply?.body).toContain("thread-1");
        expect(ordReply?.body).toContain("ordinary after init cancel");
        expect(
          kernel.chat.getAgentSession(codexAgent.id, "channel", chCodex.id)?.providerSessionId,
        ).toBe("thread-1");
      } finally {
        unsub1();
        unsub2();
      }

      // 3. Direct controlled runtime proof: startSession returning a session AFTER abort MUST keep seed-session intact & never call send()
      let sendCalls = 0;
      let startedInit = false;
      kernel.runtimes.register({
        kind: "abort-return-rt",
        displayName: "Abort Return RT",
        async startSession(
          _req: StartSessionRequest,
          signal?: AbortSignal,
        ): Promise<AgentSessionHandle> {
          startedInit = true;
          await new Promise<void>((resolve) => {
            if (signal?.aborted) {
              resolve();
              return;
            }
            signal?.addEventListener("abort", () => resolve(), { once: true });
          });
          return {
            async send() {
              sendCalls += 1;
            },
            async *events(): AsyncIterable<RuntimeEvent> {},
            currentSessionId: () => "brand-new-unused",
            isAlive: () => true,
            async close() {},
            async respondToInputRequest() {},
          };
        },
      });
      const chReturn = kernel.chat.createChannel({
        orgId: setup.org.id,
        projectId: project.id,
        type: "text",
        name: "r3-return",
      });
      const retAgent = kernel.chat.createAgent({
        orgId: setup.org.id,
        kind: "abort-return-rt",
        name: "RetBot",
        handle: "retbot",
        configWorkspaceId: ws.id,
        defaultWorkspaceId: ws.id,
      });
      kernel.chat.setConversationMembers("channel", chReturn.id, [{ agentId: retAgent.id }]);
      kernel.chat.upsertAgentSession({
        agentId: retAgent.id,
        conversationType: "channel",
        conversationId: chReturn.id,
        providerSessionId: "seed-session",
        status: "idle",
      });
      const retTaskRes = await kernel.httpApp.request(
        `/api/plugins/scheduled-tasks/projects/${project.id}/tasks`,
        {
          method: "POST",
          headers,
          body: JSON.stringify({
            name: "Abort Return Fresh",
            kind: "agent_prompt",
            schedule: "@daily",
            conversationType: "channel",
            conversationId: chReturn.id,
            agentId: retAgent.id,
            prompt: "never sent",
            freshContext: true,
          }),
        },
      );
      const retTask = ((await retTaskRes.json()) as { task: ScheduledTask }).task;
      await kernel.httpApp.request(`/api/plugins/scheduled-tasks/tasks/${retTask.id}/run`, {
        method: "POST",
        headers,
      });
      await waitFor(
        () => startedInit,
        (v) => v === true,
      );
      await kernel.orchestrator.cancelRun("channel", chReturn.id, retAgent.id);
      await kernel.orchestrator.waitForIdle(2_000);
      expect(sendCalls).toBe(0);
      expect(
        kernel.chat.getAgentSession(retAgent.id, "channel", chReturn.id)?.providerSessionId,
      ).toBe("seed-session");
    } finally {
      await kernel.shutdown();
      rmSync(base, { recursive: true, force: true });
    }
  });

  test("R3 P2: preserves forum threadId and messageId on run history even when message.created listener exceeds plugin drain timeout", async () => {
    const base = mkdtempSync(join(tmpdir(), "agentx-sched-r3-drain-"));
    const dbPath = join(base, "agentx.db");
    const wsDir = join(base, "ws");
    mkdirSync(wsDir, { recursive: true });

    const kernel = await assembleAgentX({ dbPath, setupToken: "r3-drain" });
    await kernel.start();
    try {
      const setup = await kernel.auth.setupAdmin({
        setupToken: "r3-drain",
        username: "alice",
        displayName: "Alice",
        password: "password123",
        orgName: "Org Drain",
      });
      const headers = {
        authorization: `Bearer ${setup.token}`,
        "content-type": "application/json",
      };
      const ws = kernel.chat.createWorkspace({
        orgId: setup.org.id,
        name: "WS",
        path: wsDir,
        createdBy: setup.user.id,
      });
      const project = kernel.chat.createProject({
        orgId: setup.org.id,
        name: "Proj Drain",
        workspaceId: ws.id,
        createdBy: setup.user.id,
      });
      const chForum = kernel.chat.createChannel({
        orgId: setup.org.id,
        projectId: project.id,
        type: "forum",
        name: "forum-slow-listener",
      });
      const alpha = kernel.chat.createAgent({
        orgId: setup.org.id,
        kind: "fake",
        name: "Alpha",
        handle: "alpha",
        configWorkspaceId: ws.id,
        defaultWorkspaceId: ws.id,
      });
      kernel.chat.setConversationMembers("channel", chForum.id, [{ agentId: alpha.id }]);

      let releaseListener: (() => void) | null = null;
      let listenerEntered = false;
      const unsub = kernel.engine.events.subscribe(
        "message.created",
        "roadmap",
        async (payload) => {
          const ev = payload as { conversationType: string };
          if (ev.conversationType === "thread") {
            listenerEntered = true;
            await new Promise<void>((resolve) => {
              releaseListener = resolve;
            });
          }
        },
      );

      try {
        const taskRes = await kernel.httpApp.request(
          `/api/plugins/scheduled-tasks/projects/${project.id}/tasks`,
          {
            method: "POST",
            headers,
            body: JSON.stringify({
              name: "Forum Exceed Drain",
              kind: "forum_post",
              schedule: "@daily",
              conversationId: chForum.id,
              agentId: alpha.id,
              prompt: "digest during slow listener",
              // biome-ignore lint/suspicious/noTemplateCurlyInString: literal template under test
              postTitle: "${task}",
            }),
          },
        );
        const task = ((await taskRes.json()) as { task: ScheduledTask }).task;
        const runRes = await kernel.httpApp.request(
          `/api/plugins/scheduled-tasks/tasks/${task.id}/run`,
          { method: "POST", headers },
        );
        const run = ((await runRes.json()) as { run: ScheduledTaskRun }).run;

        await waitFor(
          () => listenerEntered,
          (v) => v === true,
        );

        // Reload scheduled-tasks to completion (>2000ms drain timeout) BEFORE releasing the slow listener!
        await kernel.engine.reloadPlugin("scheduled-tasks");
        const rel = releaseListener;
        releaseListener = null;
        if (rel) (rel as () => void)();
        await Bun.sleep(60);
        await kernel.orchestrator.waitForIdle(2_000);

        const threads = kernel.chat.listThreads(chForum.id);
        expect(threads.length).toBe(1);
        const thread = threads[0];
        const msgs = kernel.chat.listMessages("thread", thread?.id ?? "", 50);
        expect(msgs.length).toBe(1);
        expect(msgs[0]?.senderType).toBe("system");
        expect(msgs[0]?.metadata.scheduledRunId).toBe(run.id);

        const runsRes = await kernel.httpApp.request(
          `/api/plugins/scheduled-tasks/tasks/${task.id}/runs`,
          { headers },
        );
        const recorded = ((await runsRes.json()) as { runs: ScheduledTaskRun[] }).runs.find(
          (r) => r.id === run.id,
        );
        expect(recorded?.status).toBe("failed");
        expect(recorded?.threadId).toBe(thread?.id ?? "");
        expect(recorded?.messageId).toBe(msgs[0]?.id ?? "");
      } finally {
        const rel = releaseListener;
        releaseListener = null;
        if (rel) (rel as () => void)();
        unsub();
      }
    } finally {
      await kernel.shutdown();
      rmSync(base, { recursive: true, force: true });
    }
  });
});
