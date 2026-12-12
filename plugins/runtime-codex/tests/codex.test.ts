import { describe, expect, test } from "bun:test";
import { unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTestHost } from "@agentx/plugin-sdk/testing";
import type { AgentRuntimeProvider, RuntimeEvent, StartSessionRequest } from "@agentx/protocol";
import {
  buildCodexArgs,
  buildCodexTurnParams,
  createCodexRuntimePlugin,
  isStaleCodexThreadError,
  itemToProcessItem,
  parseGoalState,
  parsePlanUpdate,
  parseTurnUsage,
} from "../src/index.ts";

function makeBaseReq(overrides: Partial<StartSessionRequest> = {}): StartSessionRequest {
  return {
    agentId: "agt_codex",
    workspacePath: tmpdir(),
    model: "gpt-5.3-codex",
    effort: "medium",
    systemPrompt: "Be concise.",
    systemPromptMode: "append",
    permissionMode: "acceptEdits",
    fastMode: false,
    yoloMode: false,
    env: {},
    sessionKey: "agt_codex:channel:chn_1",
    runtimeConfig: {},
    ...overrides,
  };
}

describe("plugins/runtime-codex (M2 TDD)", () => {
  test("protocol helpers build args, turn params, process items, plan/goal/usage, and narrow stale-thread detection", () => {
    const appendArgs = buildCodexArgs(makeBaseReq({ systemPromptMode: "append" }), {
      extraArgs: ["--foo", "bar"],
    });
    expect(appendArgs).toEqual(["app-server", "--listen", "stdio://", "--foo", "bar"]);

    const replaceArgs = buildCodexArgs(
      makeBaseReq({ systemPromptMode: "replace", systemPrompt: "Custom instructions" }),
      {},
    );
    expect(replaceArgs[0]).toBe("app-server");
    expect(replaceArgs).toContain("-c");
    expect(replaceArgs.some((a) => a.startsWith("model_instructions_file="))).toBe(true);

    const turnParams = buildCodexTurnParams(
      makeBaseReq({ permissionMode: "plan", effort: "" }),
      "thr_1",
      "",
      {
        prompt: "Review PR",
        attachments: [
          {
            id: "att_1",
            filename: "shot.png",
            contentType: "image/png",
            kind: "image",
            sizeBytes: 120,
            localPath: "/tmp/shot.png",
          },
        ],
      },
    );
    expect(turnParams.threadId).toBe("thr_1");
    expect(turnParams.sandboxPolicy).toEqual({ type: "readOnly" });
    expect((turnParams.input as unknown[]).length).toBe(2);
    expect(
      (turnParams.collaborationMode as { mode: string; settings: Record<string, unknown> }).mode,
    ).toBe("plan");
    expect(
      (turnParams.collaborationMode as { settings: Record<string, unknown> }).settings
        .developer_instructions,
    ).toBe("Be concise.");

    const toolPi = itemToProcessItem(
      { type: "commandExecution", id: "cmd_1", name: "shell", input: { cmd: "ls" } },
      "started",
    );
    expect(toolPi?.type).toBe("tool_call");
    expect(toolPi?.toolName).toBe("shell");
    expect(toolPi?.toolCallId).toBe("cmd_1");

    const plan = parsePlanUpdate({
      explanation: "Two steps",
      plan: [
        { step: "Write test", status: "completed" },
        { step: "Fix code", status: "in_progress" },
      ],
    });
    expect(plan.explanation).toBe("Two steps");
    expect(plan.steps).toHaveLength(2);
    expect(plan.steps[1]?.status).toBe("in_progress");

    const goal = parseGoalState({
      objective: "Ship M2",
      status: "in_progress",
      tokensUsed: 120,
      tokenBudget: 1000,
    });
    expect(goal?.objective).toBe("Ship M2");
    expect(goal?.status).toBe("active");

    const usage = parseTurnUsage({
      turn: {
        model: "gpt-5.3-codex",
        tokenUsage: {
          modelContextWindow: 200_000,
          last: { inputTokens: 1000, outputTokens: 200, totalTokens: 1200 },
        },
      },
    });
    expect(usage?.totalTokens).toBe(1200);
    expect(usage?.context?.contextWindowTokens).toBe(200_000);

    // Narrow stale-thread detection: ONLY explicit thread-not-found errors
    expect(isStaleCodexThreadError("jsonrpc error -32602: thread not found")).toBe(true);
    expect(isStaleCodexThreadError("No thread found for id thr_old")).toBe(true);
    expect(isStaleCodexThreadError("MCP server returned invalid session token")).toBe(false);
    expect(isStaleCodexThreadError("rate limit exceeded")).toBe(false);
  });

  test("runs persistent app-server JSON-RPC session with handshake, same-PID reuse, foreign-thread filter, auto-approval, input_request, steer, and clean stop", async () => {
    const mockScript = join(tmpdir(), `mock-codex-rpc-${Date.now()}.ts`);
    await Bun.write(
      mockScript,
      `
const decoder = new TextDecoder();
let buf = "";
let initCount = 0;
let turnSeq = 0;
let pendingUserInputReqId = null;
let pendingTurnId = null;
let pendingThreadId = "thr_codex_live";
let steeredNote = "";

function send(obj) {
  console.log(JSON.stringify({ jsonrpc: "2.0", ...obj }));
}

for await (const chunk of Bun.stdin.stream()) {
  buf += decoder.decode(chunk);
  let idx;
  while ((idx = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (!line) continue;
    const msg = JSON.parse(line);

    // Handle client response to server-initiated request
    if (msg.id !== undefined && !msg.method) {
      if (msg.id === pendingUserInputReqId && pendingTurnId) {
        const ans = msg.result?.answers?.q_ref?.answers?.[0] ?? "none";
        pendingUserInputReqId = null;
        send({ method: "item/agentMessage/delta", params: { threadId: pendingThreadId, itemId: "m1", delta: "ANSWER=" + ans } });
        send({ method: "item/completed", params: { threadId: pendingThreadId, item: { type: "agentMessage", id: "m1", text: "ANSWER=" + ans } } });
        send({ method: "turn/completed", params: { threadId: pendingThreadId, turn: { id: pendingTurnId, status: "completed" } } });
        pendingTurnId = null;
      }
      continue;
    }

    if (msg.method === "initialize") {
      initCount++;
      send({ id: msg.id, result: { serverInfo: { name: "mock-codex" } } });
    } else if (msg.method === "initialized") {
      // notification, no response
    } else if (msg.method === "thread/start") {
      send({ id: msg.id, result: { thread: { id: pendingThreadId }, model: "gpt-5.3-codex" } });
    } else if (msg.method === "turn/steer") {
      const text = msg.params?.input?.[0]?.text ?? "";
      steeredNote = text;
      send({ id: msg.id, result: { ok: true } });
      if (pendingTurnId) {
        const final = "STEERED=" + steeredNote;
        send({ method: "item/agentMessage/delta", params: { threadId: pendingThreadId, itemId: "m_steer", delta: final } });
        send({ method: "item/completed", params: { threadId: pendingThreadId, item: { type: "agentMessage", id: "m_steer", text: final } } });
        send({ method: "turn/completed", params: { threadId: pendingThreadId, turn: { id: pendingTurnId, status: "completed" } } });
        pendingTurnId = null;
      }
    } else if (msg.method === "turn/start") {
      turnSeq++;
      const turnId = "turn_" + turnSeq;
      const prompt = msg.params?.input?.[0]?.text ?? "";
      send({ id: msg.id, result: { turn: { id: turnId } } });
      send({ method: "turn/started", params: { threadId: pendingThreadId, turn: { id: turnId } } });

      // Emit a foreign thread notification that MUST be ignored
      send({ method: "item/agentMessage/delta", params: { threadId: "thr_foreign_subagent", itemId: "xf", delta: "FOREIGN_LEAK" } });

      if (prompt.includes("ASK_USER")) {
        pendingTurnId = turnId;
        pendingUserInputReqId = "srv_req_" + turnSeq;
        // Also send a command approval request first to verify auto-approve
        send({ id: "appr_" + turnSeq, method: "item/commandExecution/requestApproval", params: { command: "ls" } });
        send({
          id: pendingUserInputReqId,
          method: "item/tool/requestUserInput",
          params: {
            questions: [{ id: "q_ref", question: "Approve deploy?", options: [{ label: "yes" }, { label: "no" }] }],
          },
        });
      } else if (prompt.includes("WAIT_STEER")) {
        pendingTurnId = turnId;
        send({ method: "item/reasoning/textDelta", params: { threadId: pendingThreadId, delta: "waiting-for-steer" } });
      } else {
        send({ method: "turn/plan/updated", params: { threadId: pendingThreadId, explanation: "Plan", plan: [{ step: "Do work", status: "completed" }] } });
        send({ method: "item/started", params: { threadId: pendingThreadId, item: { type: "commandExecution", id: "c1", name: "bash" } } });
        send({ method: "item/completed", params: { threadId: pendingThreadId, item: { type: "commandExecution", id: "c1", name: "bash", output: "ok" } } });
        const body = "PID=" + process.pid + " INIT=" + initCount + " TURN=" + turnSeq;
        send({ method: "item/agentMessage/delta", params: { threadId: pendingThreadId, itemId: "msg_" + turnSeq, delta: body } });
        send({ method: "item/completed", params: { threadId: pendingThreadId, item: { type: "agentMessage", id: "msg_" + turnSeq, text: body } } });
        send({
          method: "turn/completed",
          params: {
            threadId: pendingThreadId,
            turn: {
              id: turnId,
              status: "completed",
              model: "gpt-5.3-codex",
              tokenUsage: { modelContextWindow: 128000, last: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } },
            },
          },
        });
      }
    }
  }
}
`,
    );

    const host = createTestHost();
    const runtimes = new Map<string, AgentRuntimeProvider>();
    host.engine.provideHostService("runtimes", {
      register(provider: AgentRuntimeProvider) {
        runtimes.set(provider.kind, provider);
        return () => {
          runtimes.delete(provider.kind);
        };
      },
      get: (k: string) => runtimes.get(k),
      list: () =>
        Array.from(runtimes.values()).map((r) => ({ kind: r.kind, displayName: r.displayName })),
    });

    host.engine.register(
      createCodexRuntimePlugin({
        command: process.execPath,
        prefixArgs: ["run", mockScript],
      }),
    );

    try {
      await host.start();
      const provider = runtimes.get("codex");
      if (!provider) throw new Error("codex provider not registered");

      // Turn 1: handshake + tool + plan + usage + foreign thread filtered out
      const s1 = await provider.startSession(makeBaseReq());
      const ev1: RuntimeEvent[] = [];
      const p1 = s1.send({ prompt: "hello", attachments: [] });
      for await (const ev of s1.events()) ev1.push(ev);
      await p1;

      const comp1 = ev1.find((e) => e.type === "completed");
      expect(comp1?.type).toBe("completed");
      if (comp1?.type === "completed") {
        expect(comp1.text).toContain("INIT=1 TURN=1");
        expect(comp1.text).not.toContain("FOREIGN_LEAK");
        expect(comp1.usage?.totalTokens).toBe(15);
      }
      expect(s1.currentSessionId()).toBe("thr_codex_live");
      expect(ev1.some((e) => e.type === "delta" && e.plan?.steps.length === 1)).toBe(true);
      expect(
        ev1.some((e) => e.type === "delta" && e.process?.some((p) => p.toolName === "bash")),
      ).toBe(true);
      const pid1 = comp1?.type === "completed" ? comp1.text?.match(/PID=(\d+)/)?.[1] : undefined;

      // Turn 2: same PID reused (INIT=1 still!), interactive input_request
      const s2 = await provider.startSession(
        makeBaseReq({ previousSessionId: s1.currentSessionId() }),
      );
      const ev2: RuntimeEvent[] = [];
      const p2 = s2.send({ prompt: "ASK_USER", attachments: [] });
      for await (const ev of s2.events()) {
        ev2.push(ev);
        if (ev.type === "input_request") {
          expect(ev.request.question).toBe("Approve deploy?");
          await s2.respondToInputRequest(ev.request.questionId, "yes");
        }
      }
      await p2;
      const comp2 = ev2.find((e) => e.type === "completed");
      expect(comp2?.type).toBe("completed");
      if (comp2?.type === "completed") {
        expect(comp2.text).toContain("ANSWER=yes");
      }

      // Turn 3: mid-turn steer()
      const s3 = await provider.startSession(
        makeBaseReq({ previousSessionId: s2.currentSessionId() }),
      );
      const ev3: RuntimeEvent[] = [];
      const p3 = s3.send({ prompt: "WAIT_STEER", attachments: [] });
      let steered = false;
      for await (const ev of s3.events()) {
        ev3.push(ev);
        if (!steered && ev.type === "delta" && ev.thinking?.includes("waiting-for-steer")) {
          steered = true;
          await s3.steer?.({ prompt: "focus-tests", attachments: [] });
        }
      }
      await p3;
      const comp3 = ev3.find((e) => e.type === "completed");
      expect(comp3?.type).toBe("completed");
      if (comp3?.type === "completed") {
        expect(comp3.text).toContain("STEERED=focus-tests");
      }

      // Turn 4: verify PID never changed across all 4 turns
      const s4 = await provider.startSession(
        makeBaseReq({ previousSessionId: s3.currentSessionId() }),
      );
      const ev4: RuntimeEvent[] = [];
      const p4 = s4.send({ prompt: "check-pid", attachments: [] });
      for await (const ev of s4.events()) ev4.push(ev);
      await p4;
      const comp4 = ev4.find((e) => e.type === "completed");
      const pid4 = comp4?.type === "completed" ? comp4.text?.match(/PID=(\d+)/)?.[1] : undefined;
      expect(pid4).toBe(pid1);
      if (comp4?.type === "completed") {
        expect(comp4.text).toContain("INIT=1 TURN=4");
      }

      // Stopping plugin unregisters runtime and kills subprocess cleanly
      await host.close();
      expect(runtimes.has("codex")).toBe(false);
    } finally {
      await host.close();
      try {
        unlinkSync(mockScript);
      } catch {
        // ignore
      }
    }
  });

  test("cancel mid-turn interrupts cooperatively OR recycles unresponsive app-server without cross-turn leakage, and guards staleSession narrowly", async () => {
    const mockScript = join(tmpdir(), `mock-codex-cancel-${Date.now()}.ts`);
    await Bun.write(
      mockScript,
      `
const decoder = new TextDecoder();
let buf = "";
let turnSeq = 0;
let activeTimer = null;

function send(obj) {
  console.log(JSON.stringify({ jsonrpc: "2.0", ...obj }));
}

for await (const chunk of Bun.stdin.stream()) {
  buf += decoder.decode(chunk);
  let idx;
  while ((idx = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (!line) continue;
    const msg = JSON.parse(line);

    if (msg.method === "initialize") {
      send({ id: msg.id, result: {} });
    } else if (msg.method === "thread/start") {
      send({ id: msg.id, result: { thread: { id: "thr_ok" } } });
    } else if (msg.method === "turn/interrupt") {
      const turnId = msg.params?.turnId;
      send({ id: msg.id, result: {} });
      if (activeTimer) {
        clearTimeout(activeTimer);
        activeTimer = null;
        send({ method: "turn/completed", params: { threadId: "thr_ok", turn: { id: turnId, status: "interrupted" } } });
      }
    } else if (msg.method === "turn/start") {
      const tid = msg.params?.threadId;
      const prompt = msg.params?.input?.[0]?.text ?? "";
      if (tid === "thr_stale_expired") {
        send({ id: msg.id, error: { code: -32602, message: "thread not found" } });
        continue;
      }
      if (prompt === "MCP_ERR") {
        send({ id: msg.id, error: { code: -32000, message: "MCP server returned invalid session token" } });
        continue;
      }
      turnSeq++;
      const turnId = "t_" + turnSeq;
      send({ id: msg.id, result: { turn: { id: turnId } } });
      send({ method: "turn/started", params: { threadId: "thr_ok", turn: { id: turnId } } });

      if (prompt === "SLOW_COOP") {
        send({ method: "item/agentMessage/delta", params: { threadId: "thr_ok", itemId: "m", delta: "partial-coop" } });
        activeTimer = setTimeout(() => {
          activeTimer = null;
          send({ method: "item/completed", params: { threadId: "thr_ok", item: { type: "agentMessage", id: "m", text: "SHOULD_NOT_LEAK" } } });
          send({ method: "turn/completed", params: { threadId: "thr_ok", turn: { id: turnId, status: "completed" } } });
        }, 2000);
      } else if (prompt === "HANG_IGNORE_INTERRUPT") {
        send({ method: "item/agentMessage/delta", params: { threadId: "thr_ok", itemId: "m", delta: "partial-hang" } });
        // Deliberately do NOT set activeTimer so turn/interrupt never emits turn/completed
      } else {
        const text = "OK:" + prompt + ":PID=" + process.pid;
        send({ method: "item/completed", params: { threadId: "thr_ok", item: { type: "agentMessage", id: "m", text } } });
        send({ method: "turn/completed", params: { threadId: "thr_ok", turn: { id: turnId, status: "completed" } } });
      }
    }
  }
}
`,
    );

    const host = createTestHost();
    const runtimes = new Map<string, AgentRuntimeProvider>();
    host.engine.provideHostService("runtimes", {
      register(provider: AgentRuntimeProvider) {
        runtimes.set(provider.kind, provider);
        return () => {
          runtimes.delete(provider.kind);
        };
      },
      get: (k: string) => runtimes.get(k),
      list: () => [],
    });

    host.engine.register(
      createCodexRuntimePlugin({
        command: process.execPath,
        prefixArgs: ["run", mockScript],
        interruptTimeoutMs: 120,
      }),
    );

    try {
      await host.start();
      const provider = runtimes.get("codex");
      if (!provider) throw new Error("codex provider not registered");

      // 1. Cooperative interrupt: preserves process & prevents cross-turn leakage
      const s1 = await provider.startSession(makeBaseReq({ sessionKey: "cancel-coop" }));
      const ac1 = new AbortController();
      const ev1: RuntimeEvent[] = [];
      const p1 = s1.send({ prompt: "SLOW_COOP", attachments: [] }, ac1.signal);
      for await (const ev of s1.events()) {
        ev1.push(ev);
        if (ev.type === "delta") ac1.abort();
      }
      await p1;
      expect(
        ev1
          .filter((e) => e.type === "canceled" || e.type === "completed" || e.type === "failed")
          .map((e) => e.type),
      ).toEqual(["canceled"]);

      // Follow-up turn receives ONLY its own result
      const s2 = await provider.startSession(
        makeBaseReq({ sessionKey: "cancel-coop", previousSessionId: s1.currentSessionId() }),
      );
      const ev2: RuntimeEvent[] = [];
      const p2 = s2.send({ prompt: "SECOND", attachments: [] });
      for await (const ev of s2.events()) ev2.push(ev);
      await p2;
      const c2 = ev2.find((e) => e.type === "completed");
      expect(c2?.type === "completed" && c2.text).toContain("OK:SECOND");
      expect(c2?.type === "completed" && c2.text).not.toContain("SHOULD_NOT_LEAK");
      const pidBeforeHang = c2?.type === "completed" ? c2.text?.match(/PID=(\d+)/)?.[1] : undefined;

      // 2. Unresponsive interrupt: recycles process cleanly before releasing lock
      const s3 = await provider.startSession(
        makeBaseReq({ sessionKey: "cancel-coop", previousSessionId: s2.currentSessionId() }),
      );
      const ac3 = new AbortController();
      const ev3: RuntimeEvent[] = [];
      const p3 = s3.send({ prompt: "HANG_IGNORE_INTERRUPT", attachments: [] }, ac3.signal);
      for await (const ev of s3.events()) {
        ev3.push(ev);
        if (ev.type === "delta") ac3.abort();
      }
      await p3;
      expect(
        ev3
          .filter((e) => e.type === "canceled" || e.type === "completed" || e.type === "failed")
          .map((e) => e.type),
      ).toEqual(["canceled"]);

      const s4 = await provider.startSession(makeBaseReq({ sessionKey: "cancel-coop" }));
      const ev4: RuntimeEvent[] = [];
      const p4 = s4.send({ prompt: "AFTER_RECYCLE", attachments: [] });
      for await (const ev of s4.events()) ev4.push(ev);
      await p4;
      const c4 = ev4.find((e) => e.type === "completed");
      const pidAfterRecycle =
        c4?.type === "completed" ? c4.text?.match(/PID=(\d+)/)?.[1] : undefined;
      expect(pidAfterRecycle).toBeDefined();
      expect(pidAfterRecycle).not.toBe(pidBeforeHang);

      // 3. Stale thread error on resumed session -> staleSession: true
      const sStale = await provider.startSession(
        makeBaseReq({ sessionKey: "stale-key", previousSessionId: "thr_stale_expired" }),
      );
      const evStale: RuntimeEvent[] = [];
      const pStale = sStale.send({ prompt: "hi", attachments: [] });
      for await (const ev of sStale.events()) evStale.push(ev);
      await pStale;
      const failStale = evStale.find((e) => e.type === "failed");
      expect(failStale?.type === "failed" && failStale.staleSession).toBe(true);

      // 4. Generic MCP error -> staleSession MUST NOT be set
      const sMcp = await provider.startSession(makeBaseReq({ sessionKey: "mcp-key" }));
      const evMcp: RuntimeEvent[] = [];
      const pMcp = sMcp.send({ prompt: "MCP_ERR", attachments: [] });
      for await (const ev of sMcp.events()) evMcp.push(ev);
      await pMcp;
      const failMcp = evMcp.find((e) => e.type === "failed");
      expect(failMcp?.type).toBe("failed");
      expect(failMcp?.type === "failed" && failMcp.staleSession).toBeFalsy();
    } finally {
      await host.close();
      try {
        unlinkSync(mockScript);
      } catch {
        // ignore
      }
    }
  });
});
