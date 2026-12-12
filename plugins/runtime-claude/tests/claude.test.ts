import { describe, expect, test } from "bun:test";
import { unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentRuntimeProvider, RuntimeEvent, StartSessionRequest } from "@agentx/plugin-sdk";
import { createTestHost } from "@agentx/plugin-sdk/testing";
import { createClaudeRuntimePlugin } from "../src/index.ts";
import { buildClaudeArgs, parseClaudeStreamLine } from "../src/protocol.ts";

const baseReq: StartSessionRequest = {
  agentId: "agt_claude",
  workspacePath: tmpdir(),
  model: "claude-sonnet-4-6",
  effort: "high",
  systemPrompt: "Be concise.",
  systemPromptMode: "append",
  permissionMode: "acceptEdits",
  fastMode: false,
  yoloMode: false,
  env: {},
  sessionKey: "channel:chn_1:agt_claude",
  runtimeConfig: {},
};

describe("plugins/runtime-claude (TDD)", () => {
  test("buildClaudeArgs constructs expected persistent stream-json CLI flags", () => {
    const args = buildClaudeArgs(baseReq, { permissionMode: "acceptEdits" });
    expect(args).toContain("--print");
    expect(args).toContain("--output-format");
    expect(args).toContain("stream-json");
    expect(args).toContain("--input-format");
    expect(args).toContain("--permission-prompt-tool");
    expect(args).toContain("stdio");
    expect(args).toContain("--model");
    expect(args).toContain("claude-sonnet-4-6");
    expect(args).toContain("--effort");
    expect(args).toContain("high");
    expect(args).toContain("--append-system-prompt");

    const yoloReplace = buildClaudeArgs(
      {
        ...baseReq,
        yoloMode: true,
        fastMode: true,
        systemPromptMode: "replace",
        previousSessionId: "sess_real_123",
      },
      {},
    );
    expect(yoloReplace).toContain("bypassPermissions");
    expect(yoloReplace).toContain("--settings");
    expect(yoloReplace).toContain("--system-prompt");
    expect(yoloReplace).toContain("--resume");
    expect(yoloReplace).toContain("sess_real_123");
    expect(yoloReplace).not.toContain("--model"); // fastMode omits --model
  });

  test("parseClaudeStreamLine maps init, assistant text/thinking/tool, control_request, and result", () => {
    const init = parseClaudeStreamLine(
      JSON.stringify({ type: "system", subtype: "init", session_id: "sid_99" }),
    );
    expect(init?.sessionId).toBe("sid_99");

    const assistant = parseClaudeStreamLine(
      JSON.stringify({
        type: "assistant",
        message: {
          content: [
            { type: "thinking", thinking: "pondering" },
            { type: "text", text: "Hello!" },
            { type: "tool_use", id: "tu_1", name: "Bash", input: { command: "ls" } },
          ],
        },
      }),
    );
    expect(assistant?.event?.type).toBe("delta");
    if (assistant?.event?.type === "delta") {
      expect(assistant.event.text).toBe("Hello!");
      expect(assistant.event.thinking).toBe("pondering");
      expect(assistant.event.process?.[0]?.toolName).toBe("Bash");
    }

    const ctrl = parseClaudeStreamLine(
      JSON.stringify({
        type: "control_request",
        request_id: "req_42",
        request: {
          subtype: "can_use_tool",
          tool_name: "Bash",
          input: { command: "rm -rf /tmp/foo" },
        },
      }),
    );
    expect(ctrl?.event?.type).toBe("input_request");
    expect(ctrl?.controlRequestId).toBe("req_42");

    const done = parseClaudeStreamLine(
      JSON.stringify({
        type: "result",
        subtype: "success",
        result: "All done",
        total_cost_usd: 0.012,
        usage: { input_tokens: 100, output_tokens: 50 },
      }),
    );
    expect(done?.event?.type).toBe("completed");
    if (done?.event?.type === "completed") {
      expect(done.event.text).toBe("All done");
      expect(done.event.usage?.totalCostUsd).toBe(0.012);
    }
  });

  test("runs persistent multi-turn stream-json session, handles control_response, and cleans up on plugin stop", async () => {
    const mockScript = join(tmpdir(), `mock-claude-${Date.now()}.ts`);
    await Bun.write(
      mockScript,
      `
const decoder = new TextDecoder();
let buf = "";
console.log(JSON.stringify({ type: "system", subtype: "init", session_id: "claude_real_1" }));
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
      if (text.includes("NEED_PERMISSION")) {
        console.log(JSON.stringify({
          type: "control_request",
          request_id: "ctrl_1",
          request: { subtype: "can_use_tool", tool_name: "Bash", input: { command: "echo hi" } }
        }));
      } else {
        console.log(JSON.stringify({
          type: "assistant",
          message: { content: [{ type: "text", text: "PID=" + process.pid + " ECHO=" + text }] }
        }));
        console.log(JSON.stringify({ type: "result", subtype: "success", result: "PID=" + process.pid + " ECHO=" + text }));
      }
    } else if (msg.type === "control_response") {
      const behavior = msg.response?.response?.behavior ?? "deny";
      console.log(JSON.stringify({ type: "result", subtype: "success", result: "CONTROL=" + behavior }));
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
      list: () =>
        Array.from(runtimes.values()).map((r) => ({ kind: r.kind, displayName: r.displayName })),
    });

    host.register(
      createClaudeRuntimePlugin({
        command: process.execPath,
        prefixArgs: ["run", mockScript],
      }),
    );

    try {
      const startRes = await host.start();
      expect(startRes.failed).toEqual([]);
      const rt = runtimes.get("claude");
      if (!rt) throw new Error("claude runtime not registered");

      // Turn 1
      const s1 = await rt.startSession(baseReq);
      const send1 = s1.send({ prompt: "turn-one", attachments: [] });
      const ev1: RuntimeEvent[] = [];
      for await (const ev of s1.events()) ev1.push(ev);
      await send1;
      const done1 = ev1.find((e) => e.type === "completed");
      expect(done1?.type === "completed" && done1.text).toContain("ECHO=turn-one");
      const pid1 = done1?.type === "completed" ? done1.text?.match(/PID=(\d+)/)?.[1] : undefined;
      expect(pid1).toBeDefined();
      expect(s1.currentSessionId()).toBe("claude_real_1");

      // Turn 2 with same sessionKey & signature reuses the exact same persistent process PID!
      const s2 = await rt.startSession(baseReq);
      const send2 = s2.send({ prompt: "turn-two", attachments: [] });
      const ev2: RuntimeEvent[] = [];
      for await (const ev of s2.events()) ev2.push(ev);
      await send2;
      const done2 = ev2.find((e) => e.type === "completed");
      const pid2 = done2?.type === "completed" ? done2.text?.match(/PID=(\d+)/)?.[1] : undefined;
      expect(pid2).toBe(pid1);

      // Turn 3 interactive control_request -> control_response
      const s3 = await rt.startSession(baseReq);
      const send3 = s3.send({ prompt: "NEED_PERMISSION", attachments: [] });
      const ev3: RuntimeEvent[] = [];
      for await (const ev of s3.events()) {
        ev3.push(ev);
        if (ev.type === "input_request") {
          await s3.respondToInputRequest(ev.request.questionId, "allow");
        }
      }
      await send3;
      const done3 = ev3.find((e) => e.type === "completed");
      expect(done3?.type === "completed" && done3.text).toBe("CONTROL=allow");

      // Stopping plugin unregisters runtime and shuts down the persistent child process
      await host.engine.stopPlugin("@agentx/plugin-runtime-claude");
      expect(runtimes.has("claude")).toBe(false);

      await Bun.sleep(50);
      let alive = true;
      try {
        process.kill(Number(pid1), 0);
      } catch {
        alive = false;
      }
      expect(alive).toBe(false);
    } finally {
      await host.close();
      try {
        unlinkSync(mockScript);
      } catch {
        // ignore
      }
    }
  });

  test("cancel mid-turn interrupts or recycles Claude process so stale output never leaks into queued turn", async () => {
    const mockScript = join(tmpdir(), `mock-claude-cancel-${Date.now()}.ts`);
    await Bun.write(
      mockScript,
      `
const decoder = new TextDecoder();
let buf = "";
let activeTimer = null;
const resumeIdx = process.argv.indexOf("--resume");
const resumedFrom = resumeIdx >= 0 ? process.argv[resumeIdx + 1] : "";
console.log(JSON.stringify({ type: "system", subtype: "init", session_id: resumedFrom || "sess_cancel_1" }));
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
      if (text.includes("SLOW_INTERRUPTIBLE")) {
        console.log(JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "partial-one" }] } }));
        activeTimer = setTimeout(() => {
          console.log(JSON.stringify({ type: "result", subtype: "success", result: "one result" }));
          activeTimer = null;
        }, 400);
      } else if (text.includes("SLOW_IGNORE_INTERRUPT")) {
        console.log(JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "stuck-one" }] } }));
        activeTimer = setTimeout(() => {
          console.log(JSON.stringify({ type: "result", subtype: "success", result: "stale stuck result" }));
          activeTimer = null;
        }, 600);
      } else {
        console.log(JSON.stringify({ type: "result", subtype: "success", result: "PID=" + process.pid + " RESUME=" + resumedFrom + " OK=" + text }));
      }
    } else if (msg.type === "control_request" && msg.request?.subtype === "interrupt") {
      if (activeTimer && !process.env.IGNORE_INTERRUPT) {
        clearTimeout(activeTimer);
        activeTimer = null;
        console.log(JSON.stringify({ type: "result", subtype: "error", is_error: true, result: "Interrupted" }));
      }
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
        interruptTimeoutMs: 120,
      }),
    );

    try {
      await host.start();
      const rt = runtimes.get("claude");
      if (!rt) throw new Error("claude runtime not registered");

      // Case A: CLI honors interrupt control_request -> drains turn boundary before releasing lock
      const s1 = await rt.startSession({ ...baseReq, sessionKey: "cancel:interruptible" });
      const ac1 = new AbortController();
      const ev1: RuntimeEvent[] = [];
      const send1 = s1.send({ prompt: "SLOW_INTERRUPTIBLE", attachments: [] }, ac1.signal);
      const consume1 = (async () => {
        for await (const ev of s1.events()) {
          ev1.push(ev);
          if (ev.type === "delta") {
            ac1.abort();
          }
        }
      })();
      await Promise.all([send1, consume1]);

      const terminal1 = ev1.filter(
        (e) => e.type === "completed" || e.type === "failed" || e.type === "canceled",
      );
      expect(terminal1).toEqual([{ type: "canceled" }]);

      // Turn 2 on same session must NEVER receive "one result"
      const s2 = await rt.startSession({ ...baseReq, sessionKey: "cancel:interruptible" });
      const ev2: RuntimeEvent[] = [];
      const send2 = s2.send({ prompt: "two", attachments: [] });
      for await (const ev of s2.events()) ev2.push(ev);
      await send2;
      const done2 = ev2.find((e) => e.type === "completed");
      expect(done2?.type === "completed" && done2.text).toContain("OK=two");
      expect(done2?.type === "completed" && done2.text).not.toContain("one result");

      // Case B: CLI ignores interrupt -> must recycle/kill process before releasing lock
      const ignoreReq = {
        ...baseReq,
        sessionKey: "cancel:unresponsive",
        env: { IGNORE_INTERRUPT: "1" },
      };
      const s3 = await rt.startSession(ignoreReq);
      const ac3 = new AbortController();
      const ev3: RuntimeEvent[] = [];
      const send3 = s3.send({ prompt: "SLOW_IGNORE_INTERRUPT", attachments: [] }, ac3.signal);
      const consume3 = (async () => {
        for await (const ev of s3.events()) {
          ev3.push(ev);
          if (ev.type === "delta") {
            ac3.abort();
          }
        }
      })();
      await Promise.all([send3, consume3]);

      const terminal3 = ev3.filter(
        (e) => e.type === "completed" || e.type === "failed" || e.type === "canceled",
      );
      expect(terminal3).toEqual([{ type: "canceled" }]);
      expect(s3.isAlive()).toBe(false);

      // Next turn spawns clean replacement process and gets its own result
      const s4 = await rt.startSession({
        ...ignoreReq,
        previousSessionId: s3.currentSessionId(),
      });
      const ev4: RuntimeEvent[] = [];
      const send4 = s4.send({ prompt: "fresh-two", attachments: [] });
      for await (const ev of s4.events()) ev4.push(ev);
      await send4;
      const done4 = ev4.find((e) => e.type === "completed");
      expect(done4?.type === "completed" && done4.text).toContain("OK=fresh-two");
      expect(done4?.type === "completed" && done4.text).toContain("RESUME=sess_cancel_1");
      expect(done4?.type === "completed" && done4.text).not.toContain("stale stuck");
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
