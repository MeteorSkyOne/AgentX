import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTestHost } from "@agentx/plugin-sdk/testing";
import type { AgentRuntimeProvider, RuntimeEvent, StartSessionRequest } from "@agentx/protocol";
import {
  buildExtensionUIResponse,
  buildPiArgs,
  clampThinkingLevel,
  computePiSignature,
  createPiRuntimePlugin,
  encodePiProviderSessionId,
  findModel,
  matchesModel,
  parseCompactPrompt,
  planStateFromArgs,
  splitModelThinking,
  thinkingLevelForEffort,
  usablePreviousPiSessionId,
} from "../src/index.ts";

function makeBaseReq(overrides: Partial<StartSessionRequest> = {}): StartSessionRequest {
  return {
    agentId: "agt_pi",
    workspacePath: tmpdir(),
    model: "",
    effort: "",
    systemPrompt: "Be helpful.",
    systemPromptMode: "append",
    permissionMode: "acceptEdits",
    fastMode: false,
    yoloMode: false,
    env: {},
    sessionKey: "agt_pi:channel:chn_1",
    runtimeConfig: {},
    ...overrides,
  };
}

describe("plugins/runtime-pi (M2 Batch 2a TDD)", () => {
  test("protocol, model/thinking, plan, compact, and extension UI helpers", () => {
    expect(splitModelThinking("anthropic/sonnet:high")).toEqual({
      model: "anthropic/sonnet",
      thinking: "high",
    });
    expect(splitModelThinking("openai/gpt-5.4")).toEqual({
      model: "openai/gpt-5.4",
      thinking: "",
    });
    expect(thinkingLevelForEffort("extra_high", "low")).toBe("xhigh");
    expect(thinkingLevelForEffort("", "medium")).toBe("medium");
    expect(clampThinkingLevel("xhigh", ["off", "low", "medium", "high"])).toBe("high");
    expect(clampThinkingLevel("medium", ["off", "low", "high"])).toBe("low");

    const sonnetModel = { provider: "anthropic", id: "claude-sonnet-4", name: "Sonnet 4" };
    const models = [sonnetModel, { provider: "openai", id: "gpt-5.4", name: "GPT 5.4" }];
    expect(matchesModel(sonnetModel, "anthropic/claude-sonnet-4")).toBe(true);
    expect(findModel(models, "sonnet")?.id).toBe("claude-sonnet-4");
    expect(findModel(models, "openai/gpt-5.4")?.provider).toBe("openai");

    const args = buildPiArgs(
      makeBaseReq({
        model: "openai/gpt-5.4:high",
        systemPromptMode: "replace",
        systemPrompt: "Sys",
      }),
      "agentx-sess-1",
      {
        sessionDir: "/tmp/s",
        agentDir: "/tmp/a",
        tools: ["read", "bash"],
        excludeTools: ["edit"],
        projectTrust: "approve",
        offline: true,
      },
      "/tmp/ext/agentx.ts",
    );
    expect(args).toContain("--mode");
    expect(args).toContain("rpc");
    expect(args).toContain("--session-id");
    expect(args).toContain("agentx-sess-1");
    expect(args).toContain("--system-prompt");
    expect(args).toContain("Sys");
    expect(args).toContain("--exclude-tools");
    expect(args).toContain("subagents_enable,edit");
    expect(args).toContain("-e");
    expect(args).toContain("/tmp/ext/agentx.ts");
    expect(args).toContain("--approve");
    expect(args).toContain("--offline");

    // Changing model/effort does NOT change launch signature (updated dynamically via RPC)
    const sig1 = computePiSignature(makeBaseReq({ model: "m1", effort: "low" }));
    const sig2 = computePiSignature(makeBaseReq({ model: "m2", effort: "high" }));
    const sig3 = computePiSignature(makeBaseReq({ systemPrompt: "Different" }));
    expect(sig1).toBe(sig2);
    expect(sig1).not.toBe(sig3);

    expect(parseCompactPrompt("/compact focus on tests")).toEqual({
      isCompact: true,
      instructions: "focus on tests",
    });
    expect(parseCompactPrompt("hello")).toEqual({ isCompact: false, instructions: "" });

    expect(buildExtensionUIResponse("r1", "confirm", "yes")).toEqual({
      type: "extension_ui_response",
      id: "r1",
      confirmed: true,
    });
    expect(buildExtensionUIResponse("r2", "confirm", "no")).toEqual({
      type: "extension_ui_response",
      id: "r2",
      confirmed: false,
    });
    expect(buildExtensionUIResponse("r3", "select", "Option A")).toEqual({
      type: "extension_ui_response",
      id: "r3",
      value: "Option A",
    });
    expect(buildExtensionUIResponse("r4", "input", "")).toEqual({
      type: "extension_ui_response",
      id: "r4",
      cancelled: true,
    });

    const plan = planStateFromArgs({
      explanation: "Ship pi",
      plan: [
        { step: "Write RPC", status: "completed" },
        { step: "Test", status: "in_progress" },
      ],
    });
    expect(plan?.steps).toHaveLength(2);
    expect(plan?.steps[1]?.status).toBe("in_progress");
  });

  test("persistent RPC lifecycle: same-PID reuse, dynamic set_model/thinking/mode, commentary promotion, subagents, multi-call usage, /compact, steer, new_session, and interactive dialog", async () => {
    const mockScript = join(tmpdir(), `mock-pi-rpc-${Date.now()}.ts`);
    const extDir = mkdtempSync(join(tmpdir(), "pi-ext-test-"));
    const imgFile = join(tmpdir(), `pi-img-${Date.now()}.png`);
    writeFileSync(imgFile, Buffer.from([137, 80, 78, 71]));

    await Bun.write(
      mockScript,
      `
const decoder = new TextDecoder();
let buf = "";
let sessionId = "agentx-pi-1";
let currentModel = { provider: "openai", id: "gpt-5.4", name: "GPT 5.4" };
let thinkingLevel = "low";
let turnCount = 0;
let lastModeCmd = "";
let pendingDialogId = null;
let waitingSteer = false;

function send(o) {
  process.stdout.write(JSON.stringify(o) + "\\n");
}

for await (const chunk of Bun.stdin.stream()) {
  buf += decoder.decode(chunk);
  let i;
  while ((i = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (!line) continue;
    const msg = JSON.parse(line);

    if (msg.type === "extension_ui_response") {
      if (msg.id === pendingDialogId) {
        pendingDialogId = null;
        const ans = msg.confirmed !== undefined ? String(msg.confirmed) : (msg.value ?? "cancelled");
        const reply = "DIALOG=" + ans;
        send({ type: "message_start", message: { role: "assistant" } });
        send({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: reply } });
        send({ type: "message_end", message: { role: "assistant", model: currentModel.id, stopReason: "stop", content: [{ type: "text", text: reply }], usage: { input: 10, output: 3, totalTokens: 13 } } });
        send({ type: "agent_settled", aborted: false });
      }
      continue;
    }

    const id = msg.id;
    switch (msg.type) {
      case "get_state":
        send({ id, type: "response", command: "get_state", success: true, data: { sessionId, model: currentModel, thinkingLevel } });
        break;
      case "new_session":
        sessionId = "agentx-pi-new";
        send({ id, type: "response", command: "new_session", success: true, data: { sessionId } });
        break;
      case "get_available_models":
        send({ id, type: "response", command: "get_available_models", success: true, data: { models: [currentModel, { provider: "anthropic", id: "claude-sonnet-4", name: "Sonnet 4" }] } });
        break;
      case "set_model":
        currentModel = { provider: msg.provider, id: msg.modelId, name: msg.modelId };
        send({ id, type: "response", command: "set_model", success: true, data: currentModel });
        break;
      case "get_available_thinking_levels":
        send({ id, type: "response", command: "get_available_thinking_levels", success: true, data: { levels: ["off", "low", "medium", "high"] } });
        break;
      case "set_thinking_level":
        thinkingLevel = msg.level;
        send({ id, type: "response", command: "set_thinking_level", success: true, data: { level: thinkingLevel } });
        break;
      case "get_session_stats":
        send({ id, type: "response", command: "get_session_stats", success: true, data: { contextUsage: { tokens: 47, contextWindow: 128000 } } });
        break;
      case "compact":
        if (msg.customInstructions === "empty") {
          send({ id, type: "response", command: "compact", success: false, error: "Nothing to compact" });
        } else {
          send({ id, type: "response", command: "compact", success: true, data: { tokensBefore: 5000, estimatedTokensAfter: 1200, summary: "Trimmed" } });
        }
        break;
      case "steer":
        send({ id, type: "response", command: "steer", success: true, data: {} });
        if (waitingSteer) {
          waitingSteer = false;
          const reply = "STEERED=" + msg.message;
          send({ type: "message_start", message: { role: "assistant" } });
          send({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: reply } });
          send({ type: "message_end", message: { role: "assistant", model: currentModel.id, stopReason: "stop", content: [{ type: "text", text: reply }] } });
          send({ type: "agent_settled", aborted: false });
        }
        break;
      case "prompt": {
        const prompt = msg.message ?? "";
        if (prompt.startsWith("/agentx-mode")) {
          lastModeCmd = prompt;
          send({ id, type: "response", command: "prompt", success: true, data: { disposition: "handled" } });
          break;
        }
        turnCount++;
        send({ id, type: "response", command: "prompt", success: true, data: { disposition: "started" } });
        if (prompt === "TOOLS_SUBAGENT_USAGE") {
          // Step 1: commentary + thinking + tool + subagent + update_plan (12 tokens)
          send({ type: "message_start", message: { role: "assistant" } });
          send({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", delta: "deep thought" } });
          send({ type: "message_update", assistantMessageEvent: { type: "thinking_end", content: "deep thought" } });
          send({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "Running check..." } });
          send({ type: "message_end", message: { role: "assistant", model: currentModel.id, stopReason: "toolUse", usage: { input: 10, output: 2, totalTokens: 12, cost: { total: 0.001 } } } });
          send({ type: "tool_execution_start", toolCallId: "plan_1", toolName: "update_plan", args: { explanation: "Plan", plan: [{ step: "Run", status: "in_progress" }] } });
          send({ type: "tool_execution_end", toolCallId: "plan_1", toolName: "update_plan", isError: false, result: { content: [{ type: "text", text: "ok" }] } });
          send({ type: "tool_execution_start", toolCallId: "sub_1", toolName: "subagent", args: { task: "inspect" } });
          send({ type: "tool_execution_update", toolCallId: "sub_1", partialResult: { details: { progress: [{ index: 0, agent: "worker", recentTools: [{ tool: "read", args: "a.ts", endMs: 100 }] }] } } });
          send({ type: "tool_execution_end", toolCallId: "sub_1", toolName: "subagent", isError: false, result: { details: { results: [{ exitCode: 0 }] } } });
          // Step 2: final answer (47 tokens) -> total 59 tokens!
          const reply = "PID=" + process.pid + " MODEL=" + currentModel.id + " THINK=" + thinkingLevel + " MODE=" + lastModeCmd + " IMG=" + (msg.images?.length ?? 0);
          send({ type: "message_start", message: { role: "assistant" } });
          send({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: reply } });
          send({ type: "message_end", message: { role: "assistant", model: currentModel.id, stopReason: "stop", content: [{ type: "text", text: reply }], usage: { input: 42, output: 5, totalTokens: 47, cost: { total: 0.002 } } } });
          send({ type: "agent_settled", aborted: false });
        } else if (prompt === "ASK_DIALOG") {
          pendingDialogId = "ui_" + turnCount;
          send({ type: "extension_ui_request", id: "n1", method: "notify", notifyType: "warning", message: "Heads up" });
          send({ type: "extension_ui_request", id: pendingDialogId, method: "confirm", title: "Deploy now?", message: "prod" });
        } else if (prompt === "WAIT_STEER") {
          waitingSteer = true;
          send({ type: "message_start", message: { role: "assistant" } });
          send({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", delta: "waiting" } });
          send({ type: "message_update", assistantMessageEvent: { type: "thinking_end", content: "waiting" } });
        } else {
          const reply = "PID=" + process.pid + " SID=" + sessionId + " P=" + prompt;
          send({ type: "message_start", message: { role: "assistant" } });
          send({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: reply } });
          send({ type: "message_end", message: { role: "assistant", model: currentModel.id, stopReason: "stop", content: [{ type: "text", text: reply }] } });
          send({ type: "agent_settled", aborted: false });
        }
        break;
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
      createPiRuntimePlugin({
        command: process.execPath,
        prefixArgs: ["run", mockScript],
        extensionDir: extDir,
      }),
    );

    try {
      await host.start();
      const provider = runtimes.get("pi");
      if (!provider) throw new Error("pi provider not registered");

      // Turn 1: dynamic set_model + clamped thinking + /agentx-mode + image + commentary promotion + plan + subagents + multi-call usage + stats context
      const s1 = await provider.startSession(
        makeBaseReq({
          model: "sonnet",
          effort: "xhigh",
          permissionMode: "plan",
          yoloMode: false,
        }),
      );
      const ev1: RuntimeEvent[] = [];
      const p1 = s1.send({
        prompt: "TOOLS_SUBAGENT_USAGE",
        attachments: [
          {
            id: "img1",
            filename: "shot.png",
            contentType: "image/png",
            kind: "image",
            sizeBytes: 4,
            localPath: imgFile,
          },
        ],
      });
      for await (const ev of s1.events()) ev1.push(ev);
      await p1;

      const comp1 = ev1.find((e) => e.type === "completed");
      expect(comp1?.type).toBe("completed");
      if (comp1?.type === "completed") {
        expect(comp1.text).toContain("MODEL=claude-sonnet-4");
        expect(comp1.text).toContain("THINK=high");
        expect(comp1.text).toContain("MODE=/agentx-mode plan=on yolo=off");
        expect(comp1.text).toContain("IMG=1");
        expect(comp1.text).not.toContain("Running check...");
        expect(comp1.usage?.inputTokens).toBe(52);
        expect(comp1.usage?.outputTokens).toBe(7);
        expect(comp1.usage?.totalTokens).toBe(59);
        expect(comp1.usage?.totalCostUsd).toBeCloseTo(0.003, 6);
        expect(comp1.usage?.context?.totalTokens).toBe(47);
        expect(comp1.usage?.context?.contextWindowTokens).toBe(128000);
      }
      // Commentary before tool call was promoted with clearText: true
      expect(ev1.some((e) => e.type === "delta" && e.clearText === true)).toBe(true);
      expect(ev1.some((e) => e.type === "delta" && e.plan?.steps.length === 1)).toBe(true);
      expect(
        ev1.some(
          (e) => e.type === "delta" && e.process?.some((p) => p.type === "subagent_started"),
        ),
      ).toBe(true);
      expect(
        ev1.some(
          (e) =>
            e.type === "delta" &&
            e.process?.some((p) => p.type === "tool_call" && p.parentToolCallId === "sub_1"),
        ),
      ).toBe(true);
      expect(
        ev1.some(
          (e) => e.type === "delta" && e.process?.some((p) => p.type === "subagent_completed"),
        ),
      ).toBe(true);
      const pid1 = comp1?.type === "completed" ? comp1.text?.match(/PID=(\d+)/)?.[1] : undefined;

      // Turn 2: same PID reused + interactive confirm dialog
      const s2 = await provider.startSession(
        makeBaseReq({ previousSessionId: s1.currentSessionId() }),
      );
      const ev2: RuntimeEvent[] = [];
      const p2 = s2.send({ prompt: "ASK_DIALOG", attachments: [] });
      for await (const ev of s2.events()) {
        ev2.push(ev);
        if (ev.type === "input_request") {
          expect(ev.request.question).toContain("Deploy now?");
          expect(ev.request.options.map((o) => o.label)).toEqual(["Yes", "No"]);
          await s2.respondToInputRequest(ev.request.questionId, "yes");
        }
      }
      await p2;
      const comp2 = ev2.find((e) => e.type === "completed");
      expect(comp2?.type === "completed" && comp2.text).toBe("DIALOG=true");

      // Turn 3: /compact + "nothing to compact" non-error
      const s3 = await provider.startSession(
        makeBaseReq({ previousSessionId: s2.currentSessionId() }),
      );
      const ev3: RuntimeEvent[] = [];
      const p3 = s3.send({ prompt: "/compact keep decisions", attachments: [] });
      for await (const ev of s3.events()) ev3.push(ev);
      await p3;
      const comp3 = ev3.find((e) => e.type === "completed");
      expect(comp3?.type === "completed" && comp3.text).toContain("5000 -> ~1200");

      const s3b = await provider.startSession(
        makeBaseReq({ previousSessionId: s2.currentSessionId() }),
      );
      const ev3b: RuntimeEvent[] = [];
      const p3b = s3b.send({ prompt: "/compact empty", attachments: [] });
      for await (const ev of s3b.events()) ev3b.push(ev);
      await p3b;
      expect(ev3b.find((e) => e.type === "completed")?.type).toBe("completed");

      // Turn 4: steer() mid-turn
      const s4 = await provider.startSession(
        makeBaseReq({ previousSessionId: s2.currentSessionId() }),
      );
      const ev4: RuntimeEvent[] = [];
      const p4 = s4.send({ prompt: "WAIT_STEER", attachments: [] });
      let steered = false;
      for await (const ev of s4.events()) {
        ev4.push(ev);
        if (!steered && ev.type === "delta" && ev.thinking === "waiting") {
          steered = true;
          await s4.steer?.({ prompt: "focus-pi", attachments: [] });
        }
      }
      await p4;
      const comp4 = ev4.find((e) => e.type === "completed");
      expect(comp4?.type === "completed" && comp4.text).toBe("STEERED=focus-pi");

      // Turn 5: reused process with empty previousSessionId triggers new_session while keeping SAME PID!
      const s5 = await provider.startSession(makeBaseReq({ previousSessionId: "" }));
      const ev5: RuntimeEvent[] = [];
      const p5 = s5.send({ prompt: "FRESH_CTX", attachments: [] });
      for await (const ev of s5.events()) ev5.push(ev);
      await p5;
      const comp5 = ev5.find((e) => e.type === "completed");
      expect(comp5?.type === "completed" && comp5.text).toContain(`PID=${pid1}`);
      expect(comp5?.type === "completed" && comp5.text).toContain("SID=agentx-pi-new");
      expect(s5.currentSessionId()).toBe(encodePiProviderSessionId("agentx-pi-new", tmpdir()));
      expect(usablePreviousPiSessionId(s5.currentSessionId(), tmpdir())).toBe("agentx-pi-new");

      await host.close();
      expect(runtimes.has("pi")).toBe(false);
    } finally {
      await host.close();
      rmSync(extDir, { recursive: true, force: true });
      for (const p of [mockScript, imgFile]) {
        try {
          unlinkSync(p);
        } catch {
          // ignore
        }
      }
    }
  });

  test("hardened cancellation & retry: mid-stream auto_retry discards partial text, same-batch queued dialog is cancelled (never confirmed), and unresponsive abort recycles process", async () => {
    const mockScript = join(tmpdir(), `mock-pi-cancel-${Date.now()}.ts`);
    const logFile = join(tmpdir(), `mock-pi-cancel-${Date.now()}.log`);
    await Bun.write(
      mockScript,
      `
import { appendFileSync } from "node:fs";
const logPath = ${JSON.stringify(logFile)};
const decoder = new TextDecoder();
let buf = "";
let coopTimer = null;

function send(o) {
  process.stdout.write(JSON.stringify(o) + "\\n");
}

for await (const chunk of Bun.stdin.stream()) {
  buf += decoder.decode(chunk);
  let i;
  while ((i = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (!line) continue;
    const msg = JSON.parse(line);

    if (msg.type === "extension_ui_response") {
      appendFileSync(logPath, JSON.stringify({ uiResp: msg }) + "\\n");
      continue;
    }

    const id = msg.id;
    if (msg.type === "get_state") {
      send({ id, type: "response", command: "get_state", success: true, data: { sessionId: "agentx-c1", model: { provider: "openai", id: "gpt-5.4" }, thinkingLevel: "low" } });
    } else if (msg.type === "get_session_stats") {
      send({ id, type: "response", command: "get_session_stats", success: true, data: {} });
    } else if (msg.type === "abort") {
      appendFileSync(logPath, JSON.stringify({ abort: true }) + "\\n");
      send({ id, type: "response", command: "abort", success: true, data: {} });
      if (coopTimer) {
        clearTimeout(coopTimer);
        coopTimer = null;
        send({ type: "agent_settled", aborted: true });
      }
    } else if (msg.type === "prompt") {
      const prompt = msg.message ?? "";
      send({ id, type: "response", command: "prompt", success: true, data: { disposition: "started" } });
      if (prompt === "RETRY_PARTIAL") {
        send({ type: "message_start", message: { role: "assistant" } });
        send({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "PARTIAL_TO_DISCARD" } });
        send({ type: "message_end", message: { role: "assistant", stopReason: "error", errorMessage: "stream reset", usage: { input: 0, output: 0, totalTokens: 0 } } });
        send({ type: "auto_retry_start", attempt: 1, maxAttempts: 3, errorMessage: "stream reset" });
        send({ type: "message_start", message: { role: "assistant" } });
        send({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "RETRY_CLEAN_OK" } });
        send({ type: "message_end", message: { role: "assistant", model: "gpt-5.4", stopReason: "stop", content: [{ type: "text", text: "RETRY_CLEAN_OK" }], usage: { input: 20, output: 5, totalTokens: 25 } } });
        send({ type: "auto_retry_end", success: true });
        send({ type: "agent_settled", aborted: false });
      } else if (prompt === "BATCH_DIALOG_CANCEL") {
        // 5 deltas + a confirm dialog in ONE stdout batch
        const batch = [
          { type: "message_start", message: { role: "assistant" } },
          { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "a" } },
          { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "b" } },
          { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "c" } },
          { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "d" } },
          { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "e" } },
          { type: "extension_ui_request", id: "queued_dialog", method: "confirm", title: "Run dangerous cmd?" },
        ];
        coopTimer = setTimeout(() => {
          coopTimer = null;
          send({ type: "agent_settled", aborted: false });
        }, 2000);
        process.stdout.write(batch.map((m) => JSON.stringify(m)).join("\\n") + "\\n");
      } else if (prompt === "HANG_ABORT") {
        send({ type: "message_start", message: { role: "assistant" } });
        send({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "hang" } });
        // Deliberately do NOT emit agent_settled on abort -> must recycle!
      } else {
        const reply = "OK:" + prompt + ":PID=" + process.pid;
        send({ type: "message_start", message: { role: "assistant" } });
        send({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: reply } });
        send({ type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: reply }] } });
        send({ type: "agent_settled", aborted: false });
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
      createPiRuntimePlugin({
        command: process.execPath,
        prefixArgs: ["run", mockScript],
        interruptTimeoutMs: 120,
      }),
    );

    try {
      await host.start();
      const provider = runtimes.get("pi");
      if (!provider) throw new Error("pi provider not registered");

      // 1. Mid-stream partial disconnect + auto_retry_start -> exact clean reply, clearText emitted
      const sRetry = await provider.startSession(makeBaseReq({ sessionKey: "pi-hard" }));
      const evRetry: RuntimeEvent[] = [];
      const pRetry = sRetry.send({ prompt: "RETRY_PARTIAL", attachments: [] });
      for await (const ev of sRetry.events()) evRetry.push(ev);
      await pRetry;
      const compRetry = evRetry.find((e) => e.type === "completed");
      expect(compRetry?.type).toBe("completed");
      if (compRetry?.type === "completed") {
        expect(compRetry.text).toBe("RETRY_CLEAN_OK");
        expect(compRetry.usage?.totalTokens).toBe(25);
      }
      expect(evRetry.some((e) => e.type === "delta" && e.clearText === true)).toBe(true);

      // 2. Cancel on 1st delta in same stdout batch -> queued dialog gets cancelled: true, NEVER surfaced/confirmed!
      const sBatch = await provider.startSession(
        makeBaseReq({ sessionKey: "pi-hard", previousSessionId: sRetry.currentSessionId() }),
      );
      const acBatch = new AbortController();
      const evBatch: RuntimeEvent[] = [];
      const pBatch = sBatch.send(
        { prompt: "BATCH_DIALOG_CANCEL", attachments: [] },
        acBatch.signal,
      );
      for await (const ev of sBatch.events()) {
        evBatch.push(ev);
        if (ev.type === "delta" && !acBatch.signal.aborted) acBatch.abort();
      }
      await pBatch;
      expect(
        evBatch
          .filter((e) => e.type === "canceled" || e.type === "completed" || e.type === "failed")
          .map((e) => e.type),
      ).toEqual(["canceled"]);
      expect(evBatch.some((e) => e.type === "input_request")).toBe(false);

      // Next turn on same process succeeds cleanly with PID check
      const sAfterBatch = await provider.startSession(
        makeBaseReq({ sessionKey: "pi-hard", previousSessionId: sBatch.currentSessionId() }),
      );
      const evAfterBatch: RuntimeEvent[] = [];
      const pAfterBatch = sAfterBatch.send({ prompt: "AFTER_BATCH", attachments: [] });
      for await (const ev of sAfterBatch.events()) evAfterBatch.push(ev);
      await pAfterBatch;
      const cAfter = evAfterBatch.find((e) => e.type === "completed");
      const pidBeforeHang =
        cAfter?.type === "completed" ? cAfter.text?.match(/PID=(\d+)/)?.[1] : undefined;
      expect(pidBeforeHang).toBeDefined();

      // 3. Unresponsive abort -> recycles process before releasing lock
      const sHang = await provider.startSession(
        makeBaseReq({ sessionKey: "pi-hard", previousSessionId: sAfterBatch.currentSessionId() }),
      );
      const acHang = new AbortController();
      const pHang = sHang.send({ prompt: "HANG_ABORT", attachments: [] }, acHang.signal);
      for await (const ev of sHang.events()) {
        if (ev.type === "delta" && !acHang.signal.aborted) acHang.abort();
      }
      await pHang;

      const sAfterHang = await provider.startSession(
        makeBaseReq({ sessionKey: "pi-hard", previousSessionId: sHang.currentSessionId() }),
      );
      const evAfterHang: RuntimeEvent[] = [];
      const pAfterHang = sAfterHang.send({ prompt: "AFTER_RECYCLE", attachments: [] });
      for await (const ev of sAfterHang.events()) evAfterHang.push(ev);
      await pAfterHang;
      const cAfterHang = evAfterHang.find((e) => e.type === "completed");
      const pidAfterHang =
        cAfterHang?.type === "completed" ? cAfterHang.text?.match(/PID=(\d+)/)?.[1] : undefined;
      expect(pidAfterHang).toBeDefined();
      expect(pidAfterHang).not.toBe(pidBeforeHang);

      const entries = (await Bun.file(logFile).text())
        .trim()
        .split("\n")
        .filter(Boolean)
        .map(
          (l) =>
            JSON.parse(l) as { uiResp?: { id?: string; cancelled?: boolean; confirmed?: boolean } },
        );
      expect(entries.find((e) => e.uiResp?.id === "queued_dialog")?.uiResp?.cancelled).toBe(true);
      expect(entries.some((e) => e.uiResp?.confirmed === true)).toBe(false);
    } finally {
      await host.close();
      for (const p of [mockScript, logFile]) {
        try {
          unlinkSync(p);
        } catch {
          // ignore
        }
      }
    }
  });

  test("M2 Batch 2a R1 fixes: new_session veto fails explicitly, pre-prompt-response dialog works without deadlock, and workspace switch allocates new session ID", async () => {
    const mockScript = join(tmpdir(), `mock-pi-r1-${Date.now()}.ts`);
    const wsA = mkdtempSync(join(tmpdir(), "pi-wsa-"));
    const wsB = mkdtempSync(join(tmpdir(), "pi-wsb-"));
    await Bun.write(
      mockScript,
      `
const decoder = new TextDecoder();
let buf = "";
let pendingPreDialog = null;
let pendingPromptId = null;
const sidIdx = process.argv.indexOf("--session-id");
const sessionId = sidIdx >= 0 ? process.argv[sidIdx + 1] : "agentx-r1";

function send(o) {
  process.stdout.write(JSON.stringify(o) + "\\n");
}

for await (const chunk of Bun.stdin.stream()) {
  buf += decoder.decode(chunk);
  let i;
  while ((i = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (!line) continue;
    const msg = JSON.parse(line);

    if (msg.type === "extension_ui_response") {
      if (msg.id === pendingPreDialog && pendingPromptId) {
        pendingPreDialog = null;
        const pid = pendingPromptId;
        pendingPromptId = null;
        // Now complete the prompt RPC with disposition: "handled" (just like /askdemo command!)
        send({ id: pid, type: "response", command: "prompt", success: true, data: { disposition: "handled" } });
      }
      continue;
    }

    const id = msg.id;
    if (msg.type === "get_state") {
      send({ id, type: "response", command: "get_state", success: true, data: { sessionId, model: { provider: "openai", id: "gpt-5.4" }, thinkingLevel: "low" } });
    } else if (msg.type === "new_session") {
      // Simulate extension vetoing new_session via session_before_switch { cancel: true }
      send({ id, type: "response", command: "new_session", success: true, data: { cancelled: true } });
    } else if (msg.type === "get_session_stats") {
      send({ id, type: "response", command: "get_session_stats", success: true, data: {} });
    } else if (msg.type === "prompt") {
      const prompt = msg.message ?? "";
      if (prompt === "/askdemo") {
        // Emit extension_ui_request BEFORE replying to prompt RPC!
        pendingPreDialog = "pre_ui_1";
        pendingPromptId = id;
        send({ type: "extension_ui_request", id: pendingPreDialog, method: "select", title: "Pick color?", options: ["Red", "Blue"] });
      } else {
        send({ id, type: "response", command: "prompt", success: true, data: { disposition: "started" } });
        const reply = "SID=" + sessionId;
        send({ type: "message_start", message: { role: "assistant" } });
        send({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: reply } });
        send({ type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: reply }] } });
        send({ type: "agent_settled", aborted: false });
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
      createPiRuntimePlugin({
        command: process.execPath,
        prefixArgs: ["run", mockScript],
        interruptTimeoutMs: 150,
      }),
    );

    try {
      await host.start();
      const provider = runtimes.get("pi");
      if (!provider) throw new Error("pi provider not registered");

      // 1. Pre-prompt-response dialog (/askdemo) MUST surface input_request and complete without deadlock!
      const s1 = await provider.startSession(
        makeBaseReq({ sessionKey: "r1-pi", workspacePath: wsA }),
      );
      const ev1: RuntimeEvent[] = [];
      let answeredPre = false;
      const p1 = s1.send({ prompt: "/askdemo", attachments: [] });
      for await (const ev of s1.events()) {
        ev1.push(ev);
        if (ev.type === "input_request") {
          expect(ev.request.question).toBe("Pick color?");
          answeredPre = true;
          await s1.respondToInputRequest(ev.request.questionId, "Red");
        }
      }
      await p1;
      expect(answeredPre).toBe(true);
      expect(ev1.some((e) => e.type === "completed")).toBe(true);
      const sidA = s1.currentSessionId();

      // 2. new_session vetoed ({ cancelled: true }) MUST fail explicitly instead of continuing with old history!
      const sVeto = await provider.startSession(
        makeBaseReq({ sessionKey: "r1-pi", workspacePath: wsA, previousSessionId: "" }),
      );
      const evVeto: RuntimeEvent[] = [];
      const pVeto = sVeto.send({ prompt: "SHOULD_NOT_RUN", attachments: [] });
      for await (const ev of sVeto.events()) evVeto.push(ev);
      await pVeto;
      const failVeto = evVeto.find((e) => e.type === "failed");
      expect(failVeto?.type).toBe("failed");
      if (failVeto?.type === "failed") {
        expect(failVeto.error.toLowerCase()).toContain("cancel");
      }

      // 3. Workspace switch (wsA -> wsB) with previousSessionId=sidA MUST allocate a brand-new session ID!
      const sWsB = await provider.startSession(
        makeBaseReq({ sessionKey: "r1-pi", workspacePath: wsB, previousSessionId: sidA }),
      );
      const evWsB: RuntimeEvent[] = [];
      const pWsB = sWsB.send({ prompt: "HELLO_B", attachments: [] });
      for await (const ev of sWsB.events()) evWsB.push(ev);
      await pWsB;
      expect(sWsB.currentSessionId()).not.toBe(sidA);
    } finally {
      await host.close();
      rmSync(wsA, { recursive: true, force: true });
      rmSync(wsB, { recursive: true, force: true });
      try {
        unlinkSync(mockScript);
      } catch {
        // ignore
      }
    }
  });

  test("M2 Batch 2a R2 fixes: same-batch RPC response + events never drop dialogs/settled, new_session confirm handles allow/deny/cancel, and native UUID preserves workspace isolation", async () => {
    const mockScript = join(tmpdir(), `mock-pi-r2-${Date.now()}.ts`);
    const wsA = mkdtempSync(join(tmpdir(), "pi-r2-wsa-"));
    const wsB = mkdtempSync(join(tmpdir(), "pi-r2-wsb-"));
    await Bun.write(
      mockScript,
      `
const decoder = new TextDecoder();
let buf = "";
const sidIdx = process.argv.indexOf("--session-id");
let sessionId = sidIdx >= 0 ? process.argv[sidIdx + 1] : "agentx-r2";
let pendingSwitch = null;
let pendingUiId = null;

function send(o) {
  process.stdout.write(JSON.stringify(o) + "\\n");
}
function sendBatch(list) {
  process.stdout.write(list.map((o) => JSON.stringify(o)).join("\\n") + "\\n");
}

for await (const chunk of Bun.stdin.stream()) {
  buf += decoder.decode(chunk);
  let i;
  while ((i = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (!line) continue;
    const msg = JSON.parse(line);

    if (msg.type === "extension_ui_response") {
      if (pendingSwitch && msg.id === pendingSwitch.uiId) {
        const sw = pendingSwitch;
        pendingSwitch = null;
        if (msg.confirmed === true) {
          sessionId = "01a269c9-d149-4f3b-9c8a-000000000001";
          send({ id: sw.rpcId, type: "response", command: "new_session", success: true, data: { cancelled: false } });
        } else {
          send({ id: sw.rpcId, type: "response", command: "new_session", success: true, data: { cancelled: true } });
        }
      } else if (pendingUiId && msg.id === pendingUiId) {
        pendingUiId = null;
        const reply = "ANSWER=" + (msg.value ?? msg.confirmed ?? "cancelled");
        sendBatch([
          { type: "message_start", message: { role: "assistant" } },
          { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: reply } },
          { type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: reply }] } },
          { type: "agent_settled", aborted: false },
        ]);
      }
      continue;
    }

    const id = msg.id;
    if (msg.type === "get_state") {
      send({ id, type: "response", command: "get_state", success: true, data: { sessionId, model: { provider: "openai", id: "gpt-5.4" }, thinkingLevel: "low" } });
    } else if (msg.type === "get_session_stats") {
      send({ id, type: "response", command: "get_session_stats", success: true, data: {} });
    } else if (msg.type === "new_session") {
      // Emit confirm dialog BEFORE resolving new_session RPC!
      const uiId = "ns_confirm_" + Date.now();
      pendingSwitch = { rpcId: id, uiId };
      send({ type: "extension_ui_request", id: uiId, method: "confirm", title: "Reset?", message: "Are you sure?" });
    } else if (msg.type === "prompt") {
      const prompt = msg.message ?? "";
      if (prompt.startsWith("BATCH_UI_AFTER")) {
        pendingUiId = "ui_after_" + Date.now();
        sendBatch([
          { id, type: "response", command: "prompt", success: true, data: { disposition: "started" } },
          { type: "extension_ui_request", id: pendingUiId, method: "select", title: "Choose?", options: ["A", "B"] },
        ]);
      } else if (prompt.startsWith("BATCH_ERR_RESP_UI")) {
        pendingUiId = "ui_mid_" + Date.now();
        sendBatch([
          { type: "extension_error", error: "non-fatal warn" },
          { id, type: "response", command: "prompt", success: true, data: { disposition: "started" } },
          { type: "extension_ui_request", id: pendingUiId, method: "select", title: "Choose2?", options: ["X", "Y"] },
        ]);
      } else if (prompt.startsWith("BATCH_SETTLED")) {
        sendBatch([
          { id, type: "response", command: "prompt", success: true, data: { disposition: "started" } },
          { type: "message_start", message: { role: "assistant" } },
          { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "FAST_OK" } },
          { type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "FAST_OK" }] } },
          { type: "agent_settled", aborted: false },
        ]);
      } else {
        sendBatch([
          { id, type: "response", command: "prompt", success: true, data: { disposition: "started" } },
          { type: "message_start", message: { role: "assistant" } },
          { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "SID=" + sessionId } },
          { type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "SID=" + sessionId }] } },
          { type: "agent_settled", aborted: false },
        ]);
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
      createPiRuntimePlugin({
        command: process.execPath,
        prefixArgs: ["run", mockScript],
        interruptTimeoutMs: 150,
      }),
    );

    try {
      await host.start();
      const provider = runtimes.get("pi");
      if (!provider) throw new Error("pi provider not registered");

      // 1. P1 #1: Run all 3 same-batch stdout permutations 5x each -> 0 dropped dialogs, 0 dropped agent_settled!
      let prevSid = "";
      for (let i = 0; i < 5; i++) {
        for (const prompt of ["BATCH_UI_AFTER", "BATCH_ERR_RESP_UI", "BATCH_SETTLED"] as const) {
          const s = await provider.startSession(
            makeBaseReq({ sessionKey: "r2-pi", workspacePath: wsA, previousSessionId: prevSid }),
          );
          const evs: RuntimeEvent[] = [];
          const p = s.send({ prompt, attachments: [] });
          for await (const ev of s.events()) {
            evs.push(ev);
            if (ev.type === "input_request") {
              await s.respondToInputRequest(ev.request.questionId, "A");
            }
          }
          await p;
          const comp = evs.find((e) => e.type === "completed");
          expect(comp?.type).toBe("completed");
          prevSid = s.currentSessionId();
        }
      }

      // 2a. P1 #2 (Deny): new_session confirm dialog -> answer "Cancel" -> explicit failed error!
      const sDeny = await provider.startSession(
        makeBaseReq({ sessionKey: "r2-pi", workspacePath: wsA, previousSessionId: "" }),
      );
      const evDeny: RuntimeEvent[] = [];
      let sawConfirmDeny = false;
      const pDeny = sDeny.send({ prompt: "AFTER_DENY", attachments: [] });
      for await (const ev of sDeny.events()) {
        evDeny.push(ev);
        if (ev.type === "input_request") {
          sawConfirmDeny = true;
          await sDeny.respondToInputRequest(ev.request.questionId, "Cancel");
        }
      }
      await pDeny;
      expect(sawConfirmDeny).toBe(true);
      expect(evDeny.some((e) => e.type === "failed")).toBe(true);

      // 2b. P1 #2 (Cancel): new_session confirm dialog -> standalone interrupt() WITHOUT AbortSignal -> single canceled, recycled cleanly!
      const sCancel = await provider.startSession(
        makeBaseReq({ sessionKey: "r2-pi", workspacePath: wsA, previousSessionId: "" }),
      );
      const evCancel: RuntimeEvent[] = [];
      let sawConfirmCancel = false;
      const pCancel = sCancel.send({ prompt: "AFTER_CANCEL", attachments: [] });
      for await (const ev of sCancel.events()) {
        evCancel.push(ev);
        if (ev.type === "input_request") {
          sawConfirmCancel = true;
          await sCancel.interrupt?.();
        }
      }
      await pCancel;
      expect(sawConfirmCancel).toBe(true);
      expect(evCancel.filter((e) => e.type === "canceled")).toHaveLength(1);
      expect(evCancel.some((e) => e.type === "failed")).toBe(false);

      // 2c. P1 #2 (Confirm): rebuild process in wsA, then trigger new_session -> answer "Confirm" -> receives native UUID!
      const sInit = await provider.startSession(
        makeBaseReq({ sessionKey: "r2-pi", workspacePath: wsA }),
      );
      const pInit = sInit.send({ prompt: "WARM", attachments: [] });
      for await (const _ of sInit.events()) {
        // drain
      }
      await pInit;

      const sConfirm = await provider.startSession(
        makeBaseReq({ sessionKey: "r2-pi", workspacePath: wsA, previousSessionId: "" }),
      );
      const evConfirm: RuntimeEvent[] = [];
      let sawConfirmAllow = false;
      const pConfirm = sConfirm.send({ prompt: "AFTER_CONFIRM", attachments: [] });
      for await (const ev of sConfirm.events()) {
        evConfirm.push(ev);
        if (ev.type === "input_request") {
          sawConfirmAllow = true;
          await sConfirm.respondToInputRequest(ev.request.questionId, "Confirm");
        }
      }
      await pConfirm;
      expect(sawConfirmAllow).toBe(true);
      const compConfirm = evConfirm.find((e) => e.type === "completed");
      expect(compConfirm?.type === "completed" && compConfirm.text).toContain(
        "01a269c9-d149-4f3b-9c8a-000000000001",
      );
      const uuidSidA = sConfirm.currentSessionId();

      // 3. P2: Native UUID from new_session in wsA MUST NOT be reused when switching wsA -> wsB -> wsA!
      const sWsB = await provider.startSession(
        makeBaseReq({ sessionKey: "r2-pi", workspacePath: wsB, previousSessionId: uuidSidA }),
      );
      const evWsB: RuntimeEvent[] = [];
      const pWsB = sWsB.send({ prompt: "IN_B", attachments: [] });
      for await (const ev of sWsB.events()) evWsB.push(ev);
      await pWsB;
      const compWsB = evWsB.find((e) => e.type === "completed");
      expect(compWsB?.type === "completed" && compWsB.text).not.toContain(
        "01a269c9-d149-4f3b-9c8a-000000000001",
      );
      const sidB = sWsB.currentSessionId();
      expect(sidB).not.toBe(uuidSidA);

      // Returning wsB -> wsA MUST also allocate a fresh session (never resurrecting old wsA UUID)!
      const sBackA = await provider.startSession(
        makeBaseReq({ sessionKey: "r2-pi", workspacePath: wsA, previousSessionId: sidB }),
      );
      const evBackA: RuntimeEvent[] = [];
      const pBackA = sBackA.send({ prompt: "BACK_IN_A", attachments: [] });
      for await (const ev of sBackA.events()) evBackA.push(ev);
      await pBackA;
      expect(sBackA.currentSessionId()).not.toBe(uuidSidA);
      expect(sBackA.currentSessionId()).not.toBe(sidB);
    } finally {
      await host.close();
      rmSync(wsA, { recursive: true, force: true });
      rmSync(wsB, { recursive: true, force: true });
      try {
        unlinkSync(mockScript);
      } catch {
        // ignore
      }
    }
  });
});
