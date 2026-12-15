import { describe, expect, test } from "bun:test";
import { unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentRuntimeProvider, RuntimeEvent, StartSessionRequest } from "@agentx/plugin-sdk";
import { createTestHost } from "@agentx/plugin-sdk/testing";
import { createClaudeRuntimePlugin } from "../src/index.ts";
import { buildClaudeArgs } from "../src/protocol.ts";

const baseReq: StartSessionRequest = {
  agentId: "agt_claude",
  workspacePath: tmpdir(),
  model: "claude-sonnet-4-6",
  effort: "high",
  systemPrompt: "",
  systemPromptMode: "append",
  permissionMode: "acceptEdits",
  fastMode: false,
  yoloMode: false,
  env: {},
  sessionKey: "channel:chn_parity:agt_claude",
  runtimeConfig: {},
};

describe("plugins/runtime-claude v1 slash-command parity", () => {
  test("buildClaudeArgs gives permissionMode=plan precedence over yoloMode=true", () => {
    const args = buildClaudeArgs({
      ...baseReq,
      yoloMode: true,
      permissionMode: "plan",
    });
    const modeIdx = args.indexOf("--permission-mode");
    expect(modeIdx).toBeGreaterThanOrEqual(0);
    expect(args[modeIdx + 1]).toBe("plan");
    expect(args).not.toContain("bypassPermissions");
  });

  test("extracts turn usage.context, supports live getContextUsage, auto-denies ExitPlanMode in plan mode, and handles soft interrupt", async () => {
    const mockScript = join(tmpdir(), `mock-claude-parity-${Date.now()}.ts`);
    await Bun.write(
      mockScript,
      `
const decoder = new TextDecoder();
let buf = "";
let slowTimer = null;
for await (const chunk of Bun.stdin.stream()) {
  buf += decoder.decode(chunk);
  let idx;
  while ((idx = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.type === "user") {
      const text = msg.message?.content ?? "";
      if (text.includes("WITH_CONTEXT")) {
        console.log(JSON.stringify({
          type: "assistant",
          session_id: "claude_sess_real_42",
          message: {
            model: "claude-sonnet-4-6",
            usage: { input_tokens: 12000, cache_creation_input_tokens: 3000, cache_read_input_tokens: 5000, output_tokens: 500 },
            content: [{ type: "text", text: "Context reply" }]
          }
        }));
        console.log(JSON.stringify({
          type: "result",
          subtype: "success",
          session_id: "claude_sess_real_42",
          result: "Context reply",
          usage: { input_tokens: 12000, output_tokens: 500 },
          modelUsage: { "claude-sonnet-4-6": { contextWindow: 200000 } }
        }));
      } else if (text.includes("PLAN_EXIT")) {
        console.log(JSON.stringify({
          type: "control_request",
          session_id: "claude_sess_plan_1",
          request_id: "ctrl_exit_plan",
          request: { subtype: "can_use_tool", tool_name: "ExitPlanMode", input: {} }
        }));
      } else if (text.includes("SOFT_INTERRUPT")) {
        console.log(JSON.stringify({
          type: "assistant",
          session_id: "claude_sess_real_42",
          message: { content: [{ type: "text", text: "working..." }] }
        }));
        slowTimer = setTimeout(() => {
          console.log(JSON.stringify({ type: "result", subtype: "success", result: "finished late" }));
          slowTimer = null;
        }, 500);
      }
    } else if (msg.type === "control_request" && msg.request?.subtype === "get_context_usage") {
      console.log(JSON.stringify({
        type: "control_response",
        response: {
          subtype: "success",
          request_id: msg.request_id,
          response: {
            totalTokens: 25000,
            rawMaxTokens: 200000,
            percentage: 12.5,
            model: "claude-sonnet-4-6"
          }
        }
      }));
    } else if (msg.type === "control_request" && msg.request?.subtype === "interrupt") {
      if (slowTimer) {
        clearTimeout(slowTimer);
        slowTimer = null;
      }
      console.log(JSON.stringify({ type: "result", subtype: "error", is_error: true, result: "Interrupted" }));
    } else if (msg.type === "control_response" && msg.response?.request_id === "ctrl_exit_plan") {
      const behavior = msg.response?.response?.behavior ?? "unknown";
      console.log(JSON.stringify({ type: "result", subtype: "success", result: "EXIT_PLAN=" + behavior }));
    }
  }
}
`,
    );

    const host = createTestHost();
    const runtimes = new Map<string, AgentRuntimeProvider>();
    host.engine.provideHostService("runtimes", {
      register(provider) {
        runtimes.set(provider.kind, provider);
        return () => {
          runtimes.delete(provider.kind);
        };
      },
      get: (kind) => runtimes.get(kind),
      list: () => [],
    });
    host.register(
      createClaudeRuntimePlugin({
        command: process.execPath,
        prefixArgs: ["run", mockScript],
      }),
    );

    try {
      await host.start();
      const rt = runtimes.get("claude");
      if (!rt) throw new Error("missing claude runtime");

      // 1. Before any real session ID exists, getContextUsage returns null (caller falls back to /context)
      const s0 = await rt.startSession(baseReq);
      expect(await s0.getContextUsage?.()).toBeNull();
      await s0.close();

      // 2. Normal turn extracts usage.context from assistant message.usage + result modelUsage
      const s1 = await rt.startSession(baseReq);
      const send1 = s1.send({ prompt: "WITH_CONTEXT", attachments: [] });
      const ev1: RuntimeEvent[] = [];
      for await (const ev of s1.events()) ev1.push(ev);
      await send1;
      const done1 = ev1.find((e) => e.type === "completed");
      expect(done1?.type).toBe("completed");
      if (done1?.type === "completed") {
        expect(done1.usage?.context?.totalTokens).toBe(20_000);
        expect(done1.usage?.context?.contextWindowTokens).toBe(200_000);
        expect(done1.usage?.context?.usedPercent).toBe(10);
        expect(done1.usage?.context?.model).toBe("claude-sonnet-4-6");
      }

      // 3. Now that real session ID is known, getContextUsage sends control_request and parses response
      const s2 = await rt.startSession({
        ...baseReq,
        previousSessionId: s1.currentSessionId(),
      });
      const liveUsage = await s2.getContextUsage?.(AbortSignal.timeout(2_000));
      expect(liveUsage?.totalTokens).toBe(25_000);
      expect(liveUsage?.contextWindowTokens).toBe(200_000);
      expect(liveUsage?.usedPercent).toBe(12.5);
      expect(liveUsage?.source).toBe("claude_get_context_usage");
      await s2.close();

      // 4. Soft interrupt() (without aborting send's signal) terminates the turn as canceled
      const s3 = await rt.startSession({
        ...baseReq,
        previousSessionId: s1.currentSessionId(),
      });
      const ev3: RuntimeEvent[] = [];
      const send3 = s3.send({ prompt: "SOFT_INTERRUPT", attachments: [] });
      for await (const ev of s3.events()) {
        ev3.push(ev);
        if (ev.type === "delta") {
          await s3.interrupt?.();
        }
      }
      await send3;
      expect(ev3.some((e) => e.type === "canceled")).toBe(true);
      expect(ev3.some((e) => e.type === "failed")).toBe(false);

      // 5. Plan mode auto-denies ExitPlanMode control_request without emitting input_request
      const sPlan = await rt.startSession({
        ...baseReq,
        sessionKey: "channel:chn_parity_plan:agt_claude",
        permissionMode: "plan",
        yoloMode: true,
      });
      const evPlan: RuntimeEvent[] = [];
      const sendPlan = sPlan.send({ prompt: "PLAN_EXIT", attachments: [] });
      for await (const ev of sPlan.events()) evPlan.push(ev);
      await sendPlan;
      expect(evPlan.some((e) => e.type === "input_request")).toBe(false);
      const donePlan = evPlan.find((e) => e.type === "completed");
      expect(donePlan?.type === "completed" && donePlan.text).toBe("EXIT_PLAN=deny");

      // 6. Soft interrupt BEFORE send() (e.g. /cancel during preparing) emits canceled immediately
      const sPre = await rt.startSession({
        ...baseReq,
        previousSessionId: s1.currentSessionId(),
      });
      await sPre.interrupt?.();
      const evPre: RuntimeEvent[] = [];
      const sendPre = sPre.send({ prompt: "WITH_CONTEXT", attachments: [] });
      for await (const ev of sPre.events()) evPre.push(ev);
      await sendPre;
      expect(evPre).toEqual([{ type: "canceled" }]);

      // 7. Soft interrupt immediately after send() while turn is queued behind an active turn
      //    does not disrupt turn A and cancels turn B before consumeTurnStream wipes state
      const sHolder = await rt.startSession({
        ...baseReq,
        previousSessionId: s1.currentSessionId(),
      });
      const sQueued = await rt.startSession({
        ...baseReq,
        previousSessionId: s1.currentSessionId(),
      });
      const evHolder: RuntimeEvent[] = [];
      const evQueued: RuntimeEvent[] = [];
      const sendHolder = sHolder.send({ prompt: "SOFT_INTERRUPT", attachments: [] });
      const sendQueued = sQueued.send({ prompt: "WITH_CONTEXT", attachments: [] });
      // Interrupt sQueued synchronously while it is still waiting on acquireTurn / stdin.flush
      const interruptQueued = sQueued.interrupt?.();
      const [_, __] = await Promise.all([
        (async () => {
          for await (const ev of sHolder.events()) evHolder.push(ev);
          await sendHolder;
        })(),
        (async () => {
          for await (const ev of sQueued.events()) evQueued.push(ev);
          await sendQueued;
        })(),
        interruptQueued,
      ]);
      expect(evHolder.some((e) => e.type === "completed")).toBe(true);
      expect(evQueued).toEqual([{ type: "canceled" }]);

      // 8. Soft interrupt synchronously right after send() on an idle process (before consumeTurnStream)
      const sRace = await rt.startSession({
        ...baseReq,
        previousSessionId: s1.currentSessionId(),
      });
      const evRace: RuntimeEvent[] = [];
      const sendRace = sRace.send({ prompt: "SOFT_INTERRUPT", attachments: [] });
      await sRace.interrupt?.();
      for await (const ev of sRace.events()) evRace.push(ev);
      await sendRace;
      expect(evRace.some((e) => e.type === "canceled")).toBe(true);
      expect(evRace.some((e) => e.type === "completed" || e.type === "failed")).toBe(false);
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
