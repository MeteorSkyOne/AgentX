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

  test("M2 Batch 3a R1 Codex/Pi hardening: single cancel with delayed turn/interrupt leaves queued turns intact, and unacked turn/steer recycles subprocess and dispatches next-item without duplicating NO_ACK", async () => {
    const codexMock = join(tmpdir(), `mock-codex-r1-${Date.now()}.ts`);
    const logFile = join(tmpdir(), `mock-codex-r1-log-${Date.now()}.jsonl`);
    const wsDir = mkdtempSync(join(tmpdir(), "agentx-steer-r1-rt-"));

    await Bun.write(
      codexMock,
      `
import { appendFileSync } from "node:fs";
const logPath = ${JSON.stringify(logFile)};
function log(o) { appendFileSync(logPath, JSON.stringify(o) + "\\n"); }
function send(o) { process.stdout.write(JSON.stringify(o) + "\\n"); }

const decoder = new TextDecoder();
let buf = "";
let turnCount = 0;
let activeTurn = null;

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
      send({ jsonrpc: "2.0", id: msg.id, result: { userAgent: "codex-r1-mock" } });
    } else if (method === "thread/start" || method === "thread/resume") {
      send({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: "thr-r1" }, model: "gpt-5.4" } });
    } else if (method === "turn/start") {
      turnCount += 1;
      const tid = "turn-" + process.pid + "-" + turnCount;
      const text = msg.params?.input?.[0]?.text ?? "";
      log({ kind: "turn_start", pid: process.pid, text });
      activeTurn = { id: tid, text };
      send({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: tid } } });
      if (text === "CANCEL_BASE" || text === "NO_ACK_BASE") {
        send({ jsonrpc: "2.0", method: "item/agentMessage/delta", params: { threadId: "thr-r1", turnId: tid, itemId: "m1", delta: "READY_" + text } });
      } else {
        send({ jsonrpc: "2.0", method: "item/completed", params: { threadId: "thr-r1", turnId: tid, item: { id: "m2", type: "agentMessage", text: "DONE:" + text + ":PID=" + process.pid } } });
        send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: "thr-r1", turn: { id: tid, status: "completed" } } });
        activeTurn = null;
      }
    } else if (method === "turn/interrupt") {
      log({ kind: "interrupt", pid: process.pid, turnId: msg.params?.turnId });
      // Emit turn/completed FIRST, then delay turn/interrupt RPC response by 150ms!
      if (activeTurn) {
        send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: "thr-r1", turn: { id: activeTurn.id, status: "interrupted" } } });
        activeTurn = null;
      }
      setTimeout(() => {
        send({ jsonrpc: "2.0", id: msg.id, result: {} });
      }, 150);
    } else if (method === "turn/steer") {
      const text = msg.params?.input?.[0]?.text ?? "";
      log({ kind: "steer", pid: process.pid, text });
      // Complete the active turn WITHOUT ever replying to the turn/steer RPC!
      if (activeTurn) {
        send({ jsonrpc: "2.0", method: "item/completed", params: { threadId: "thr-r1", turnId: activeTurn.id, item: { id: "m3", type: "agentMessage", text: "BASE_ENDED_NO_ACK" } } });
        send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: "thr-r1", turn: { id: activeTurn.id, status: "completed" } } });
        activeTurn = null;
      }
    }
  }
}
`,
    );

    const kernel = createKernel({
      dbPath: ":memory:",
      setupToken: "tok-codex-r1",
      steerTimeoutMs: 400,
      steerGraceAfterRunEndMs: 120,
    });
    kernel.engine.register(
      createCodexRuntimePlugin({
        command: process.execPath,
        prefixArgs: ["run", codexMock],
        interruptTimeoutMs: 400,
        steerTimeoutMs: 400,
      }),
    );

    try {
      await kernel.start();
      const { user, org, token } = await kernel.auth.setupAdmin({
        setupToken: "tok-codex-r1",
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
      const agent = kernel.chat.createAgent({
        orgId: org.id,
        kind: "codex",
        name: "CodexR1",
        handle: "codexr1",
        configWorkspaceId: ws.id,
      });

      const waitDelta = (chId: string, needle: string) =>
        new Promise<void>((resolve) => {
          const unsub = kernel.engine.events.subscribe("run.delta", `w-${needle}`, (raw) => {
            const p = raw as { conversationId?: string; text?: string };
            if (p.conversationId === chId && p.text?.includes(needle)) {
              unsub();
              resolve();
            }
          });
        });

      // 1. P1 #2: Delayed turn/interrupt (150ms) with 2 queued turns -> single cancel returns canceled=1, second & third complete!
      const chCancel = kernel.chat.createChannel({
        orgId: org.id,
        projectId: prj.id,
        type: "text",
        name: "codex-cancel",
      });
      kernel.chat.setConversationMembers("channel", chCancel.id, [{ agentId: agent.id }]);

      const readyCancel = waitDelta(chCancel.id, "READY_CANCEL_BASE");
      await kernel.orchestrator.sendMessage({
        orgId: org.id,
        conversationType: "channel",
        conversationId: chCancel.id,
        senderId: user.id,
        body: "CANCEL_BASE",
      });
      await readyCancel;
      await kernel.orchestrator.sendMessage({
        orgId: org.id,
        conversationType: "channel",
        conversationId: chCancel.id,
        senderId: user.id,
        body: "SECOND_OK",
      });
      await kernel.orchestrator.sendMessage({
        orgId: org.id,
        conversationType: "channel",
        conversationId: chCancel.id,
        senderId: user.id,
        body: "THIRD_OK",
      });

      const cRes = await kernel.httpApp.request(
        `/api/core/conversations/channel/${chCancel.id}/cancel`,
        {
          method: "POST",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: JSON.stringify({}),
        },
      );
      expect(cRes.status).toBe(200);
      expect((await cRes.json()) as { canceled: number }).toEqual({ canceled: 1 });
      expect(await kernel.orchestrator.waitForIdle(5_000)).toBe(true);

      const cancelReplies = kernel.chat
        .listMessages("channel", chCancel.id)
        .filter((m) => m.senderType === "agent")
        .map((m) => m.body);
      expect(cancelReplies.some((b) => b.includes("DONE:SECOND_OK"))).toBe(true);
      expect(cancelReplies.some((b) => b.includes("DONE:THIRD_OK"))).toBe(true);

      // 2. P1 #4: Unacked turn/steer -> aborts after grace, recycles Codex subprocess, NEVER re-sends NO_ACK, dispatches NEXT_OK!
      const chNoAck = kernel.chat.createChannel({
        orgId: org.id,
        projectId: prj.id,
        type: "text",
        name: "codex-no-ack",
      });
      kernel.chat.setConversationMembers("channel", chNoAck.id, [{ agentId: agent.id }]);

      const readyNoAck = waitDelta(chNoAck.id, "READY_NO_ACK_BASE");
      await kernel.orchestrator.sendMessage({
        orgId: org.id,
        conversationType: "channel",
        conversationId: chNoAck.id,
        senderId: user.id,
        body: "NO_ACK_BASE",
      });
      await readyNoAck;
      await kernel.orchestrator.sendMessage({
        orgId: org.id,
        conversationType: "channel",
        conversationId: chNoAck.id,
        senderId: user.id,
        body: "NO_ACK_PROMPT",
      });
      await kernel.orchestrator.sendMessage({
        orgId: org.id,
        conversationType: "channel",
        conversationId: chNoAck.id,
        senderId: user.id,
        body: "NEXT_AFTER_NO_ACK",
      });

      const noAckQ = kernel.orchestrator.listQueuedPrompts("channel", chNoAck.id);
      expect(noAckQ).toHaveLength(2);
      const steerRes = await kernel.httpApp.request(
        `/api/core/conversations/channel/${chNoAck.id}/queue/${noAckQ[0]?.queueId}/steer`,
        { method: "POST", headers: { authorization: `Bearer ${token}` } },
      );
      expect(steerRes.status).toBe(504);
      expect(await kernel.orchestrator.waitForIdle(5_000)).toBe(true);

      const noAckReplies = kernel.chat
        .listMessages("channel", chNoAck.id)
        .filter((m) => m.senderType === "agent")
        .map((m) => m.body);
      expect(noAckReplies.some((b) => b.includes("DONE:NEXT_AFTER_NO_ACK"))).toBe(true);

      const logs = (await Bun.file(logFile).text())
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as { kind: string; pid: number; text?: string });
      // NO_ACK_PROMPT must NEVER be re-dispatched as turn/start!
      expect(logs.some((l) => l.kind === "turn_start" && l.text === "NO_ACK_PROMPT")).toBe(false);
      // Subprocess was recycled before NEXT_AFTER_NO_ACK ran!
      const basePid = logs.find((l) => l.kind === "turn_start" && l.text === "NO_ACK_BASE")?.pid;
      const nextPid = logs.find(
        (l) => l.kind === "turn_start" && l.text === "NEXT_AFTER_NO_ACK",
      )?.pid;
      expect(basePid).toBeTruthy();
      expect(nextPid).toBeTruthy();
      expect(nextPid).not.toBe(basePid);

      // 3. P1 #4 (Pi parity) + P2 (canSteer live flip): Pi unacked steer recycles subprocess & never duplicates NO_ACK
      const piMock = join(tmpdir(), `mock-pi-r1-${Date.now()}.ts`);
      const piLogFile = join(tmpdir(), `mock-pi-r1-log-${Date.now()}.jsonl`);
      try {
        await Bun.write(
          piMock,
          `
import { appendFileSync } from "node:fs";
const logPath = ${JSON.stringify(piLogFile)};
function log(o) { appendFileSync(logPath, JSON.stringify(o) + "\\n"); }
function send(o) { process.stdout.write(JSON.stringify(o) + "\\n"); }
const decoder = new TextDecoder();
let buf = "";
for await (const chunk of Bun.stdin.stream()) {
  buf += decoder.decode(chunk);
  let i;
  while ((i = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (!line) continue;
    const cmd = JSON.parse(line);
    if (cmd.type === "get_state") {
      send({ type: "response", id: cmd.id, command: "get_state", success: true, data: { sessionId: "pi-r1-sid", model: { provider: "openai", id: "gpt-5" }, thinkingLevel: "medium" } });
    } else if (cmd.type === "prompt") {
      if ((cmd.message ?? "").startsWith("/agentx-mode")) {
        send({ type: "response", id: cmd.id, command: "prompt", success: true, data: { disposition: "extension_command" } });
        continue;
      }
      const msg = cmd.message ?? "";
      log({ kind: "prompt", pid: process.pid, text: msg });
      if (msg === "PI_NO_ACK_BASE") {
        // Delay prompt ack briefly so a queued item arrives while canSteer === false, then flips to true!
        setTimeout(() => {
          send({ type: "response", id: cmd.id, command: "prompt", success: true, data: { disposition: "started" } });
          send({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "PI_READY_NO_ACK" } });
        }, 60);
      } else {
        send({ type: "response", id: cmd.id, command: "prompt", success: true, data: { disposition: "started" } });
        send({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "PI_DONE:" + msg } });
        send({ type: "agent_settled", aborted: false });
      }
    } else if (cmd.type === "steer") {
      log({ kind: "steer", pid: process.pid, text: cmd.message ?? "" });
      // Never send response for steer; settle the turn after 30ms so Orchestrator grace timer aborts steer.
      setTimeout(() => {
        send({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "|PI_ENDED_NO_ACK" } });
        send({ type: "agent_settled", aborted: false });
      }, 30);
    } else {
      send({ type: "response", id: cmd.id, command: cmd.type, success: true, data: {} });
    }
  }
}
`,
        );

        const piKernel = createKernel({
          dbPath: ":memory:",
          setupToken: "tok-pi-r1",
          steerTimeoutMs: 400,
          steerGraceAfterRunEndMs: 80,
        });
        piKernel.engine.register(
          createPiRuntimePlugin({
            command: process.execPath,
            prefixArgs: ["run", piMock],
            interruptTimeoutMs: 300,
            steerTimeoutMs: 400,
          }),
        );
        try {
          await piKernel.start();
          const {
            user: pUser,
            org: pOrg,
            token: pToken,
          } = await piKernel.auth.setupAdmin({
            setupToken: "tok-pi-r1",
            username: "admin",
            displayName: "Admin",
            password: "password123",
          });
          const pWs = piKernel.chat.createWorkspace({
            orgId: pOrg.id,
            name: "WS",
            path: wsDir,
            createdBy: pUser.id,
          });
          const pPrj = piKernel.chat.createProject({
            orgId: pOrg.id,
            name: "Prj",
            workspaceId: pWs.id,
            createdBy: pUser.id,
          });
          const pCh = piKernel.chat.createChannel({
            orgId: pOrg.id,
            projectId: pPrj.id,
            type: "text",
            name: "pi-no-ack",
          });
          const pAgent = piKernel.chat.createAgent({
            orgId: pOrg.id,
            kind: "pi",
            name: "PiR1",
            handle: "pi_r1",
            configWorkspaceId: pWs.id,
          });
          piKernel.chat.setConversationMembers("channel", pCh.id, [{ agentId: pAgent.id }]);

          const addedEvents: Array<{ queueId?: string; body?: string; canSteer?: boolean }> = [];
          const unsubAdded = piKernel.engine.events.subscribe(
            "queue.added",
            "pi-r1-added",
            (raw) => {
              addedEvents.push(raw as { queueId?: string; body?: string; canSteer?: boolean });
            },
          );

          let onPiReady!: () => void;
          const piReady = new Promise<void>((r) => {
            onPiReady = r;
          });
          const unsubPiDelta = piKernel.engine.events.subscribe(
            "run.delta",
            "pi-r1-delta",
            (raw) => {
              const p = raw as { conversationId?: string; text?: string };
              if (p.conversationId === pCh.id && p.text?.includes("PI_READY_NO_ACK")) onPiReady();
            },
          );

          await piKernel.orchestrator.sendMessage({
            orgId: pOrg.id,
            conversationType: "channel",
            conversationId: pCh.id,
            senderId: pUser.id,
            body: "PI_NO_ACK_BASE",
          });
          // Queue immediately while Pi prompt RPC hasn't finished yet (canSteer === false).
          await piKernel.orchestrator.sendMessage({
            orgId: pOrg.id,
            conversationType: "channel",
            conversationId: pCh.id,
            senderId: pUser.id,
            body: "PI_NO_ACK_STEER",
          });
          await piKernel.orchestrator.sendMessage({
            orgId: pOrg.id,
            conversationType: "channel",
            conversationId: pCh.id,
            senderId: pUser.id,
            body: "PI_NEXT_OK",
          });

          await piReady;
          unsubPiDelta();
          unsubAdded();

          // P2 verified against real Pi runtime: canSteer transitioned false -> true via queue.added!
          const piSteerEvents = addedEvents.filter((e) => e.body === "PI_NO_ACK_STEER");
          expect(piSteerEvents[0]?.canSteer).toBe(false);
          expect(piSteerEvents.some((e) => e.canSteer === true)).toBe(true);

          const piQ = piKernel.orchestrator.listQueuedPrompts("channel", pCh.id);
          expect(piQ).toHaveLength(2);
          expect(piQ[0]?.canSteer).toBe(true);

          const piSteerRes = await piKernel.httpApp.request(
            `/api/core/conversations/channel/${pCh.id}/queue/${piQ[0]?.queueId}/steer`,
            { method: "POST", headers: { authorization: `Bearer ${pToken}` } },
          );
          expect(piSteerRes.status).toBe(504);
          expect(await piKernel.orchestrator.waitForIdle(5_000)).toBe(true);

          const piReplies = piKernel.chat
            .listMessages("channel", pCh.id)
            .filter((m) => m.senderType === "agent")
            .map((m) => m.body);
          expect(piReplies.some((b) => b.includes("PI_DONE:PI_NEXT_OK"))).toBe(true);

          const piLogs = (await Bun.file(piLogFile).text())
            .trim()
            .split("\n")
            .map((l) => JSON.parse(l) as { kind: string; pid: number; text?: string });
          expect(piLogs.some((l) => l.kind === "prompt" && l.text === "PI_NO_ACK_STEER")).toBe(
            false,
          );
          const piBasePid = piLogs.find(
            (l) => l.kind === "prompt" && l.text === "PI_NO_ACK_BASE",
          )?.pid;
          const piNextPid = piLogs.find((l) => l.kind === "prompt" && l.text === "PI_NEXT_OK")?.pid;
          expect(piBasePid).toBeTruthy();
          expect(piNextPid).toBeTruthy();
          expect(piNextPid).not.toBe(piBasePid);
        } finally {
          await piKernel.shutdown();
        }
      } finally {
        for (const f of [piMock, piLogFile]) {
          try {
            unlinkSync(f);
          } catch {
            // ignore
          }
        }
      }
    } finally {
      await kernel.shutdown();
      rmSync(wsDir, { recursive: true, force: true });
      for (const f of [codexMock, logFile]) {
        try {
          unlinkSync(f);
        } catch {
          // ignore
        }
      }
    }
  });

  test("M2 Batch 3a R2 Codex/Pi hardening: non-head steer timeout does not kill HOLD, active+steer double-hang hard timeout preserves NEXT, and steer_ready emits before delayed first delta & across turns", async () => {
    const codexMock = join(tmpdir(), `mock-codex-r2-${Date.now()}.ts`);
    const codexLog = join(tmpdir(), `mock-codex-r2-log-${Date.now()}.jsonl`);
    const piMock = join(tmpdir(), `mock-pi-r2-${Date.now()}.ts`);
    const piLog = join(tmpdir(), `mock-pi-r2-log-${Date.now()}.jsonl`);
    const wsDir = mkdtempSync(join(tmpdir(), "agentx-steer-r2-rt-"));

    await Bun.write(
      codexMock,
      `
import { appendFileSync } from "node:fs";
const logPath = ${JSON.stringify(codexLog)};
function log(o) { appendFileSync(logPath, JSON.stringify(o) + "\\n"); }
function send(o) { process.stdout.write(JSON.stringify(o) + "\\n"); }
const decoder = new TextDecoder();
let buf = "";
let turnCount = 0;
let activeTurn = null;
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
      send({ jsonrpc: "2.0", id: msg.id, result: { userAgent: "codex-r2-mock" } });
    } else if (method === "thread/start" || method === "thread/resume") {
      send({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: "thr-r2" }, model: "gpt-5.4" } });
    } else if (method === "turn/start") {
      turnCount += 1;
      const tid = "turn-" + process.pid + "-" + turnCount;
      const text = msg.params?.input?.[0]?.text ?? "";
      log({ kind: "turn_start", pid: process.pid, text });
      activeTurn = { id: tid, text };
      send({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: tid } } });
      if (text === "NON_HEAD_BASE") {
        send({ jsonrpc: "2.0", method: "item/agentMessage/delta", params: { threadId: "thr-r2", turnId: tid, itemId: "m1", delta: "READY_NH" } });
      } else if (text === "HOLD") {
        // Long enough that an unguarded non-head steer grace timer would kill it mid-run!
        setTimeout(() => {
          send({ jsonrpc: "2.0", method: "item/completed", params: { threadId: "thr-r2", turnId: tid, item: { id: "m2", type: "agentMessage", text: "DONE:HOLD" } } });
          send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: "thr-r2", turn: { id: tid, status: "completed" } } });
          activeTurn = null;
        }, 250);
      } else if (text === "DOUBLE_HANG_BASE") {
        send({ jsonrpc: "2.0", method: "item/agentMessage/delta", params: { threadId: "thr-r2", turnId: tid, itemId: "m1", delta: "READY_DH" } });
        // NEVER completes on its own!
      } else if (text === "DELAYED_DELTA_1" || text === "DELAYED_DELTA_2") {
        // turn/start already acked above -> steerable immediately, but first delta is delayed 350ms!
        setTimeout(() => {
          if (activeTurn && activeTurn.id === tid) {
            send({ jsonrpc: "2.0", method: "item/agentMessage/delta", params: { threadId: "thr-r2", turnId: tid, itemId: "m1", delta: "LATE_DELTA:" + text } });
          }
        }, 350);
      } else {
        send({ jsonrpc: "2.0", method: "item/completed", params: { threadId: "thr-r2", turnId: tid, item: { id: "m2", type: "agentMessage", text: "DONE:" + text } } });
        send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: "thr-r2", turn: { id: tid, status: "completed" } } });
        activeTurn = null;
      }
    } else if (method === "turn/steer") {
      const steerText = msg.params?.input?.[0]?.text ?? "";
      log({ kind: "turn_steer", pid: process.pid, text: steerText });
      if (steerText === "NH_NO_ACK" && activeTurn) {
        // Base completes normally while turn/steer NEVER acks!
        const finished = activeTurn;
        activeTurn = null;
        setTimeout(() => {
          send({ jsonrpc: "2.0", method: "item/completed", params: { threadId: "thr-r2", turnId: finished.id, item: { id: "m2", type: "agentMessage", text: "DONE:NON_HEAD_BASE" } } });
          send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: "thr-r2", turn: { id: finished.id, status: "completed" } } });
        }, 20);
      }
      // For DH_NO_ACK: neither base nor steer ever responds -> triggers hard steerTimeoutMs!
    } else if (method === "turn/interrupt") {
      send({ jsonrpc: "2.0", id: msg.id, result: {} });
      if (activeTurn) {
        const finished = activeTurn;
        activeTurn = null;
        send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: "thr-r2", turn: { id: finished.id, status: "interrupted" } } });
      }
    }
  }
}
`,
    );

    await Bun.write(
      piMock,
      `
import { appendFileSync } from "node:fs";
const logPath = ${JSON.stringify(piLog)};
function log(o) { appendFileSync(logPath, JSON.stringify(o) + "\\n"); }
function send(o) { process.stdout.write(JSON.stringify(o) + "\\n"); }
const decoder = new TextDecoder();
let buf = "";
let activePrompt = "";
for await (const chunk of Bun.stdin.stream()) {
  buf += decoder.decode(chunk);
  let i;
  while ((i = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (!line) continue;
    const cmd = JSON.parse(line);
    if (cmd.type === "get_state") {
      send({ type: "response", id: cmd.id, command: "get_state", success: true, data: { sessionId: "pi-r2-sid", model: { provider: "openai", id: "gpt-5" }, thinkingLevel: "medium" } });
    } else if (cmd.type === "prompt") {
      if ((cmd.message ?? "").startsWith("/agentx-mode")) {
        send({ type: "response", id: cmd.id, command: "prompt", success: true, data: { disposition: "extension_command" } });
        continue;
      }
      const msg = cmd.message ?? "";
      activePrompt = msg;
      log({ kind: "prompt", pid: process.pid, text: msg });
      send({ type: "response", id: cmd.id, command: "prompt", success: true, data: { disposition: "started" } });
      if (msg === "NON_HEAD_BASE") {
        send({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "READY_NH" } });
      } else if (msg === "HOLD") {
        setTimeout(() => {
          send({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "DONE:HOLD" } });
          send({ type: "agent_settled", aborted: false });
          activePrompt = "";
        }, 250);
      } else if (msg === "DOUBLE_HANG_BASE") {
        send({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "READY_DH" } });
        // NEVER settles on its own!
      } else {
        send({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "DONE:" + msg } });
        send({ type: "agent_settled", aborted: false });
        activePrompt = "";
      }
    } else if (cmd.type === "steer") {
      const steerText = cmd.message ?? "";
      log({ kind: "steer", pid: process.pid, text: steerText });
      if (steerText === "NH_NO_ACK" && activePrompt === "NON_HEAD_BASE") {
        activePrompt = "";
        setTimeout(() => {
          send({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "|DONE:NON_HEAD_BASE" } });
          send({ type: "agent_settled", aborted: false });
        }, 20);
      }
      // For DH_NO_ACK: neither base nor steer ever responds -> triggers hard steerTimeoutMs!
    } else {
      send({ type: "response", id: cmd.id, command: cmd.type, success: true, data: {} });
    }
  }
}
`,
    );

    const kernel = createKernel({
      dbPath: ":memory:",
      setupToken: "tok-r2-rt",
      steerTimeoutMs: 250,
      steerGraceAfterRunEndMs: 80,
    });
    kernel.engine.register(
      createCodexRuntimePlugin({
        command: process.execPath,
        prefixArgs: ["run", codexMock],
        interruptTimeoutMs: 300,
        steerTimeoutMs: 250,
      }),
    );
    kernel.engine.register(
      createPiRuntimePlugin({
        command: process.execPath,
        prefixArgs: ["run", piMock],
        interruptTimeoutMs: 300,
        steerTimeoutMs: 250,
      }),
    );

    try {
      await kernel.start();
      const { user, org, token } = await kernel.auth.setupAdmin({
        setupToken: "tok-r2-rt",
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
      const codexAgent = kernel.chat.createAgent({
        orgId: org.id,
        kind: "codex",
        name: "CodexR2",
        handle: "codex_r2",
        configWorkspaceId: ws.id,
      });
      const piAgent = kernel.chat.createAgent({
        orgId: org.id,
        kind: "pi",
        name: "PiR2",
        handle: "pi_r2",
        configWorkspaceId: ws.id,
      });

      const waitDelta = (convId: string, needle: string) =>
        new Promise<void>((resolve) => {
          const unsub = kernel.engine.events.subscribe(
            "run.delta",
            `r2-d-${convId}-${needle}`,
            (raw) => {
              const p = raw as { conversationId?: string; text?: string };
              if (p.conversationId === convId && p.text?.includes(needle)) {
                unsub();
                resolve();
              }
            },
          );
        });

      const verifyRuntimeR2 = async (
        kind: "codex" | "pi",
        agentId: string,
        logPath: string,
        startKind: "turn_start" | "prompt",
      ) => {
        // P1 #1: Non-head steer timeout MUST NOT start HOLD early or kill HOLD!
        const chNH = kernel.chat.createChannel({
          orgId: org.id,
          projectId: prj.id,
          type: "text",
          name: `${kind}-non-head`,
        });
        kernel.chat.setConversationMembers("channel", chNH.id, [{ agentId }]);
        const nhReady = waitDelta(chNH.id, "READY_NH");
        await kernel.orchestrator.sendMessage({
          orgId: org.id,
          conversationType: "channel",
          conversationId: chNH.id,
          senderId: user.id,
          body: "NON_HEAD_BASE",
        });
        await nhReady;
        for (const body of ["HOLD", "NH_NO_ACK", "NH_NEXT"]) {
          await kernel.orchestrator.sendMessage({
            orgId: org.id,
            conversationType: "channel",
            conversationId: chNH.id,
            senderId: user.id,
            body,
          });
        }
        const nhQ = kernel.orchestrator.listQueuedPrompts("channel", chNH.id);
        expect(nhQ.map((q) => q.body)).toEqual(["HOLD", "NH_NO_ACK", "NH_NEXT"]);
        // Steer the 2nd item (non-head: NH_NO_ACK)!
        const nhRes = await kernel.httpApp.request(
          `/api/core/conversations/channel/${chNH.id}/queue/${nhQ[1]?.queueId}/steer`,
          { method: "POST", headers: { authorization: `Bearer ${token}` } },
        );
        expect(nhRes.status).toBe(504);
        expect(await kernel.orchestrator.waitForIdle(5_000)).toBe(true);

        const nhReplies = kernel.chat
          .listMessages("channel", chNH.id)
          .filter((m) => m.senderType === "agent")
          .map((m) => m.body);
        expect(nhReplies.some((b) => b.includes("DONE:HOLD"))).toBe(true);
        expect(nhReplies.some((b) => b.includes("DONE:NH_NEXT"))).toBe(true);

        // P1 #2: Active run + steer BOTH unresponsive (hard timeout) -> HTTP 504, recycle, preserve DH_NO_ACK, AND run DH_NEXT!
        const chDH = kernel.chat.createChannel({
          orgId: org.id,
          projectId: prj.id,
          type: "text",
          name: `${kind}-double-hang`,
        });
        kernel.chat.setConversationMembers("channel", chDH.id, [{ agentId }]);
        const dhReady = waitDelta(chDH.id, "READY_DH");
        await kernel.orchestrator.sendMessage({
          orgId: org.id,
          conversationType: "channel",
          conversationId: chDH.id,
          senderId: user.id,
          body: "DOUBLE_HANG_BASE",
        });
        await dhReady;
        const dhNoAckMsg = await kernel.orchestrator.sendMessage({
          orgId: org.id,
          conversationType: "channel",
          conversationId: chDH.id,
          senderId: user.id,
          body: "DH_NO_ACK",
        });
        await kernel.orchestrator.sendMessage({
          orgId: org.id,
          conversationType: "channel",
          conversationId: chDH.id,
          senderId: user.id,
          body: "DH_NEXT",
        });
        const dhQ = kernel.orchestrator.listQueuedPrompts("channel", chDH.id);
        expect(dhQ.map((q) => q.body)).toEqual(["DH_NO_ACK", "DH_NEXT"]);
        const dhRes = await kernel.httpApp.request(
          `/api/core/conversations/channel/${chDH.id}/queue/${dhQ[0]?.queueId}/steer`,
          { method: "POST", headers: { authorization: `Bearer ${token}` } },
        );
        expect(dhRes.status).toBe(504);
        expect(await kernel.orchestrator.waitForIdle(5_000)).toBe(true);

        const dhReplies = kernel.chat
          .listMessages("channel", chDH.id)
          .filter((m) => m.senderType === "agent")
          .map((m) => m.body);
        expect(dhReplies.some((b) => b.includes("DONE:DH_NEXT"))).toBe(true);
        expect(
          kernel.chat.listMessages("channel", chDH.id).some((m) => m.id === dhNoAckMsg.id),
        ).toBe(true);

        const logs = (await Bun.file(logPath).text())
          .trim()
          .split("\n")
          .map((l) => JSON.parse(l) as { kind: string; pid: number; text?: string });
        expect(logs.some((l) => l.kind === startKind && l.text === "NH_NO_ACK")).toBe(false);
        expect(logs.some((l) => l.kind === startKind && l.text === "DH_NO_ACK")).toBe(false);
        const nhBasePid = logs.find((l) => l.kind === startKind && l.text === "NON_HEAD_BASE")?.pid;
        const nhHoldPid = logs.find((l) => l.kind === startKind && l.text === "HOLD")?.pid;
        expect(nhBasePid).toBeTruthy();
        expect(nhHoldPid).toBeTruthy();
        expect(nhHoldPid).not.toBe(nhBasePid);
        const dhBasePid = logs.find(
          (l) => l.kind === startKind && l.text === "DOUBLE_HANG_BASE",
        )?.pid;
        const dhNextPid = logs.find((l) => l.kind === startKind && l.text === "DH_NEXT")?.pid;
        expect(dhBasePid).toBeTruthy();
        expect(dhNextPid).toBeTruthy();
        expect(dhNextPid).not.toBe(dhBasePid);
      };

      await verifyRuntimeR2("codex", codexAgent.id, codexLog, "turn_start");
      await verifyRuntimeR2("pi", piAgent.id, piLog, "prompt");

      // P2 #3 (Codex delayed first-delta + cross-turn steer_ready):
      // turn/start returns immediately while first delta is delayed 350ms -> queue.added(canSteer: true)
      // MUST arrive BEFORE the 350ms first delta, AND re-broadcast on Run 2 after canceling Run 1!
      const chDelay = kernel.chat.createChannel({
        orgId: org.id,
        projectId: prj.id,
        type: "text",
        name: "codex-delayed-delta",
      });
      kernel.chat.setConversationMembers("channel", chDelay.id, [{ agentId: codexAgent.id }]);

      const delayReadyTimes: Array<{ body: string; at: number }> = [];
      let firstDelta2At = 0;
      const unsubDelayQ = kernel.engine.events.subscribe("queue.added", "r2-delay-q", (raw) => {
        const p = raw as { conversationId?: string; body?: string; canSteer?: boolean };
        if (p.conversationId === chDelay.id && p.canSteer && p.body) {
          delayReadyTimes.push({ body: p.body, at: Date.now() });
        }
      });
      const unsubDelayD = kernel.engine.events.subscribe("run.delta", "r2-delay-d", (raw) => {
        const p = raw as { conversationId?: string; text?: string };
        if (p.conversationId === chDelay.id && p.text?.includes("LATE_DELTA:DELAYED_DELTA_2")) {
          if (!firstDelta2At) firstDelta2At = Date.now();
        }
      });

      await kernel.orchestrator.sendMessage({
        orgId: org.id,
        conversationType: "channel",
        conversationId: chDelay.id,
        senderId: user.id,
        body: "DELAYED_DELTA_1",
      });
      await kernel.orchestrator.sendMessage({
        orgId: org.id,
        conversationType: "channel",
        conversationId: chDelay.id,
        senderId: user.id,
        body: "DELAYED_DELTA_2",
      });
      await kernel.orchestrator.sendMessage({
        orgId: org.id,
        conversationType: "channel",
        conversationId: chDelay.id,
        senderId: user.id,
        body: "DELAYED_THIRD",
      });

      // Wait briefly (< 200ms, well BEFORE 350ms first delta!) for Run 1 steer_ready!
      await Bun.sleep(150);
      expect(delayReadyTimes.filter((e) => e.body === "DELAYED_THIRD")).toHaveLength(1);

      // Cancel Run 1 -> Run 2 ("DELAYED_DELTA_2") starts with 350ms delayed first delta!
      await kernel.orchestrator.cancelRun("channel", chDelay.id);
      await Bun.sleep(150);
      const thirdEvents = delayReadyTimes.filter((e) => e.body === "DELAYED_THIRD");
      expect(thirdEvents).toHaveLength(2);
      // Confirm steer_ready fired BEFORE the 350ms first delta!
      expect(firstDelta2At).toBe(0);

      await kernel.orchestrator.cancelRun("channel", chDelay.id);
      expect(await kernel.orchestrator.waitForIdle(5_000)).toBe(true);
      unsubDelayQ();
      unsubDelayD();
    } finally {
      await kernel.shutdown();
      rmSync(wsDir, { recursive: true, force: true });
      for (const f of [codexMock, codexLog, piMock, piLog]) {
        try {
          unlinkSync(f);
        } catch {
          // ignore
        }
      }
    }
  });
});
