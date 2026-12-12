import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createKernel } from "@agentx/kernel";
import { createCodexRuntimePlugin } from "@agentx/plugin-runtime-codex";
import { createPiRuntimePlugin } from "@agentx/plugin-runtime-pi";

describe("M2 Batch 3a: Kernel + Codex/Pi live Steer integration (TDD)", () => {
  test("HTTP POST /queue/:queueId/steer delivers real turn/steer to Codex and steer RPC to Pi without spawning duplicate turns", async () => {
    const codexMock = join(tmpdir(), `mock-codex-steer-${Date.now()}.ts`);
    const piMock = join(tmpdir(), `mock-pi-steer-${Date.now()}.ts`);
    const wsDir = mkdtempSync(join(tmpdir(), "agentx-steer-rt-ws-"));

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
      send({ jsonrpc: "2.0", id: msg.id, result: { userAgent: "codex-mock" } });
    } else if (method === "thread/start") {
      send({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: "thr-steer" }, model: "gpt-5.4" } });
    } else if (method === "turn/start") {
      turnCount += 1;
      const tid = "turn-" + turnCount;
      activeTurn = { id: tid, base: msg.params?.input?.[0]?.text ?? "" };
      send({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: tid } } });
      send({ jsonrpc: "2.0", method: "item/agentMessage/delta", params: { threadId: "thr-steer", turnId: tid, itemId: "m1", delta: "CODEX_WORKING" } });
    } else if (method === "turn/steer") {
      const steerText = msg.params?.input?.[0]?.text ?? "";
      send({ jsonrpc: "2.0", id: msg.id, result: { ok: true } });
      if (activeTurn) {
        const finalText = "CODEX_STEERED:" + activeTurn.base + "+" + steerText + ":TURNS=" + turnCount;
        send({ jsonrpc: "2.0", method: "item/completed", params: { threadId: "thr-steer", turnId: activeTurn.id, item: { id: "m2", type: "agentMessage", text: finalText } } });
        send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: "thr-steer", turn: { id: activeTurn.id, status: "completed" } } });
        activeTurn = null;
      }
    } else if (method === "turn/interrupt") {
      send({ jsonrpc: "2.0", id: msg.id, result: {} });
      if (activeTurn) {
        send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: "thr-steer", turn: { id: activeTurn.id, status: "interrupted" } } });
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
let turnCount = 0;
let basePrompt = "";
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
      send({ type: "response", id: cmd.id, command: "get_state", success: true, data: { sessionId: "pi-steer-sid", model: { provider: "openai", id: "gpt-5" }, thinkingLevel: "medium" } });
    } else if (cmd.type === "prompt") {
      if ((cmd.message ?? "").startsWith("/agentx-mode")) {
        send({ type: "response", id: cmd.id, command: "prompt", success: true, data: { disposition: "extension_command" } });
        continue;
      }
      turnCount += 1;
      basePrompt = cmd.message ?? "";
      send({ type: "response", id: cmd.id, command: "prompt", success: true, data: { disposition: "started" } });
      send({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "PI_WORKING" } });
    } else if (cmd.type === "steer") {
      const steerText = cmd.message ?? "";
      send({ type: "response", id: cmd.id, command: "steer", success: true, data: {} });
      send({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "|PI_STEERED:" + basePrompt + "+" + steerText + ":TURNS=" + turnCount } });
      send({ type: "agent_settled", aborted: false });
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

    const kernel = createKernel({ dbPath: ":memory:", setupToken: "tok-steer-rt" });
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
        setupToken: "tok-steer-rt",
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

      const runLiveSteer = async (
        kind: "codex" | "pi",
        expectedDelta: string,
        expectedFinal: string,
      ) => {
        const ch = kernel.chat.createChannel({
          orgId: org.id,
          projectId: prj.id,
          type: "text",
          name: `ch-${kind}`,
        });
        const agent = kernel.chat.createAgent({
          orgId: org.id,
          kind,
          name: `Agent-${kind}`,
          handle: `agt_${kind}`,
          configWorkspaceId: ws.id,
        });
        kernel.chat.setConversationMembers("channel", ch.id, [{ agentId: agent.id }]);

        let onDelta!: () => void;
        const deltaReady = new Promise<void>((r) => {
          onDelta = r;
        });
        const unsub = kernel.engine.events.subscribe("run.delta", `steer-${kind}`, (raw) => {
          const p = raw as { conversationId?: string; text?: string };
          if (p.conversationId === ch.id && p.text?.includes(expectedDelta)) onDelta();
        });

        await kernel.orchestrator.sendMessage({
          orgId: org.id,
          conversationType: "channel",
          conversationId: ch.id,
          senderId: user.id,
          body: "initial-task",
        });
        await deltaReady;
        unsub();

        await kernel.orchestrator.sendMessage({
          orgId: org.id,
          conversationType: "channel",
          conversationId: ch.id,
          senderId: user.id,
          body: "pivot-now",
        });

        const queued = kernel.orchestrator.listQueuedPrompts("channel", ch.id);
        expect(queued).toHaveLength(1);
        expect(queued[0]?.canSteer).toBe(true);

        const res = await kernel.httpApp.request(
          `/api/core/conversations/channel/${ch.id}/queue/${queued[0]?.queueId}/steer`,
          { method: "POST", headers: { authorization: `Bearer ${token}` } },
        );
        expect(res.status).toBe(200);
        expect(await kernel.orchestrator.waitForIdle(5_000)).toBe(true);

        const replies = kernel.chat
          .listMessages("channel", ch.id)
          .filter((m) => m.senderType === "agent");
        expect(replies).toHaveLength(1);
        expect(replies[0]?.body).toContain(expectedFinal);
      };

      await runLiveSteer("codex", "CODEX_WORKING", "CODEX_STEERED:initial-task+pivot-now:TURNS=1");
      await runLiveSteer("pi", "PI_WORKING", "PI_STEERED:initial-task+pivot-now:TURNS=1");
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
