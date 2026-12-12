import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createKernel } from "@agentx/kernel";
import { createCodexRuntimePlugin } from "@agentx/plugin-runtime-codex";
import { createPiRuntimePlugin } from "@agentx/plugin-runtime-pi";

describe("M2 Batch 3b: Kernel + Codex/Pi live Team collaboration integration (TDD)", () => {
  test("Codex leader + Pi worker complete multi-agent /discuss with real protocol context, and conversation cancel aborts remaining steps", async () => {
    const codexMock = join(tmpdir(), `mock-codex-team-${Date.now()}.ts`);
    const piMock = join(tmpdir(), `mock-pi-team-${Date.now()}.ts`);
    const wsDir = mkdtempSync(join(tmpdir(), "agentx-team-rt-ws-"));

    await Bun.write(
      codexMock,
      `
const decoder = new TextDecoder();
let buf = "";
let turnCount = 0;
let activeTurn = null;
function send(o) { process.stdout.write(JSON.stringify(o) + "\\n"); }

for await (const chunk of Bun.stdin.stream()) {
  buf += decoder.decode(chunk);
  let i;
  while ((i = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    const method = msg.method ?? "";
    if (method === "initialize") {
      send({ jsonrpc: "2.0", id: msg.id, result: { userAgent: "codex-team-mock" } });
    } else if (method === "thread/start" || method === "thread/resume") {
      send({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: "thr-team" }, model: "gpt-5.4" } });
    } else if (method === "turn/start") {
      turnCount += 1;
      const tid = "turn-" + turnCount;
      const text = msg.params?.input?.[0]?.text ?? "";
      activeTurn = { id: tid };
      send({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: tid } } });

      let reply = "UNEXPECTED";
      if (text.includes("Review the team discussion so far")) {
        reply = "FINAL_SUMMARY: saw protocol=" + text.includes("AgentX team collaboration protocol") + " & worker=" + text.includes("PI_WORKER_RESULT");
      } else if (text.includes("CANCEL_TEAM_FLOW")) {
        reply = "@pi_dev WAIT_FOR_CANCEL";
      } else if (text.includes("AgentX team collaboration protocol")) {
        reply = "@pi_dev Please analyze architecture";
      }
      send({ jsonrpc: "2.0", method: "item/completed", params: { threadId: "thr-team", turnId: tid, item: { id: "m-" + turnCount, type: "agentMessage", text: reply } } });
      send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: "thr-team", turn: { id: tid, status: "completed" } } });
      activeTurn = null;
    } else if (method === "turn/interrupt") {
      send({ jsonrpc: "2.0", id: msg.id, result: {} });
      if (activeTurn) {
        send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: "thr-team", turn: { id: activeTurn.id, status: "interrupted" } } });
        activeTurn = null;
      }
    }
  }
}
`,
    );

    await Bun.write(
      piMock,
      `
const decoder = new TextDecoder();
let buf = "";
function send(o) { process.stdout.write(JSON.stringify(o) + "\\n"); }

for await (const chunk of Bun.stdin.stream()) {
  buf += decoder.decode(chunk);
  let i;
  while ((i = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (!line) continue;
    const cmd = JSON.parse(line);
    if (cmd.type === "get_state") {
      send({ type: "response", id: cmd.id, command: "get_state", success: true, data: { sessionId: "pi-team-sid", model: { provider: "openai", id: "gpt-5" }, thinkingLevel: "medium" } });
    } else if (cmd.type === "prompt") {
      if ((cmd.message ?? "").startsWith("/agentx-mode")) {
        send({ type: "response", id: cmd.id, command: "prompt", success: true, data: { disposition: "extension_command" } });
        continue;
      }
      const msg = cmd.message ?? "";
      send({ type: "response", id: cmd.id, command: "prompt", success: true, data: { disposition: "started" } });
      if (msg.includes("WAIT_FOR_CANCEL")) {
        send({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "PI_WAITING_CANCEL" } });
      } else {
        const hasProtocol = msg.includes("AgentX team collaboration protocol");
        const hasTask = msg.includes("Please analyze architecture");
        send({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "PI_WORKER_RESULT:proto=" + hasProtocol + ":task=" + hasTask } });
        send({ type: "agent_settled", aborted: false });
      }
    } else if (cmd.type === "abort") {
      send({ type: "response", id: cmd.id, command: "abort", success: true, data: {} });
      send({ type: "agent_settled", aborted: true });
    } else {
      send({ type: "response", id: cmd.id, command: cmd.type, success: true, data: {} });
    }
  }
}
`,
    );

    const kernel = createKernel({ dbPath: ":memory:", setupToken: "tok-team-rt" });
    kernel.engine.register(
      createCodexRuntimePlugin({
        command: process.execPath,
        prefixArgs: ["run", codexMock],
        interruptTimeoutMs: 300,
      }),
    );
    kernel.engine.register(
      createPiRuntimePlugin({
        command: process.execPath,
        prefixArgs: ["run", piMock],
        interruptTimeoutMs: 300,
      }),
    );

    try {
      await kernel.start();
      const { user, org, token } = await kernel.auth.setupAdmin({
        setupToken: "tok-team-rt",
        username: "admin",
        displayName: "Admin",
        password: "password123",
      });
      const ws = kernel.chat.createWorkspace({
        orgId: org.id,
        name: "WS",
        path: wsDir,
        createdBy: user.id,
      });
      const prj = kernel.chat.createProject({
        orgId: org.id,
        name: "Prj",
        workspaceId: ws.id,
        createdBy: user.id,
      });
      const ch = kernel.chat.createChannel({
        orgId: org.id,
        projectId: prj.id,
        type: "text",
        name: "codex-pi-team",
      });
      const codexLead = kernel.chat.createAgent({
        orgId: org.id,
        kind: "codex",
        name: "CodexLead",
        handle: "codex_lead",
        description: "Team coordinator",
        configWorkspaceId: ws.id,
      });
      const piDev = kernel.chat.createAgent({
        orgId: org.id,
        kind: "pi",
        name: "PiDev",
        handle: "pi_dev",
        description: "Architecture specialist",
        configWorkspaceId: ws.id,
      });
      kernel.chat.setConversationMembers("channel", ch.id, [
        { agentId: codexLead.id },
        { agentId: piDev.id },
      ]);

      const authHdr = { authorization: `Bearer ${token}`, "content-type": "application/json" };

      // 1. Full Codex leader -> Pi worker -> Codex summary round-trip!
      const res = await kernel.httpApp.request(
        `/api/core/conversations/channel/${ch.id}/messages`,
        {
          method: "POST",
          headers: authHdr,
          body: JSON.stringify({ body: "/discuss @codex_lead @pi_dev Design v2 plugin hooks" }),
        },
      );
      expect(res.status).toBe(201);
      expect(await kernel.orchestrator.waitForIdle(5_000)).toBe(true);

      const agentMsgs = kernel.chat
        .listMessages("channel", ch.id)
        .filter((m) => m.senderType === "agent");
      expect(agentMsgs).toHaveLength(3);
      expect((agentMsgs[0]?.metadata?.team as { phase?: string } | undefined)?.phase).toBe(
        "leader",
      );
      expect(agentMsgs[1]?.body).toBe("PI_WORKER_RESULT:proto=true:task=true");
      expect((agentMsgs[1]?.metadata?.team as { phase?: string } | undefined)?.phase).toBe(
        "discussion",
      );
      expect(agentMsgs[2]?.body).toBe("FINAL_SUMMARY: saw protocol=true & worker=true");
      expect((agentMsgs[2]?.metadata?.team as { phase?: string } | undefined)?.phase).toBe(
        "summary",
      );

      // 2. Whole-conversation HTTP cancel while Pi worker is running MUST stop Team without Codex decision/summary!
      let onPiWaiting!: () => void;
      const piWaiting = new Promise<void>((r) => {
        onPiWaiting = r;
      });
      const unsub = kernel.engine.events.subscribe("run.delta", "team-rt-cancel", (raw) => {
        const p = raw as { conversationId?: string; text?: string };
        if (p.conversationId === ch.id && p.text?.includes("PI_WAITING_CANCEL")) {
          onPiWaiting();
        }
      });

      const cancelFlowRes = await kernel.httpApp.request(
        `/api/core/conversations/channel/${ch.id}/messages`,
        {
          method: "POST",
          headers: authHdr,
          body: JSON.stringify({ body: "/discuss @codex_lead @pi_dev CANCEL_TEAM_FLOW" }),
        },
      );
      expect(cancelFlowRes.status).toBe(201);
      await piWaiting;
      unsub();

      const cancelRes = await kernel.httpApp.request(
        `/api/core/conversations/channel/${ch.id}/cancel`,
        {
          method: "POST",
          headers: authHdr,
          body: JSON.stringify({}),
        },
      );
      expect(cancelRes.status).toBe(200);
      expect((await cancelRes.json()) as { canceled: number }).toEqual({ canceled: 1 });
      expect(await kernel.orchestrator.waitForIdle(5_000)).toBe(true);

      const agentMsgsAfterCancel = kernel.chat
        .listMessages("channel", ch.id)
        .filter((m) => m.senderType === "agent");
      // Only 1 new message (Leader Turn 1 "@pi_dev WAIT_FOR_CANCEL"); Pi was canceled & Codex decision/summary NEVER ran!
      expect(agentMsgsAfterCancel).toHaveLength(4);
    } finally {
      await kernel.shutdown();
      rmSync(wsDir, { recursive: true, force: true });
      for (const f of [codexMock, piMock]) {
        try {
          unlinkSync(f);
        } catch {
          // ignore
        }
      }
    }
  });
});
