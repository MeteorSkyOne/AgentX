import { describe, expect, test } from "bun:test";
import { unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentRuntimeProvider, RuntimeEvent, StartSessionRequest } from "@agentx/plugin-sdk";
import { createTestHost } from "@agentx/plugin-sdk/testing";
import { parseCodexGoalPrompt } from "../src/goal.ts";
import { createCodexRuntimePlugin } from "../src/index.ts";

const baseReq: StartSessionRequest = {
  agentId: "agt_codex",
  workspacePath: tmpdir(),
  model: "gpt-5",
  effort: "",
  systemPrompt: "",
  systemPromptMode: "append",
  permissionMode: "acceptEdits",
  fastMode: false,
  yoloMode: false,
  env: {},
  sessionKey: "channel:chn_goal:agt_codex",
  runtimeConfig: {},
};

describe("plugins/runtime-codex /goal and soft interrupt parity", () => {
  test("parseCodexGoalPrompt parses set, clear, and ignores non-goal prompts", () => {
    expect(parseCodexGoalPrompt("/goal ship v2 parity")).toEqual({
      kind: "set",
      objective: "ship v2 parity",
    });
    expect(parseCodexGoalPrompt("  /GOAL   CLEAR  ")).toEqual({ kind: "clear" });
    expect(parseCodexGoalPrompt("/goal")).toBeNull();
    expect(parseCodexGoalPrompt("plain prompt")).toBeNull();
  });

  test("executes multi-turn /goal loop, /goal clear, and soft interrupt without recycling", async () => {
    const mockScript = join(tmpdir(), `mock-codex-goal-${Date.now()}.ts`);
    await Bun.write(
      mockScript,
      `
const decoder = new TextDecoder();
let buf = "";
let clearCount = 0;
let slowTimer = null;
for await (const chunk of Bun.stdin.stream()) {
  buf += decoder.decode(chunk);
  let idx;
  while ((idx = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.method === "initialize") {
      console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }));
    } else if (msg.method === "thread/start") {
      console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: "thr_goal_1" }, model: "gpt-5" } }));
    } else if (msg.method === "thread/goal/set") {
      const objective = msg.params?.objective ?? "";
      console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { goal: { objective, status: "active" } } }));
    } else if (msg.method === "thread/goal/clear") {
      clearCount++;
      console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { cleared: true, clearCount } }));
    } else if (msg.method === "turn/start") {
      const prompt = msg.params?.input?.[0]?.text ?? "";
      if (prompt.includes("MULTI_TURN_GOAL")) {
        console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: "turn_g1" } } }));
        console.log(JSON.stringify({ jsonrpc: "2.0", method: "item/agentMessage/delta", params: { threadId: "thr_goal_1", turnId: "turn_g1", itemId: "m1", delta: "Step one done." } }));
        console.log(JSON.stringify({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: "thr_goal_1", turn: { id: "turn_g1", status: "completed", tokenUsage: { last: { inputTokens: 100, outputTokens: 20, totalTokens: 120 } } } } }));
        setTimeout(() => {
          console.log(JSON.stringify({ jsonrpc: "2.0", method: "turn/started", params: { threadId: "thr_goal_1", turn: { id: "turn_g2" } } }));
          console.log(JSON.stringify({ jsonrpc: "2.0", method: "item/agentMessage/delta", params: { threadId: "thr_goal_1", turnId: "turn_g2", itemId: "m2", delta: "Step two done." } }));
          console.log(JSON.stringify({ jsonrpc: "2.0", method: "thread/goal/updated", params: { threadId: "thr_goal_1", goal: { objective: prompt, status: "complete" } } }));
          console.log(JSON.stringify({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: "thr_goal_1", turn: { id: "turn_g2", status: "completed", tokenUsage: { last: { inputTokens: 150, outputTokens: 30, totalTokens: 180 } } } } }));
        }, 25);
      } else if (prompt.includes("CANCEL_GOAL")) {
        console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: "goal_cancel" } } }));
        console.log(JSON.stringify({ jsonrpc: "2.0", id: "approval", method: "item/commandExecution/requestApproval", params: { threadId: "thr_goal_1", turnId: "goal_cancel" } }));
      } else if (prompt.includes("SOFT_CANCEL_TURN")) {
        console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: "turn_soft" } } }));
        console.log(JSON.stringify({ jsonrpc: "2.0", method: "item/agentMessage/delta", params: { threadId: "thr_goal_1", turnId: "turn_soft", itemId: "ms", delta: "working" } }));
        slowTimer = setTimeout(() => {
          console.log(JSON.stringify({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: "thr_goal_1", turn: { id: "turn_soft", status: "completed" } } }));
        }, 500);
      }
    } else if (msg.id === "approval" && msg.result?.decision) {
      console.log(JSON.stringify({ jsonrpc: "2.0", method: "item/agentMessage/delta", params: { threadId: "thr_goal_1", turnId: "goal_cancel", itemId: "approval_result", delta: "approval handled" } }));
    } else if (msg.method === "turn/interrupt") {
      if (slowTimer) {
        clearTimeout(slowTimer);
        slowTimer = null;
      }
      console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }));
      console.log(JSON.stringify({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: "thr_goal_1", turn: { id: msg.params?.turnId, status: "interrupted" } } }));
    }
  }
}
`,
    );

    const host = createTestHost();
    const runtimes = new Map<string, AgentRuntimeProvider>();
    host.engine.provideHostService("runtimes", {
      register: (p) => {
        runtimes.set(p.kind, p);
        return () => {
          runtimes.delete(p.kind);
        };
      },
      get: (k) => runtimes.get(k),
      list: () => [],
    });
    host.register(
      createCodexRuntimePlugin({
        command: process.execPath,
        prefixArgs: ["run", mockScript],
        goalContinuationGraceMs: 500,
      }),
    );

    try {
      await host.start();
      const rt = runtimes.get("codex");
      if (!rt) throw new Error("missing codex runtime");

      // 1. Multi-turn /goal
      const s1 = await rt.startSession(baseReq);
      const ev1: RuntimeEvent[] = [];
      const send1 = s1.send({ prompt: "/goal MULTI_TURN_GOAL", attachments: [] });
      for await (const ev of s1.events()) ev1.push(ev);
      await send1;
      const done1 = ev1.find((e) => e.type === "completed");
      expect(done1?.type).toBe("completed");
      if (done1?.type === "completed") {
        expect(done1.text).toContain("Step one done.");
        expect(done1.text).toContain("Step two done.");
        expect(done1.usage?.totalTokens).toBe(300);
        expect(done1.goal?.status).toBe("complete");
      }

      // 2. /goal clear
      const s2 = await rt.startSession({
        ...baseReq,
        previousSessionId: s1.currentSessionId(),
      });
      const ev2: RuntimeEvent[] = [];
      const send2 = s2.send({ prompt: "/goal clear", attachments: [] });
      for await (const ev of s2.events()) ev2.push(ev);
      await send2;
      const done2 = ev2.find((e) => e.type === "completed");
      expect(done2?.type === "completed" && done2.text).toBe("Goal cleared.");

      // 3. Soft interrupt confirms turn/completed boundary without killing process
      const s3 = await rt.startSession({
        ...baseReq,
        previousSessionId: s1.currentSessionId(),
      });
      const ev3: RuntimeEvent[] = [];
      const send3 = s3.send({ prompt: "SOFT_CANCEL_TURN", attachments: [] });
      for await (const ev of s3.events()) {
        ev3.push(ev);
        if (ev.type === "delta") {
          await s3.interrupt?.();
        }
      }
      await send3;
      expect(ev3.some((e) => e.type === "canceled")).toBe(true);
      expect(s3.isAlive()).toBe(true);

      // A caller abort after a goal RPC response must not trigger a transport retry.
      const s4 = await rt.startSession({ ...baseReq, previousSessionId: s3.currentSessionId() });
      const abort = new AbortController();
      const send4 = s4.send({ prompt: "/goal CANCEL_GOAL", attachments: [] }, abort.signal);
      const events: RuntimeEvent[] = [];
      for await (const ev of s4.events()) {
        events.push(ev);
        if (ev.type === "delta" && ev.text === "approval handled") {
          expect(s4.canSteer?.()).toBe(true);
          abort.abort();
        }
      }
      await send4;
      expect(events.at(-1)?.type).toBe("canceled");
      expect(s4.isAlive()).toBe(true);
      await s4.close();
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
