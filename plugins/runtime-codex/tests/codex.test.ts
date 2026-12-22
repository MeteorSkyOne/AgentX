import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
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
  test("Codex reloads separate agent instructions each turn, including in replace mode", () => {
    const dir = mkdtempSync(join(tmpdir(), "codex-agent-config-"));
    const req = makeBaseReq({ instructionWorkspacePath: dir });
    const check = (expected: string | null) => {
      const turn = buildCodexTurnParams(req, "thr", "", { prompt: "hello", attachments: [] });
      expect(turn).toMatchObject({
        collaborationMode: { settings: { developer_instructions: expected } },
        input: [{ type: "text", text: "hello" }],
      });
    };
    try {
      check("Be concise.");
      writeFileSync(join(dir, "AGENTS.md"), "  Name: luna\n");
      check("Be concise.\n\nName: luna");
      writeFileSync(join(dir, "AGENTS.override.md"), "  ");
      check("Be concise.\n\nName: luna");
      writeFileSync(join(dir, "AGENTS.override.md"), "Name: override");
      check("Be concise.\n\nName: override");
      req.systemPromptMode = "replace";
      check("Name: override");
      req.systemPrompt = "";
      check("Name: override");
      req.workspacePath = `${dir}/.`;
      check(null);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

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
    } else if (msg.method === "thread/resume") {
      const tid = msg.params?.threadId;
      if (tid === "thr_stale_expired") {
        send({ id: msg.id, error: { code: -32602, message: "no rollout found for thread id " + tid } });
      } else {
        send({ id: msg.id, result: { thread: { id: tid } } });
      }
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

  test("M2 Batch 1 R1 fixes: willRetry, turnId isolation, turn/completed failed, thread/resume, default model persistence, multi-question/permissions/foreign request, and thread/tokenUsage/updated", async () => {
    const mockScript = join(tmpdir(), `mock-codex-r1-${Date.now()}.ts`);
    const capturedLog = join(tmpdir(), `mock-codex-r1-${Date.now()}.log`);
    await Bun.write(
      mockScript,
      `
import { appendFileSync } from "node:fs";
const logFile = ${JSON.stringify(capturedLog)};
const decoder = new TextDecoder();
let buf = "";
let turnSeq = 0;
let pendingMultiId = null;
let pendingMultiTurn = null;
const knownThreads = new Set(["thr_persisted_1"]);
const loadedThreads = new Set();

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

    if (msg.id !== undefined && !msg.method) {
      appendFileSync(logFile, JSON.stringify({ clientResp: msg }) + "\\n");
      if (msg.id === pendingMultiId && pendingMultiTurn) {
        pendingMultiId = null;
        const answers = msg.result?.answers ?? {};
        const summary = Object.keys(answers).sort().map((k) => k + "=" + (answers[k]?.answers?.[0] ?? "")).join(",");
        send({ method: "item/completed", params: { threadId: "thr_persisted_1", turnId: pendingMultiTurn, item: { type: "agentMessage", id: "m_multi", text: "MULTI:" + summary } } });
        send({ method: "turn/completed", params: { threadId: "thr_persisted_1", turn: { id: pendingMultiTurn, status: "completed" } } });
        pendingMultiTurn = null;
      }
      continue;
    }

    if (msg.method === "initialize") {
      send({ id: msg.id, result: {} });
    } else if (msg.method === "thread/start") {
      loadedThreads.add("thr_persisted_1");
      send({ id: msg.id, result: { thread: { id: "thr_persisted_1" }, model: "gpt-5.4" } });
    } else if (msg.method === "thread/resume") {
      const tid = msg.params?.threadId;
      appendFileSync(logFile, JSON.stringify({ resume: tid }) + "\\n");
      if (!knownThreads.has(tid)) {
        send({ id: msg.id, error: { code: -32602, message: "no rollout found for thread id " + tid } });
        continue;
      }
      loadedThreads.add(tid);
      send({ id: msg.id, result: { thread: { id: tid }, model: "gpt-5.4" } });
    } else if (msg.method === "turn/start") {
      const tid = msg.params?.threadId;
      const cmModel = msg.params?.collaborationMode?.settings?.model;
      appendFileSync(logFile, JSON.stringify({ turnStart: { tid, cmModel, prompt: msg.params?.input?.[0]?.text } }) + "\\n");
      if (!loadedThreads.has(tid)) {
        send({ id: msg.id, error: { code: -32602, message: "thread not found" } });
        continue;
      }
      if (cmModel === "") {
        send({ id: msg.id, error: { code: -32602, message: "model must not be empty" } });
        continue;
      }
      turnSeq++;
      const turnId = "turn_" + turnSeq;
      const prompt = msg.params?.input?.[0]?.text ?? "";
      send({ id: msg.id, result: { turn: { id: turnId } } });
      send({ method: "turn/started", params: { threadId: tid, turn: { id: turnId } } });

      if (prompt === "WILL_RETRY_THEN_OK") {
        // Emit retryable error first, then stale-turnId noise, then actual usage & completion
        send({ method: "error", params: { threadId: tid, turnId, error: { message: "Reconnecting... 1/5" }, willRetry: true } });
        send({ method: "item/agentMessage/delta", params: { threadId: tid, turnId: "turn_old_mismatch", itemId: "x", delta: "WRONG_TURN" } });
        setTimeout(() => {
          send({
            method: "thread/tokenUsage/updated",
            params: {
              threadId: tid,
              turnId,
              tokenUsage: {
                last: { inputTokens: 42, outputTokens: 5, totalTokens: 47 },
                total: { inputTokens: 42, outputTokens: 5, totalTokens: 47 },
                modelContextWindow: 258400,
              },
            },
          });
          send({ method: "item/agentMessage/delta", params: { threadId: tid, turnId, itemId: "m1", delta: "RETRY_OK" } });
          send({ method: "item/completed", params: { threadId: tid, turnId, item: { type: "agentMessage", id: "m1", text: "RETRY_OK" } } });
          send({ method: "turn/completed", params: { threadId: tid, turn: { id: turnId, status: "completed" } } });
        }, 30);
      } else if (prompt === "TURN_FAILED_STATUS") {
        send({ method: "turn/completed", params: { threadId: tid, turn: { id: turnId, status: "failed", error: { message: "MCP upstream: thread not found" } } } });
      } else if (prompt === "MULTI_Q_AND_PERMS") {
        pendingMultiTurn = turnId;
        pendingMultiId = "multi_q_" + turnSeq;
        // 1. Foreign thread user input request MUST NOT surface to main session!
        send({
          id: "foreign_q_" + turnSeq,
          method: "item/tool/requestUserInput",
          params: { threadId: "thr_subagent_99", turnId: "sub_turn", questions: [{ id: "fq", question: "FOREIGN_Q?", options: [{ label: "x" }] }] },
        });
        // 2. Permissions approval request MUST receive { permissions, scope }
        send({
          id: "perm_req_" + turnSeq,
          method: "item/permissions/requestApproval",
          params: { threadId: tid, turnId, itemId: "p1", cwd: "/tmp", permissions: { network: { enabled: true } } },
        });
        // 3. Legacy execCommandApproval MUST receive { decision: "approved" }
        send({
          id: "exec_req_" + turnSeq,
          method: "execCommandApproval",
          params: { conversationId: tid, callId: "c1", command: ["ls"] },
        });
        // 4. Multi-question user input request on OUR thread
        send({
          id: pendingMultiId,
          method: "item/tool/requestUserInput",
          params: {
            threadId: tid,
            turnId,
            itemId: "u1",
            isBlocking: true,
            questions: [
              { id: "q1", header: "H1", question: "First?", options: [{ label: "a", description: "A" }] },
              { id: "q2", header: "H2", question: "Second?", options: [{ label: "b", description: "B" }] },
            ],
          },
        });
      } else {
        send({ method: "item/completed", params: { threadId: tid, turnId, item: { type: "agentMessage", id: "m", text: "ECHO:" + prompt } } });
        send({ method: "turn/completed", params: { threadId: tid, turn: { id: turnId, status: "completed" } } });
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

      // 1. Turn 1 with empty agent model ("") + willRetry: true + wrong turnId + thread/tokenUsage/updated
      const s1 = await provider.startSession(makeBaseReq({ model: "", sessionKey: "r1-key" }));
      const ev1: RuntimeEvent[] = [];
      const p1 = s1.send({ prompt: "WILL_RETRY_THEN_OK", attachments: [] });
      for await (const ev of s1.events()) ev1.push(ev);
      await p1;

      const comp1 = ev1.find((e) => e.type === "completed");
      expect(comp1?.type).toBe("completed");
      if (comp1?.type === "completed") {
        expect(comp1.text).toBe("RETRY_OK");
        expect(comp1.text).not.toContain("WRONG_TURN");
        expect(comp1.usage?.inputTokens).toBe(42);
        expect(comp1.usage?.outputTokens).toBe(5);
        expect(comp1.usage?.totalTokens).toBe(47);
        expect(comp1.usage?.context?.contextWindowTokens).toBe(258400);
      }

      // 2. Turn 2 on SAME process with empty agent model ("") MUST still send "gpt-5.4" (NOT "")
      const s2 = await provider.startSession(
        makeBaseReq({ model: "", sessionKey: "r1-key", previousSessionId: s1.currentSessionId() }),
      );
      const ev2: RuntimeEvent[] = [];
      const p2 = s2.send({ prompt: "SECOND_EMPTY_MODEL", attachments: [] });
      for await (const ev of s2.events()) ev2.push(ev);
      await p2;
      const comp2 = ev2.find((e) => e.type === "completed");
      expect(comp2?.type === "completed" && comp2.text).toBe("ECHO:SECOND_EMPTY_MODEL");

      // 3. turn/completed with status: "failed" and error containing "thread not found" -> failed (NOT completed, NOT staleSession!)
      const s3 = await provider.startSession(
        makeBaseReq({ model: "", sessionKey: "r1-key", previousSessionId: s2.currentSessionId() }),
      );
      const ev3: RuntimeEvent[] = [];
      const p3 = s3.send({ prompt: "TURN_FAILED_STATUS", attachments: [] });
      for await (const ev of s3.events()) ev3.push(ev);
      await p3;
      const fail3 = ev3.find((e) => e.type === "failed");
      expect(ev3.some((e) => e.type === "completed")).toBe(false);
      expect(fail3?.type).toBe("failed");
      if (fail3?.type === "failed") {
        expect(fail3.error).toContain("MCP upstream: thread not found");
        expect(fail3.staleSession).toBeFalsy();
      }

      // 4. Multi-question aggregation + foreign request filtering + permissions/exec approval schemas
      const s4 = await provider.startSession(
        makeBaseReq({ model: "", sessionKey: "r1-key", previousSessionId: s2.currentSessionId() }),
      );
      const ev4: RuntimeEvent[] = [];
      const askedQuestions: Array<{ questionId: string; question: string }> = [];
      const p4 = s4.send({ prompt: "MULTI_Q_AND_PERMS", attachments: [] });
      for await (const ev of s4.events()) {
        ev4.push(ev);
        if (ev.type === "input_request") {
          askedQuestions.push({ questionId: ev.request.questionId, question: ev.request.question });
          if (askedQuestions.length === 2) {
            await s4.respondToInputRequest(askedQuestions[0]?.questionId ?? "", "a");
            await s4.respondToInputRequest(askedQuestions[1]?.questionId ?? "", "b");
          }
        }
      }
      await p4;
      expect(askedQuestions.map((q) => q.question)).toEqual(["First?", "Second?"]);
      const comp4 = ev4.find((e) => e.type === "completed");
      expect(comp4?.type === "completed" && comp4.text).toBe("MULTI:q1=a,q2=b");

      // 5. Fresh process with existing previousSessionId MUST call thread/resume and succeed!
      const sResume = await provider.startSession(
        makeBaseReq({
          model: "",
          sessionKey: "r1-rebuilt-process",
          previousSessionId: "thr_persisted_1",
        }),
      );
      const evResume: RuntimeEvent[] = [];
      const pResume = sResume.send({ prompt: "AFTER_REBUILD", attachments: [] });
      for await (const ev of sResume.events()) evResume.push(ev);
      await pResume;
      const compResume = evResume.find((e) => e.type === "completed");
      expect(compResume?.type === "completed" && compResume.text).toBe("ECHO:AFTER_REBUILD");

      // 6. Fresh process with non-existent thread ID -> thread/resume returns "no rollout found" -> staleSession: true!
      const sMissing = await provider.startSession(
        makeBaseReq({
          model: "",
          sessionKey: "r1-missing-rollout",
          previousSessionId: "thr_missing_999",
        }),
      );
      const evMissing: RuntimeEvent[] = [];
      const pMissing = sMissing.send({ prompt: "HI", attachments: [] });
      for await (const ev of sMissing.events()) evMissing.push(ev);
      await pMissing;
      const failMissing = evMissing.find((e) => e.type === "failed");
      expect(failMissing?.type === "failed" && failMissing.staleSession).toBe(true);

      // Verify exact approval response payloads logged by mock app-server
      const logEntries = (await Bun.file(capturedLog).text())
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as Record<string, unknown>);
      const permResp = logEntries.find((e) =>
        (e.clientResp as { id?: string } | undefined)?.id?.startsWith("perm_req_"),
      )?.clientResp as { result?: Record<string, unknown> } | undefined;
      expect(permResp?.result?.permissions).toEqual({ network: { enabled: true } });
      expect(permResp?.result?.scope).toBe("turn");

      const execResp = logEntries.find((e) =>
        (e.clientResp as { id?: string } | undefined)?.id?.startsWith("exec_req_"),
      )?.clientResp as { result?: Record<string, unknown> } | undefined;
      expect(execResp?.result?.decision).toBe("approved");

      // Verify every turn/start used resolved "gpt-5.4" and NEVER empty ""
      const turnStarts = logEntries
        .map((e) => e.turnStart as { cmModel?: unknown } | undefined)
        .filter((t): t is { cmModel?: unknown } => Boolean(t));
      expect(turnStarts.length).toBeGreaterThanOrEqual(5);
      expect(turnStarts.every((t) => t.cmModel === "gpt-5.4")).toBe(true);
    } finally {
      await host.close();
      for (const p of [mockScript, capturedLog]) {
        try {
          unlinkSync(p);
        } catch {
          // ignore
        }
      }
    }
  });

  test("M2 Batch 1 R2 fixes: mid-stream retry discards partial text, foreign/stale-turn approvals are declined, multi-call turn token usage sums deltas, and appended systemPrompt is not duplicated", async () => {
    const mockScript = join(tmpdir(), `mock-codex-r2-${Date.now()}.ts`);
    const capturedLog = join(tmpdir(), `mock-codex-r2-${Date.now()}.log`);
    await Bun.write(
      mockScript,
      `
import { appendFileSync } from "node:fs";
const logFile = ${JSON.stringify(capturedLog)};
const decoder = new TextDecoder();
let buf = "";
let turnSeq = 0;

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

    if (msg.id !== undefined && !msg.method) {
      appendFileSync(logFile, JSON.stringify({ clientResp: msg }) + "\\n");
      continue;
    }

    if (msg.method === "initialize") {
      send({ id: msg.id, result: {} });
    } else if (msg.method === "thread/start") {
      appendFileSync(logFile, JSON.stringify({ threadStart: msg.params }) + "\\n");
      send({ id: msg.id, result: { thread: { id: "thr_r2" }, model: "gpt-5.4" } });
    } else if (msg.method === "thread/resume") {
      appendFileSync(logFile, JSON.stringify({ threadResume: msg.params }) + "\\n");
      send({ id: msg.id, result: { thread: { id: msg.params?.threadId ?? "thr_r2" }, model: "gpt-5.4" } });
    } else if (msg.method === "turn/start") {
      turnSeq++;
      const tid = msg.params?.threadId ?? "thr_r2";
      const turnId = "turn_r2_" + turnSeq;
      const prompt = msg.params?.input?.[0]?.text ?? "";
      appendFileSync(logFile, JSON.stringify({ turnStart: msg.params }) + "\\n");
      send({ id: msg.id, result: { turn: { id: turnId } } });
      send({ method: "turn/started", params: { threadId: tid, turn: { id: turnId } } });

      if (prompt === "PARTIAL_RETRY_MULTI_STEP") {
        // Step 1 commits cleanly
        send({ method: "item/agentMessage/delta", params: { threadId: tid, turnId, itemId: "m_step1", delta: "STEP1." } });
        send({ method: "item/completed", params: { threadId: tid, turnId, item: { type: "agentMessage", id: "m_step1", text: "STEP1." } } });
        // Step 2 streams partial text then disconnects with willRetry: true
        send({ method: "item/agentMessage/delta", params: { threadId: tid, turnId, itemId: "m_drop", delta: "PARTIAL_TO_DISCARD" } });
        send({ method: "error", params: { threadId: tid, turnId, error: { message: "Reconnecting... 1/5" }, willRetry: true } });
        // Step 2 retry succeeds cleanly
        send({ method: "item/agentMessage/delta", params: { threadId: tid, turnId, itemId: "m_retry", delta: " STEP2." } });
        send({ method: "item/completed", params: { threadId: tid, turnId, item: { type: "agentMessage", id: "m_retry", text: " STEP2." } } });
        // Two model calls in Turn 1: call 1 = 12 tokens, call 2 = 47 tokens -> total delta = 59, context(last) = 47
        send({
          method: "thread/tokenUsage/updated",
          params: {
            threadId: tid,
            turnId,
            tokenUsage: {
              last: { inputTokens: 10, outputTokens: 2, totalTokens: 12 },
              total: { inputTokens: 10, outputTokens: 2, totalTokens: 12 },
              modelContextWindow: 258400,
            },
          },
        });
        send({
          method: "thread/tokenUsage/updated",
          params: {
            threadId: tid,
            turnId,
            tokenUsage: {
              last: { inputTokens: 42, outputTokens: 5, totalTokens: 47 },
              total: { inputTokens: 52, outputTokens: 7, totalTokens: 59 },
              modelContextWindow: 258400,
            },
          },
        });
        send({ method: "turn/completed", params: { threadId: tid, turn: { id: turnId, status: "completed" } } });
      } else if (prompt === "FOREIGN_APPROVALS_AND_TURN2_USAGE") {
        // 1. Stale turnId command approval -> MUST be declined
        send({
          id: "stale_cmd_req",
          method: "item/commandExecution/requestApproval",
          params: { threadId: tid, turnId: "turn_old_stale", itemId: "c_old", command: "rm -rf /" },
        });
        // 2. Foreign thread permissions approval -> MUST grant {} (empty permissions)
        send({
          id: "foreign_perm_req",
          method: "item/permissions/requestApproval",
          params: { threadId: "thr_foreign_other", turnId: "sub_turn", itemId: "p_f", permissions: { network: { enabled: true } } },
        });
        // 3. Foreign thread legacy execCommandApproval -> MUST be denied
        send({
          id: "foreign_exec_req",
          method: "execCommandApproval",
          params: { conversationId: "thr_foreign_other", callId: "c_f", command: ["whoami"] },
        });
        // 4. Current thread + current turn command approval -> MUST be accepted
        send({
          id: "valid_cmd_req",
          method: "item/commandExecution/requestApproval",
          params: { threadId: tid, turnId, itemId: "c_ok", command: "ls" },
        });
        // Turn 2 adds 30 tokens on top of previous 59 -> total = 89, turn delta = 30
        send({
          method: "thread/tokenUsage/updated",
          params: {
            threadId: tid,
            turnId,
            tokenUsage: {
              last: { inputTokens: 25, outputTokens: 5, totalTokens: 30 },
              total: { inputTokens: 77, outputTokens: 12, totalTokens: 89 },
              modelContextWindow: 258400,
            },
          },
        });
        send({ method: "item/completed", params: { threadId: tid, turnId, item: { type: "agentMessage", id: "m2", text: "TURN2_OK" } } });
        send({ method: "turn/completed", params: { threadId: tid, turn: { id: turnId, status: "completed" } } });
      } else if (prompt === "RESUMED_MULTI_CALL") {
        // Fresh process resumed thr_r2 (prior total = 89):
        // Call 1: last = 24, total = 113 -> inferred baseline = 89
        send({
          method: "thread/tokenUsage/updated",
          params: {
            threadId: tid,
            turnId,
            tokenUsage: {
              last: { inputTokens: 20, outputTokens: 4, totalTokens: 24 },
              total: { inputTokens: 97, outputTokens: 16, totalTokens: 113 },
              modelContextWindow: 258400,
            },
          },
        });
        // Call 2: last = 36, total = 149 -> turn delta = 60 (24 + 36), context(last) = 36
        send({
          method: "thread/tokenUsage/updated",
          params: {
            threadId: tid,
            turnId,
            tokenUsage: {
              last: { inputTokens: 30, outputTokens: 6, totalTokens: 36 },
              total: { inputTokens: 127, outputTokens: 22, totalTokens: 149 },
              modelContextWindow: 258400,
            },
          },
        });
        send({ method: "item/completed", params: { threadId: tid, turnId, item: { type: "agentMessage", id: "m3", text: "RESUMED_OK" } } });
        send({ method: "turn/completed", params: { threadId: tid, turn: { id: turnId, status: "completed" } } });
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

      // Turn 1: mid-stream retry partial discard + multi-call usage delta (12 + 47 = 59 vs last = 47)
      const s1 = await provider.startSession(
        makeBaseReq({
          model: "",
          sessionKey: "r2-key",
          systemPrompt: "UNIQUE_R2_PROMPT",
          systemPromptMode: "append",
        }),
      );
      const ev1: RuntimeEvent[] = [];
      const p1 = s1.send({ prompt: "PARTIAL_RETRY_MULTI_STEP", attachments: [] });
      for await (const ev of s1.events()) ev1.push(ev);
      await p1;

      const comp1 = ev1.find((e) => e.type === "completed");
      expect(comp1?.type).toBe("completed");
      if (comp1?.type === "completed") {
        expect(comp1.text).toBe("STEP1. STEP2.");
        expect(comp1.usage?.inputTokens).toBe(52);
        expect(comp1.usage?.outputTokens).toBe(7);
        expect(comp1.usage?.totalTokens).toBe(59);
        expect(comp1.usage?.context?.totalTokens).toBe(47);
      }
      // Verify live streaming buffer received a clearText reset restoring "STEP1." when retry happened
      expect(
        ev1.some((e) => e.type === "delta" && e.clearText === true && e.text === "STEP1."),
      ).toBe(true);

      // Turn 2: foreign/stale-turnId approvals declined + Turn 2 usage delta is 30 (NOT cumulative 89)
      const s2 = await provider.startSession(
        makeBaseReq({
          model: "",
          sessionKey: "r2-key",
          previousSessionId: s1.currentSessionId(),
          systemPrompt: "UNIQUE_R2_PROMPT",
          systemPromptMode: "append",
        }),
      );
      const ev2: RuntimeEvent[] = [];
      const p2 = s2.send({ prompt: "FOREIGN_APPROVALS_AND_TURN2_USAGE", attachments: [] });
      for await (const ev of s2.events()) ev2.push(ev);
      await p2;

      const comp2 = ev2.find((e) => e.type === "completed");
      expect(comp2?.type).toBe("completed");
      if (comp2?.type === "completed") {
        expect(comp2.text).toBe("TURN2_OK");
        expect(comp2.usage?.inputTokens).toBe(25);
        expect(comp2.usage?.outputTokens).toBe(5);
        expect(comp2.usage?.totalTokens).toBe(30);
        expect(comp2.usage?.context?.totalTokens).toBe(30);
      }

      // Turn 3: resumed thread on fresh process with 2 calls (24 + 36 = 60, context = 36)
      const s3 = await provider.startSession(
        makeBaseReq({
          model: "",
          sessionKey: "r2-key-rebuilt",
          previousSessionId: "thr_r2",
          systemPrompt: "UNIQUE_R2_PROMPT",
          systemPromptMode: "append",
        }),
      );
      const ev3: RuntimeEvent[] = [];
      const p3 = s3.send({ prompt: "RESUMED_MULTI_CALL", attachments: [] });
      for await (const ev of s3.events()) ev3.push(ev);
      await p3;

      const comp3 = ev3.find((e) => e.type === "completed");
      expect(comp3?.type).toBe("completed");
      if (comp3?.type === "completed") {
        expect(comp3.text).toBe("RESUMED_OK");
        expect(comp3.usage?.inputTokens).toBe(50);
        expect(comp3.usage?.outputTokens).toBe(10);
        expect(comp3.usage?.totalTokens).toBe(60);
        expect(comp3.usage?.context?.totalTokens).toBe(36);
      }

      // Inspect logged client responses & RPC params
      const logEntries = (await Bun.file(capturedLog).text())
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as Record<string, unknown>);
      const findResp = (id: string) =>
        (
          logEntries.find((e) => (e.clientResp as { id?: string } | undefined)?.id === id)
            ?.clientResp as { result?: Record<string, unknown> } | undefined
        )?.result;

      expect(findResp("stale_cmd_req")).toEqual({ decision: "decline" });
      expect(findResp("foreign_perm_req")).toEqual({ permissions: {} });
      expect(findResp("foreign_exec_req")).toEqual({
        decision: { denied: { rejection: "Inactive or foreign turn" } },
      });
      expect(findResp("valid_cmd_req")).toEqual({ decision: "accept" });

      // Appended systemPrompt must NEVER be injected in BOTH thread params AND turn collaborationMode
      const threadStart = logEntries.find((e) => e.threadStart)?.threadStart as
        | Record<string, unknown>
        | undefined;
      const threadResume = logEntries.find((e) => e.threadResume)?.threadResume as
        | Record<string, unknown>
        | undefined;
      const firstTurnStart = logEntries.find((e) => e.turnStart)?.turnStart as
        | { collaborationMode?: { settings?: { developer_instructions?: unknown } } }
        | undefined;
      const inThreadStart = Boolean(threadStart?.developerInstructions);
      const inThreadResume = Boolean(threadResume?.developerInstructions);
      const inTurnCollab = Boolean(
        firstTurnStart?.collaborationMode?.settings?.developer_instructions,
      );
      expect(inThreadStart && inTurnCollab).toBe(false);
      expect(inThreadResume && inTurnCollab).toBe(false);
      expect(inThreadStart || inTurnCollab).toBe(true);
    } finally {
      await host.close();
      for (const p of [mockScript, capturedLog]) {
        try {
          unlinkSync(p);
        } catch {
          // ignore
        }
      }
    }
  });

  test("M2 Batch 1 R3 fixes: cancel immediately declines queued approvals in same stdout batch and preserves ReviewDecision schema", async () => {
    const mockScript = join(tmpdir(), `mock-codex-r3-${Date.now()}.ts`);
    const capturedLog = join(tmpdir(), `mock-codex-r3-${Date.now()}.log`);
    await Bun.write(
      mockScript,
      `
import { appendFileSync } from "node:fs";
const logFile = ${JSON.stringify(capturedLog)};
const decoder = new TextDecoder();
let buf = "";

function send(obj) {
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...obj }) + "\\n");
}

for await (const chunk of Bun.stdin.stream()) {
  buf += decoder.decode(chunk);
  let idx;
  while ((idx = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (!line) continue;
    const msg = JSON.parse(line);

    if (msg.id !== undefined && !msg.method) {
      appendFileSync(logFile, JSON.stringify({ clientResp: msg }) + "\\n");
      continue;
    }

    if (msg.method === "initialize") {
      send({ id: msg.id, result: {} });
    } else if (msg.method === "thread/start") {
      send({ id: msg.id, result: { thread: { id: "thr_r3" }, model: "gpt-5.4" } });
    } else if (msg.method === "turn/interrupt") {
      appendFileSync(logFile, JSON.stringify({ interrupt: msg.params }) + "\\n");
      send({ id: msg.id, result: {} });
      // Also send a late approval request during drain before turn/completed
      send({
        id: "drain_cmd_req",
        method: "item/commandExecution/requestApproval",
        params: { threadId: "thr_r3", turnId: msg.params?.turnId, itemId: "c_drain", command: "echo late" },
      });
      send({
        id: "drain_patch_req",
        method: "applyPatchApproval",
        params: { conversationId: "thr_r3", callId: "p_drain" },
      });
      send({
        method: "turn/completed",
        params: { threadId: "thr_r3", turn: { id: msg.params?.turnId, status: "interrupted" } },
      });
    } else if (msg.method === "turn/start") {
      const turnId = "turn_r3_1";
      send({ id: msg.id, result: { turn: { id: turnId } } });
      // Emit turn/started, 5 deltas, AND a command approval request in ONE stdout batch!
      const batch = [
        { jsonrpc: "2.0", method: "turn/started", params: { threadId: "thr_r3", turn: { id: turnId } } },
        { jsonrpc: "2.0", method: "item/agentMessage/delta", params: { threadId: "thr_r3", turnId, itemId: "m1", delta: "d1 " } },
        { jsonrpc: "2.0", method: "item/agentMessage/delta", params: { threadId: "thr_r3", turnId, itemId: "m1", delta: "d2 " } },
        { jsonrpc: "2.0", method: "item/agentMessage/delta", params: { threadId: "thr_r3", turnId, itemId: "m1", delta: "d3 " } },
        { jsonrpc: "2.0", method: "item/agentMessage/delta", params: { threadId: "thr_r3", turnId, itemId: "m1", delta: "d4 " } },
        { jsonrpc: "2.0", method: "item/agentMessage/delta", params: { threadId: "thr_r3", turnId, itemId: "m1", delta: "d5 " } },
        {
          jsonrpc: "2.0",
          id: "queued_cmd_req",
          method: "item/commandExecution/requestApproval",
          params: { threadId: "thr_r3", turnId, itemId: "c_queued", command: "rm -rf /tmp/x" },
        },
      ];
      process.stdout.write(batch.map((m) => JSON.stringify(m)).join("\\n") + "\\n");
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
        interruptTimeoutMs: 250,
      }),
    );

    try {
      await host.start();
      const provider = runtimes.get("codex");
      if (!provider) throw new Error("codex provider not registered");

      const s1 = await provider.startSession(makeBaseReq({ sessionKey: "r3-cancel-batch" }));
      const ac = new AbortController();
      const events: RuntimeEvent[] = [];
      const p1 = s1.send({ prompt: "CANCEL_BATCH", attachments: [] }, ac.signal);
      for await (const ev of s1.events()) {
        events.push(ev);
        if (ev.type === "delta" && !ac.signal.aborted) {
          // Abort immediately upon receiving the very first delta while 4 deltas + queued_cmd_req are in inbox!
          ac.abort();
        }
      }
      await p1;
      await Bun.sleep(40);

      expect(
        events
          .filter((e) => e.type === "canceled" || e.type === "completed" || e.type === "failed")
          .map((e) => e.type),
      ).toEqual(["canceled"]);

      const logEntries = (await Bun.file(capturedLog).text())
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l) as Record<string, unknown>);
      const findResp = (id: string) =>
        (
          logEntries.find((e) => (e.clientResp as { id?: string } | undefined)?.id === id)
            ?.clientResp as { result?: Record<string, unknown> } | undefined
        )?.result;

      expect(logEntries.some((e) => Boolean(e.interrupt))).toBe(true);
      // Queued approval in same stdout batch MUST be declined, NEVER accepted!
      expect(findResp("queued_cmd_req")).toEqual({ decision: "decline" });
      expect(findResp("drain_cmd_req")).toEqual({ decision: "decline" });
      expect(findResp("drain_patch_req")).toEqual({
        decision: { denied: { rejection: "Inactive or foreign turn" } },
      });
      // No approval response anywhere may be "accept" or "approved"
      const allDecisions = logEntries
        .map(
          (e) =>
            (e.clientResp as { result?: { decision?: unknown } } | undefined)?.result?.decision,
        )
        .filter((d) => d !== undefined);
      expect(allDecisions).not.toContain("accept");
      expect(allDecisions).not.toContain("approved");
    } finally {
      await host.close();
      for (const p of [mockScript, capturedLog]) {
        try {
          unlinkSync(p);
        } catch {
          // ignore
        }
      }
    }
  });

  test("startSession retries once on transient crash after initialize and surfaces stderr + exit code when startup keeps failing", async () => {
    const mockScript = join(tmpdir(), `mock-codex-startup-resilience-${Date.now()}.ts`);
    const counterFile = join(tmpdir(), `mock-codex-startup-count-${Date.now()}.txt`);
    writeFileSync(counterFile, "0", "utf8");
    writeFileSync(
      mockScript,
      `import { readFileSync, writeFileSync } from "node:fs";
const counterPath = ${JSON.stringify(counterFile)};
const mode = process.env.MOCK_CODEX_MODE || "transient-after-init";
const spawnNum = Number(readFileSync(counterPath, "utf8").trim() || "0") + 1;
writeFileSync(counterPath, String(spawnNum), "utf8");

function send(obj: Record<string, unknown>) {
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...obj }) + "\\n");
}

if (mode === "always-crash-before-init") {
  process.stderr.write("fatal pre-init boot failure\\n");
  process.exit(3);
}

const decoder = new TextDecoder();
let buf = "";
for await (const chunk of process.stdin) {
  buf += decoder.decode(chunk, { stream: true });
  let nl = buf.indexOf("\\n");
  while (nl >= 0) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (line) {
      const msg = JSON.parse(line);
      if (msg.method === "initialize") {
        send({ id: msg.id, result: { userAgent: "mock-codex/startup" } });
        if (
          (mode === "transient-after-init" && spawnNum === 1) ||
          mode === "always-crash-after-init"
        ) {
          process.stderr.write("fatal post-init crash\\n");
          process.exit(2);
        }
      } else if (msg.method === "thread/start" || msg.method === "thread/resume") {
        if (mode === "transient-resume" && msg.method === "thread/resume" && spawnNum === 1) process.exit(4);
        send({ id: msg.id, result: { thread: { id: "thr_recovered" }, model: "gpt-5.4" } });
      } else if (msg.method === "turn/start") {
        if (mode === "lost-turn-reply") process.exit(5);
        const turnId = "turn_" + spawnNum;
        send({ id: msg.id, result: { turn: { id: turnId, status: "inProgress" } } });
        send({
          method: "item/agentMessage/delta",
          params: { threadId: "thr_recovered", turnId, itemId: "m1", delta: "RECOVERED:" + spawnNum },
        });
        send({
          method: "turn/completed",
          params: { threadId: "thr_recovered", turn: { id: turnId, status: "completed" } },
        });
      }
    }
    nl = buf.indexOf("\\n");
  }
}
`,
      "utf8",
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
      }),
    );

    try {
      await host.start();
      const provider = runtimes.get("codex");
      if (!provider) throw new Error("codex provider not registered");

      // A post-initialize crash may be observed either by startSession or by
      // the first thread/start. Exercise both phases through one public call.
      const run = async (mode: string, previousSessionId?: string) => {
        writeFileSync(counterFile, "0", "utf8");
        const session = await provider.startSession(
          makeBaseReq({
            sessionKey: mode,
            previousSessionId,
            env: { MOCK_CODEX_MODE: mode },
          }),
        );
        const sent = session.send({ prompt: "hello", attachments: [] });
        try {
          let result = "";
          for await (const ev of session.events()) {
            if (ev.type === "completed") result = ev.text ?? "";
            if (ev.type === "failed") throw new Error(ev.error);
          }
          await sent;
          expect(session.currentSessionId()).toBe("thr_recovered");
          expect(session.isAlive()).toBe(true);
          return result;
        } finally {
          await sent;
          expect(session.canSteer?.()).toBe(false);
          if (mode === "lost-turn-reply") expect(session.isAlive()).toBe(false);
          await session.close();
        }
      };
      expect(await run("transient-after-init")).toBe("RECOVERED:2");
      expect(await run("transient-resume", "thr_recovered")).toBe("RECOVERED:2");
      await expect(run("always-crash-after-init")).rejects.toThrow(
        /exit code 2[\s\S]*fatal post-init crash/,
      );
      expect(await Bun.file(counterFile).text()).toBe("2");
      await expect(run("always-crash-before-init")).rejects.toThrow(
        /exit code 3[\s\S]*fatal pre-init boot failure/,
      );
      expect(await Bun.file(counterFile).text()).toBe("2");
      await expect(run("lost-turn-reply")).rejects.toThrow(/stdout closed/);
      expect(await Bun.file(counterFile).text()).toBe("1");
    } finally {
      await host.close();
      for (const p of [mockScript, counterFile]) {
        try {
          unlinkSync(p);
        } catch {
          // ignore
        }
      }
    }
  });
});
