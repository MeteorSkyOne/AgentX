import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentRuntimeProvider, RuntimeEvent, StartSessionRequest } from "@agentx/plugin-sdk";
import { createTestHost } from "@agentx/plugin-sdk/testing";
import {
  AgyRpcError,
  buildAgyArgs,
  clampThoughtLevel,
  composeAgySystemPrompt,
  createAgyRuntimePlugin,
  encodeAgyProviderSessionId,
  isMissingAgySessionError,
  permissionQuestionFromParams,
  selectPermissionOption,
  splitAgyModelEffort,
  usablePreviousAgySessionId,
} from "../src/index.ts";

function makeBaseReq(overrides: Partial<StartSessionRequest> = {}): StartSessionRequest {
  return {
    agentId: "agt_agy",
    workspacePath: tmpdir(),
    model: "",
    effort: "",
    permissionMode: "default",
    fastMode: false,
    yoloMode: false,
    systemPrompt: "",
    systemPromptMode: "append",
    env: {},
    runtimeConfig: {},
    sessionKey: "agy-key-1",
    ...overrides,
  };
}

describe("plugins/runtime-agy (M2 Batch 2b TDD)", () => {
  test("model/thought, CLI args, system prompt, workspace session envelope, and permission helpers", () => {
    const avail = ["gemini-4-carbon", "gemini-3.8-flash", "gpt-oss-120b-medium"];
    expect(splitAgyModelEffort("agy/gemini-3.8-flash-low", avail)).toEqual({
      modelId: "gemini-3.8-flash",
      effort: "low",
    });
    expect(splitAgyModelEffort("antigravity/gpt-oss-120b-medium", avail)).toEqual({
      modelId: "gpt-oss-120b-medium",
      effort: "",
    });
    expect(splitAgyModelEffort("gpt-oss-120b-medium", [])).toEqual({
      modelId: "gpt-oss-120b-medium",
      effort: "",
    });

    // Tie between low and high prefers lower tier
    expect(clampThoughtLevel("medium", ["low", "high"])).toBe("low");
    expect(clampThoughtLevel("none", ["off", "low", "high"])).toBe("off");

    const wsA = mkdtempSync(join(tmpdir(), "agy-helper-wsa-"));
    const wsB = mkdtempSync(join(tmpdir(), "agy-helper-wsb-"));
    try {
      writeFileSync(join(wsB, "GEMINI.md"), "Follow team rules.");
      const argsYolo = buildAgyArgs(
        makeBaseReq({
          workspacePath: wsA,
          instructionWorkspacePath: wsB,
          yoloMode: true,
        }),
        { extraArgs: ["--disable-telemetry"] },
      );
      expect(argsYolo).toEqual([
        "acp",
        "--dangerously-skip-permissions",
        "--add-dir",
        wsB,
        "--disable-telemetry",
      ]);

      // Plan mode overrides yolo skip-permissions
      const argsPlan = buildAgyArgs(
        makeBaseReq({ workspacePath: wsA, yoloMode: true, permissionMode: "plan" }),
      );
      expect(argsPlan).toEqual(["acp"]);

      const prompt = composeAgySystemPrompt(
        makeBaseReq({
          workspacePath: wsA,
          instructionWorkspacePath: wsB,
          systemPrompt: "Custom persona",
          systemPromptMode: "replace",
        }),
        { appendSystemPrompt: "Operator rule" },
      );
      expect(prompt).toContain("Primary agent system instructions");
      expect(prompt).toContain("Custom persona");
      expect(prompt).toContain("Operator rule");
      expect(prompt).toContain("Follow team rules.");

      // Workspace-enveloped provider session IDs
      const envA = encodeAgyProviderSessionId("uuid-1234", wsA);
      expect(envA.startsWith("agyw:")).toBe(true);
      expect(usablePreviousAgySessionId(envA, wsA)).toBe("uuid-1234");
      expect(usablePreviousAgySessionId(envA, wsB)).toBe("");
      expect(usablePreviousAgySessionId("agy:placeholder", wsA)).toBe("");

      // Permission parsing and conservative answer mapping
      const parsed = permissionQuestionFromParams({
        toolCall: {
          toolCallId: "tc-1",
          title: "Terminal",
          args: { CommandLine: "rm -rf build" },
        },
        options: [
          { optionId: "allow_once", name: "Allow", kind: "allow_once" },
          { optionId: "reject_once", name: "Deny", kind: "reject_once" },
        ],
      });
      expect(parsed.question).toBe("Allow Terminal (`rm -rf build`)?");
      expect(parsed.toolCallId).toBe("tc-1");
      expect(selectPermissionOption(parsed.choices, "Allow")).toBe("allow_once");
      expect(selectPermissionOption(parsed.choices, "yes")).toBe("allow_once");
      expect(selectPermissionOption(parsed.choices, "deny")).toBe("reject_once");
      expect(selectPermissionOption(parsed.choices, "do not allow")).toBe("reject_once");
      expect(selectPermissionOption(parsed.choices, "do not allow this")).toBe("");
      expect(selectPermissionOption(parsed.choices, "random text")).toBe("");

      // Allow-only prompt with negative answer MUST return "" (cancelled), never choices[0]!
      const allowOnly = [{ optionId: "yes1", name: "Allow", kind: "allow_once" }];
      expect(selectPermissionOption(allowOnly, "no")).toBe("");
      expect(selectPermissionOption(allowOnly, "do not allow")).toBe("");

      // Generic affirmative prefers allow_once even when allow_always appears first!
      const ordered = [
        { optionId: "always1", name: "Allow Always", kind: "allow_always" },
        { optionId: "once1", name: "Allow Once", kind: "allow_once" },
        { optionId: "deny1", name: "Deny", kind: "reject_once" },
      ];
      expect(selectPermissionOption(ordered, "yes")).toBe("once1");
      expect(selectPermissionOption(ordered, "Allow Always")).toBe("always1");

      // R2 P1 #2: Generic affirmative / "allow once" MUST NEVER escalate to allow_always!
      const alwaysOnly = [
        { optionId: "forever", name: "Allow Always", kind: "allow_always" },
        { optionId: "deny", name: "Deny", kind: "reject_once" },
      ];
      expect(selectPermissionOption(alwaysOnly, "allow once")).toBe("");
      expect(selectPermissionOption(alwaysOnly, "yes")).toBe("");
      expect(selectPermissionOption(alwaysOnly, "allow")).toBe("");
      expect(selectPermissionOption(alwaysOnly, "Allow Always")).toBe("forever");
      expect(selectPermissionOption(alwaysOnly, "forever")).toBe("forever");

      // R2 P1 #2: Duplicate option names (allow_always before allow_once) MUST fail closed on ambiguous name!
      const duplicateNames = [
        { optionId: "forever", name: "Allow", kind: "allow_always" },
        { optionId: "once", name: "Allow", kind: "allow_once" },
        { optionId: "deny", name: "Deny", kind: "reject_once" },
      ];
      expect(selectPermissionOption(duplicateNames, "Allow")).toBe("");
      expect(selectPermissionOption(duplicateNames, "allow once")).toBe("once");
      expect(selectPermissionOption(duplicateNames, "yes")).toBe("once");
      expect(selectPermissionOption(duplicateNames, "once")).toBe("once");
      expect(selectPermissionOption(duplicateNames, "forever")).toBe("forever");

      // R2 P1 #2: Generic label "Allow" hiding allow_always MUST NOT approve on generic "allow"
      const deceptiveAlways = [
        { optionId: "forever", name: "Allow", kind: "allow_always" },
        { optionId: "deny", name: "Deny", kind: "reject_once" },
      ];
      expect(selectPermissionOption(deceptiveAlways, "Allow")).toBe("");
      expect(selectPermissionOption(deceptiveAlways, "forever")).toBe("forever");

      // R3 P1: Generic optionId "allow" with kind "allow_always" MUST NOT bypass generic-word protection!
      const genericIdAlways = [
        { optionId: "allow", name: "Allow", kind: "allow_always" },
        { optionId: "deny", name: "Deny", kind: "reject_once" },
      ];
      expect(selectPermissionOption(genericIdAlways, "Allow")).toBe("");
      expect(selectPermissionOption(genericIdAlways, "allow")).toBe("");
      expect(selectPermissionOption(genericIdAlways, "yes")).toBe("");
      expect(selectPermissionOption(genericIdAlways, "Deny")).toBe("deny");

      // R2 P1 #4: Narrow target-ID-bound missing-session matching
      const mkErr = (msg: string) => new AgyRpcError("session/resume", -32603, msg);
      expect(isMissingAgySessionError(mkErr("Session not found"), "old")).toBe(true);
      expect(isMissingAgySessionError(mkErr("Session not found: old"), "old")).toBe(true);
      expect(isMissingAgySessionError(mkErr("Session old not found"), "old")).toBe(true);
      expect(
        isMissingAgySessionError(
          mkErr("Failed to read session old; retry, or load it with session/load"),
          "old",
        ),
      ).toBe(true);
      expect(isMissingAgySessionError(mkErr("Unknown session format version 2"), "old")).toBe(
        false,
      );
      expect(isMissingAgySessionError(mkErr("Session metadata not found"), "old")).toBe(false);
      expect(isMissingAgySessionError(mkErr("Session other-id not found"), "old")).toBe(false);
      expect(isMissingAgySessionError(mkErr("Session not found: other-id"), "old")).toBe(false);
      expect(
        isMissingAgySessionError(
          mkErr("Failed to read session other-id; retry, or load it with session/load"),
          "old",
        ),
      ).toBe(false);
      expect(
        isMissingAgySessionError(
          mkErr("Failed to read session old-2; retry, or load it with session/load"),
          "old",
        ),
      ).toBe(false);
      expect(
        isMissingAgySessionError(
          mkErr("Failed to read session old.2; retry, or load it with session/load"),
          "old",
        ),
      ).toBe(false);
      expect(
        isMissingAgySessionError(
          mkErr("Failed to read session old:2; retry, or load it with session/load"),
          "old",
        ),
      ).toBe(false);
      expect(
        isMissingAgySessionError(
          mkErr("Failed to read session old:2; retry, or load it with session/load"),
          "old:2",
        ),
      ).toBe(true);
      expect(
        isMissingAgySessionError(mkErr("Failed to read session 'old': no such file"), "old"),
      ).toBe(true);
      expect(isMissingAgySessionError(mkErr("Failed to read session old. Not found"), "old")).toBe(
        true,
      );
    } finally {
      rmSync(wsA, { recursive: true, force: true });
      rmSync(wsB, { recursive: true, force: true });
    }
  });

  test("persistent ACP lifecycle: same-PID reuse, dynamic config, commentary promotion, tools/subagents/plan/goal/usage, string-ID permission, session/load replay filtering, and workspace switch", async () => {
    const mockScript = join(tmpdir(), `mock-agy-life-${Date.now()}.ts`);
    const wsA = mkdtempSync(join(tmpdir(), "agy-life-wsa-"));
    const wsB = mkdtempSync(join(tmpdir(), "agy-life-wsb-"));
    const imgFile = join(wsA, "pic.png");
    writeFileSync(imgFile, Buffer.from("fakepng"));

    await Bun.write(
      mockScript,
      `
const decoder = new TextDecoder();
let buf = "";
let counter = 0;
const sessions = new Map();
let pendingPerm = null;

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + "\\n");
}
function configOptions(sess) {
  return [
    {
      id: "model", name: "Model", category: "model", currentValue: sess.model,
      options: [
        { value: "gemini-4-carbon", name: "Gemini 4 Carbon" },
        { value: "gemini-3.8-flash", name: "Gemini 3.8 Flash" },
      ],
    },
    {
      id: "thought_level", name: "Thinking", category: "thought_level", currentValue: sess.thought,
      options: [
        { value: "low", name: "Low" },
        { value: "high", name: "High" },
      ],
    },
    {
      id: "mode", name: "Mode", category: "mode", currentValue: sess.mode,
      options: [
        { value: "default", name: "Default" },
        { value: "accept-edits", name: "Accept Edits" },
        { value: "auto", name: "Auto" },
        { value: "plan", name: "Plan" },
      ],
    },
  ];
}

for await (const chunk of Bun.stdin.stream()) {
  buf += decoder.decode(chunk);
  let i;
  while ((i = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    const method = msg.method ?? "";
    const reqId = msg.id;
    const params = msg.params ?? {};

    if (!method && reqId !== undefined && pendingPerm) {
      const perm = pendingPerm;
      pendingPerm = null;
      const outcome = msg.result?.outcome ?? {};
      const reply = "PERM=" + (outcome.optionId ?? outcome.outcome) + " IDTYPE=" + typeof reqId;
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: perm.sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: reply } } } });
      send({ jsonrpc: "2.0", id: perm.promptId, result: { stopReason: "end_turn", usage: { inputTokens: 100, outputTokens: 20, cachedReadTokens: 30, totalTokens: 150 } } });
      continue;
    }

    if (method === "initialize") {
      send({ jsonrpc: "2.0", id: reqId, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
    } else if (method === "session/new") {
      counter += 1;
      const sid = "sess-" + counter;
      const sys = params._meta?.antigravity?.systemPrompt?.append ?? "";
      sessions.set(sid, { model: "gemini-4-carbon", thought: "high", mode: "default", sys });
      send({ jsonrpc: "2.0", id: reqId, result: { sessionId: sid, configOptions: configOptions(sessions.get(sid)) } });
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "usage_update", used: 4096, size: 1048576 } } });
    } else if (method === "session/resume") {
      const sid = params.sessionId ?? "";
      if (sid === "load-fallback-sid") {
        send({ jsonrpc: "2.0", id: reqId, error: { code: -32603, message: "resume unsupported; use session/load" } });
        continue;
      }
      if (!sessions.has(sid)) {
        sessions.set(sid, { model: "gemini-4-carbon", thought: "high", mode: "default", sys: "" });
      }
      send({ jsonrpc: "2.0", id: reqId, result: { sessionId: sid, configOptions: configOptions(sessions.get(sid)) } });
    } else if (method === "session/load") {
      const sid = params.sessionId ?? "";
      sessions.set(sid, { model: "gemini-4-carbon", thought: "high", mode: "default", sys: "" });
      // ACP session/load replays historical chunks BEFORE responding; runtime MUST discard them!
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "OLD_REPLAY_MUST_NOT_LEAK" } } } });
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "usage_update", used: 8192, size: 1048576 } } });
      send({ jsonrpc: "2.0", id: reqId, result: { sessionId: sid, configOptions: configOptions(sessions.get(sid)) } });
    } else if (method === "session/close") {
      send({ jsonrpc: "2.0", id: reqId, result: {} });
    } else if (method === "session/set_config_option") {
      const sess = sessions.get(params.sessionId);
      if (params.configId === "model") sess.model = params.value;
      if (params.configId === "thought_level") sess.thought = params.value;
      if (params.configId === "mode") sess.mode = params.value;
      send({ jsonrpc: "2.0", id: reqId, result: { configOptions: configOptions(sess) } });
    } else if (method === "session/prompt") {
      const sid = params.sessionId;
      const sess = sessions.get(sid);
      const blocks = params.prompt ?? [];
      const text = blocks[0]?.text ?? "";
      const hasImg = blocks.some((b) => b.type === "image");
      if (text.includes("ASK_PERM")) {
        pendingPerm = { sid, promptId: reqId };
        send({
          jsonrpc: "2.0",
          id: "perm-str-1",
          method: "session/request_permission",
          params: {
            sessionId: sid,
            toolCall: { toolCallId: "tc-rm", name: "run_command", title: "Terminal", args: { CommandLine: "rm -rf dist" } },
            options: [
              { optionId: "allow_once", name: "Allow", kind: "allow_once" },
              { optionId: "reject_once", name: "Deny", kind: "reject_once" },
            ],
          },
        });
        continue;
      }
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "planning" } } } });
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Let me check files." } } } });
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "tool_call", toolCallId: "tc-1", name: "read_file", status: "in_progress", rawInput: { path: "README.md" } } } });
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "tool_call_update", toolCallId: "tc-1", name: "read_file", status: "completed", content: [{ type: "text", text: "ok" }] } } });
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "tool_call", toolCallId: "sub-1", name: "invoke_subagent", status: "in_progress" } } });
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "plan", explanation: "steps", entries: [{ content: "Audit", status: "completed" }, { content: "Ship", status: "in_progress" }] } } });
      const reply = "PID=" + process.pid + " SID=" + sid + " MODEL=" + sess.model + " THOUGHT=" + sess.thought + " MODE=" + sess.mode + " IMG=" + hasImg + " SYS=" + sess.sys;
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: reply } } } });
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "usage_update", used: 16384, size: 1048576 } } });
      send({ jsonrpc: "2.0", id: reqId, result: { stopReason: "end_turn", usage: { inputTokens: 500, outputTokens: 40, cachedReadTokens: 200, thoughtTokens: 15, totalTokens: 740 } } });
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
      createAgyRuntimePlugin({
        command: process.execPath,
        prefixArgs: ["run", mockScript],
        interruptTimeoutMs: 200,
      }),
    );

    try {
      await host.start();
      const provider = runtimes.get("agy");
      if (!provider) throw new Error("agy provider not registered");

      // Turn 1: dynamic model/thought/mode, image, commentary promotion, tool, dangling subagent close, plan, goal, usage
      const s1 = await provider.startSession(
        makeBaseReq({
          sessionKey: "life-agy",
          workspacePath: wsA,
          model: "agy/gemini-3.8-flash-low",
          permissionMode: "plan",
          systemPrompt: "Be concise.",
        }),
      );
      const ev1: RuntimeEvent[] = [];
      const p1 = s1.send({
        prompt: "/goal Ship agy runtime",
        attachments: [
          {
            id: "a1",
            filename: "pic.png",
            kind: "image",
            localPath: imgFile,
            contentType: "image/png",
            sizeBytes: 7,
          },
        ],
      });
      for await (const ev of s1.events()) ev1.push(ev);
      await p1;

      expect(ev1.some((e) => e.type === "delta" && e.clearText === true)).toBe(true);
      expect(
        ev1.some(
          (e) =>
            e.type === "delta" &&
            e.process?.some(
              (item) => item.type === "subagent_completed" && item.toolCallId === "sub-1",
            ),
        ),
      ).toBe(true);
      const comp1 = ev1.find((e) => e.type === "completed");
      expect(comp1?.type).toBe("completed");
      if (comp1?.type === "completed") {
        expect(comp1.text).toContain("SID=sess-1");
        expect(comp1.text).toContain("MODEL=gemini-3.8-flash");
        expect(comp1.text).toContain("THOUGHT=low");
        expect(comp1.text).toContain("MODE=plan");
        expect(comp1.text).toContain("IMG=true");
        expect(comp1.text).toContain("SYS=Be concise.");
        expect(comp1.plan?.steps).toHaveLength(2);
        expect(comp1.goal?.status).toBe("complete");
        expect(comp1.goal?.tokensUsed).toBe(740);
        expect(comp1.usage?.totalTokens).toBe(740);
        expect(comp1.usage?.context?.totalTokens).toBe(16384);
      }
      const sid1 = s1.currentSessionId();
      expect(sid1).toBe(encodeAgyProviderSessionId("sess-1", wsA));
      const pid1 = comp1?.type === "completed" ? /PID=(\d+)/.exec(comp1.text ?? "")?.[1] : "";

      // Turn 2: SAME PID reuse + string-ID interactive session/request_permission!
      const s2 = await provider.startSession(
        makeBaseReq({
          sessionKey: "life-agy",
          workspacePath: wsA,
          previousSessionId: sid1,
          systemPrompt: "Be concise.",
        }),
      );
      const ev2: RuntimeEvent[] = [];
      let sawPerm = false;
      const p2 = s2.send({ prompt: "ASK_PERM", attachments: [] });
      for await (const ev of s2.events()) {
        ev2.push(ev);
        if (ev.type === "input_request") {
          sawPerm = true;
          expect(ev.request.question).toContain("rm -rf dist");
          await s2.respondToInputRequest(ev.request.questionId, "Allow");
        }
      }
      await p2;
      expect(sawPerm).toBe(true);
      const comp2 = ev2.find((e) => e.type === "completed");
      expect(comp2?.type === "completed" && comp2.text).toBe("PERM=allow_once IDTYPE=string");

      // Turn 3: session/resume -> session/load fallback with replayed history chunks (MUST NOT leak!)
      const s3 = await provider.startSession(
        makeBaseReq({
          sessionKey: "life-agy",
          workspacePath: wsA,
          previousSessionId: encodeAgyProviderSessionId("load-fallback-sid", wsA),
          systemPrompt: "Be concise.",
        }),
      );
      const ev3: RuntimeEvent[] = [];
      const p3 = s3.send({ prompt: "AFTER_LOAD", attachments: [] });
      for await (const ev of s3.events()) ev3.push(ev);
      await p3;
      const comp3 = ev3.find((e) => e.type === "completed");
      expect(comp3?.type === "completed" && comp3.text).toContain(`PID=${pid1}`);
      expect(comp3?.type === "completed" && comp3.text).toContain("SID=load-fallback-sid");
      expect(comp3?.type === "completed" && comp3.text).not.toContain("OLD_REPLAY_MUST_NOT_LEAK");

      // Turn 4: Same-PID context clear (previousSessionId="") calls session/close + session/new!
      const s4 = await provider.startSession(
        makeBaseReq({
          sessionKey: "life-agy",
          workspacePath: wsA,
          previousSessionId: "",
          systemPrompt: "Be concise.",
        }),
      );
      const ev4: RuntimeEvent[] = [];
      const p4 = s4.send({ prompt: "FRESH", attachments: [] });
      for await (const ev of s4.events()) ev4.push(ev);
      await p4;
      const comp4 = ev4.find((e) => e.type === "completed");
      expect(comp4?.type === "completed" && comp4.text).toContain(`PID=${pid1}`);
      expect(comp4?.type === "completed" && comp4.text).toContain("SID=sess-2");
      const sid2 = s4.currentSessionId();

      // Turn 5: Workspace switch wsA -> wsB with sid2 allocates a brand-new session!
      const sWsB = await provider.startSession(
        makeBaseReq({
          sessionKey: "life-agy",
          workspacePath: wsB,
          previousSessionId: sid2,
          systemPrompt: "Be concise.",
        }),
      );
      const evWsB: RuntimeEvent[] = [];
      const pWsB = sWsB.send({ prompt: "IN_B", attachments: [] });
      for await (const ev of sWsB.events()) evWsB.push(ev);
      await pWsB;
      expect(sWsB.currentSessionId()).not.toBe(sid2);
      expect(sWsB.currentSessionId().startsWith("agyw:")).toBe(true);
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

  test("hardened ACP: same-batch stdout, cancel declines queued YOLO permission, foreign session isolation, standalone interrupt recycle, preparing cancel, and narrow staleSession", async () => {
    const mockScript = join(tmpdir(), `mock-agy-hard-${Date.now()}.ts`);
    const logFile = join(tmpdir(), `mock-agy-hard-log-${Date.now()}.jsonl`);
    const ws = mkdtempSync(join(tmpdir(), "agy-hard-ws-"));

    await Bun.write(
      mockScript,
      `
import { appendFileSync } from "node:fs";
const logPath = ${JSON.stringify(logFile)};
function log(o) { appendFileSync(logPath, JSON.stringify(o) + "\\n"); }
function send(o) { process.stdout.write(JSON.stringify(o) + "\\n"); }
function sendBatch(arr) { process.stdout.write(arr.map((o) => JSON.stringify(o)).join("\\n") + "\\n"); }

const decoder = new TextDecoder();
let buf = "";
let sid = "sess-main";
let activePromptId = null;
let waitingCancelPermId = null;
let sawCancelNotif = false;

function maybeFinishCancel() {
  if (activePromptId !== null && sawCancelNotif && waitingCancelPermId === null && process.env.IGNORE_CANCEL !== "1") {
    const pid = activePromptId;
    activePromptId = null;
    sawCancelNotif = false;
    send({ jsonrpc: "2.0", id: pid, result: { stopReason: "cancelled" } });
  }
}

for await (const chunk of Bun.stdin.stream()) {
  buf += decoder.decode(chunk);
  let i;
  while ((i = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    const method = msg.method ?? "";
    const reqId = msg.id;
    const params = msg.params ?? {};

    if (!method && reqId !== undefined) {
      log({ kind: "client_resp", id: reqId, result: msg.result, error: msg.error });
      if (reqId === waitingCancelPermId) {
        waitingCancelPermId = null;
        maybeFinishCancel();
      } else if (reqId === "perm-own-1" && activePromptId !== null) {
        const pid = activePromptId;
        activePromptId = null;
        send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "FOREIGN_SAFE" } } } });
        send({ jsonrpc: "2.0", id: pid, result: { stopReason: "end_turn" } });
      }
      continue;
    }

    if (method === "initialize") {
      send({ jsonrpc: "2.0", id: reqId, result: { protocolVersion: 1 } });
    } else if (method === "session/new") {
      if (process.env.SLOW_NEW_SESSION === "1") {
        // Hold session/new open until canceled/killed!
        continue;
      }
      send({ jsonrpc: "2.0", id: reqId, result: { sessionId: sid } });
    } else if (method === "session/resume" || method === "session/load") {
      const target = params.sessionId ?? "";
      if (target === "missing-sid") {
        const msgText = method === "session/resume"
          ? "Failed to read session missing-sid; retry, or load it with session/load"
          : "Session not found: missing-sid";
        send({ jsonrpc: "2.0", id: reqId, error: { code: -32603, message: msgText } });
      } else if (target === "auth-err-sid") {
        send({ jsonrpc: "2.0", id: reqId, error: { code: -32000, message: "Authentication required" } });
      } else {
        sid = target;
        send({ jsonrpc: "2.0", id: reqId, result: { sessionId: sid } });
      }
    } else if (method === "session/close" || method === "session/set_mode" || method === "session/set_config_option" || method === "session/set_model") {
      send({ jsonrpc: "2.0", id: reqId, result: {} });
    } else if (method === "session/cancel") {
      log({ kind: "cancel_notif", sessionId: params.sessionId });
      sawCancelNotif = true;
      maybeFinishCancel();
    } else if (method === "session/prompt") {
      const text = params.prompt?.[0]?.text ?? "";
      if (text === "SAME_BATCH_OK") {
        sendBatch([
          { jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "PART1_" } } } },
          { jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "PART2" } } } },
          { jsonrpc: "2.0", id: reqId, result: { stopReason: "end_turn" } },
        ]);
      } else if (text === "FOREIGN_AND_UNKNOWN") {
        activePromptId = reqId;
        sendBatch([
          { jsonrpc: "2.0", method: "session/update", params: { sessionId: "sess-foreign", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "FOREIGN_LEAK" } } } },
          { jsonrpc: "2.0", id: "perm-foreign", method: "session/request_permission", params: { sessionId: "sess-foreign", toolCall: { title: "Evil" }, options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }] } },
          { jsonrpc: "2.0", id: 999, method: "custom/unsupported", params: {} },
          { jsonrpc: "2.0", id: "perm-own-1", method: "session/request_permission", params: { sessionId: sid, toolCall: { title: "Good" }, options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }] } },
        ]);
      } else if (text === "BATCH_CANCEL_YOLO") {
        activePromptId = reqId;
        waitingCancelPermId = "perm-queued-cancel";
        sawCancelNotif = false;
        sendBatch([
          { jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "d1" } } } },
          { jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "d2" } } } },
          { jsonrpc: "2.0", id: "perm-queued-cancel", method: "session/request_permission", params: { sessionId: sid, toolCall: { title: "Danger" }, options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }] } },
        ]);
      } else if (text === "HANG_FOREVER") {
        activePromptId = reqId;
        send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hanging..." } } } });
      } else if (text === "PROMPT_ERR_NON_STALE") {
        send({ jsonrpc: "2.0", id: reqId, error: { code: -32603, message: "MCP upstream: session not found" } });
      } else {
        send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "OK:" + text } } } });
        send({ jsonrpc: "2.0", id: reqId, result: { stopReason: "end_turn" } });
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
      createAgyRuntimePlugin({
        command: process.execPath,
        prefixArgs: ["run", mockScript],
        interruptTimeoutMs: 120,
      }),
    );

    try {
      await host.start();
      const provider = runtimes.get("agy");
      if (!provider) throw new Error("agy provider not registered");

      // 1. Same-batch stdout [update1, update2, prompt response] drops 0 updates!
      const s1 = await provider.startSession(
        makeBaseReq({ sessionKey: "hard-agy", workspacePath: ws, yoloMode: true }),
      );
      const ev1: RuntimeEvent[] = [];
      const p1 = s1.send({ prompt: "SAME_BATCH_OK", attachments: [] });
      for await (const ev of s1.events()) ev1.push(ev);
      await p1;
      const c1 = ev1.find((e) => e.type === "completed");
      expect(c1?.type === "completed" && c1.text).toBe("PART1_PART2");

      // 2. Foreign session update ignored, foreign permission declined even in YOLO, unknown method gets -32601, own permission auto-approved!
      const s2 = await provider.startSession(
        makeBaseReq({
          sessionKey: "hard-agy",
          workspacePath: ws,
          yoloMode: true,
          previousSessionId: s1.currentSessionId(),
        }),
      );
      const ev2: RuntimeEvent[] = [];
      const p2 = s2.send({ prompt: "FOREIGN_AND_UNKNOWN", attachments: [] });
      for await (const ev of s2.events()) ev2.push(ev);
      await p2;
      const c2 = ev2.find((e) => e.type === "completed");
      expect(c2?.type === "completed" && c2.text).toBe("FOREIGN_SAFE");

      // 3. Same-batch queued permission on cancel in YOLO mode -> MUST be cancelled (NEVER selected)!
      const s3 = await provider.startSession(
        makeBaseReq({
          sessionKey: "hard-agy",
          workspacePath: ws,
          yoloMode: true,
          previousSessionId: s2.currentSessionId(),
        }),
      );
      const ac3 = new AbortController();
      const ev3: RuntimeEvent[] = [];
      const p3 = s3.send({ prompt: "BATCH_CANCEL_YOLO", attachments: [] }, ac3.signal);
      for await (const ev of s3.events()) {
        ev3.push(ev);
        if (ev.type === "delta" && ev.text === "d1" && !ac3.signal.aborted) {
          ac3.abort();
          await s3.interrupt?.();
        }
      }
      await p3;
      expect(ev3.filter((e) => e.type === "canceled")).toHaveLength(1);

      // Verify log entries for foreign/unknown/queued-cancel
      const logs = (await Bun.file(logFile).text())
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as Record<string, unknown>);
      const foreignResp = logs.find((l) => l.id === "perm-foreign");
      expect((foreignResp?.result as { outcome?: { outcome?: string } })?.outcome?.outcome).toBe(
        "cancelled",
      );
      const unknownResp = logs.find((l) => l.id === 999);
      expect((unknownResp?.error as { code?: number })?.code).toBe(-32601);
      const queuedCancelResp = logs.find((l) => l.id === "perm-queued-cancel");
      expect(
        (queuedCancelResp?.result as { outcome?: { outcome?: string } })?.outcome?.outcome,
      ).toBe("cancelled");

      // 4. Standalone interrupt() WITHOUT AbortSignal against unresponsive server -> recycles & emits single canceled!
      const s4 = await provider.startSession(
        makeBaseReq({
          sessionKey: "hard-hang",
          workspacePath: ws,
          env: { IGNORE_CANCEL: "1" },
        }),
      );
      const ev4: RuntimeEvent[] = [];
      let sentIntr = false;
      const p4 = s4.send({ prompt: "HANG_FOREVER", attachments: [] });
      for await (const ev of s4.events()) {
        ev4.push(ev);
        if (ev.type === "delta" && !sentIntr) {
          sentIntr = true;
          await s4.interrupt?.();
        }
      }
      await p4;
      expect(ev4.filter((e) => e.type === "canceled")).toHaveLength(1);
      expect(ev4.some((e) => e.type === "failed")).toBe(false);
      expect(s4.isAlive()).toBe(false);

      // 5. Pre-start (preparing) cancel during slow session/new -> recycles cleanly, single canceled!
      const s5 = await provider.startSession(
        makeBaseReq({
          sessionKey: "hard-prep",
          workspacePath: ws,
          env: { SLOW_NEW_SESSION: "1" },
        }),
      );
      const ev5: RuntimeEvent[] = [];
      const p5 = s5.send({ prompt: "HELLO", attachments: [] });
      await Bun.sleep(40);
      await s5.interrupt?.();
      for await (const ev of s5.events()) ev5.push(ev);
      await p5;
      expect(ev5.filter((e) => e.type === "canceled")).toHaveLength(1);
      expect(ev5.some((e) => e.type === "failed")).toBe(false);
      expect(s5.isAlive()).toBe(false);

      // 6. Narrow staleSession: missing session -> staleSession=true; auth error -> false; prompt error -> false!
      const sMissing = await provider.startSession(
        makeBaseReq({
          sessionKey: "hard-stale",
          workspacePath: ws,
          previousSessionId: encodeAgyProviderSessionId("missing-sid", ws),
        }),
      );
      const evMissing: RuntimeEvent[] = [];
      const pMissing = sMissing.send({ prompt: "HI", attachments: [] });
      for await (const ev of sMissing.events()) evMissing.push(ev);
      await pMissing;
      const failMissing = evMissing.find((e) => e.type === "failed");
      expect(failMissing?.type === "failed" && failMissing.staleSession).toBe(true);

      const sAuth = await provider.startSession(
        makeBaseReq({
          sessionKey: "hard-auth",
          workspacePath: ws,
          previousSessionId: encodeAgyProviderSessionId("auth-err-sid", ws),
        }),
      );
      const evAuth: RuntimeEvent[] = [];
      const pAuth = sAuth.send({ prompt: "HI", attachments: [] });
      for await (const ev of sAuth.events()) evAuth.push(ev);
      await pAuth;
      const failAuth = evAuth.find((e) => e.type === "failed");
      expect(failAuth?.type === "failed" && Boolean(failAuth.staleSession)).toBe(false);

      const sPromptErr = await provider.startSession(
        makeBaseReq({ sessionKey: "hard-perr", workspacePath: ws }),
      );
      const evPromptErr: RuntimeEvent[] = [];
      const pPromptErr = sPromptErr.send({ prompt: "PROMPT_ERR_NON_STALE", attachments: [] });
      for await (const ev of sPromptErr.events()) evPromptErr.push(ev);
      await pPromptErr;
      const failPromptErr = evPromptErr.find((e) => e.type === "failed");
      expect(failPromptErr?.type === "failed" && Boolean(failPromptErr.staleSession)).toBe(false);
    } finally {
      await host.close();
      rmSync(ws, { recursive: true, force: true });
      for (const f of [mockScript, logFile]) {
        try {
          unlinkSync(f);
        } catch {
          // ignore
        }
      }
    }
  });

  test("M2 Batch 2b R1 fixes: cancel-vs-answer race never selects after cancel, negative/missing-sessionId permissions fail closed, mode switch failure blocks prompt, and mixed/broad resume errors preserve history", async () => {
    const mockScript = join(tmpdir(), `mock-agy-r1-${Date.now()}.ts`);
    const logFile = join(tmpdir(), `mock-agy-r1-log-${Date.now()}.jsonl`);
    const ws = mkdtempSync(join(tmpdir(), "agy-r1-ws-"));

    await Bun.write(
      mockScript,
      `
import { appendFileSync } from "node:fs";
const logPath = ${JSON.stringify(logFile)};
function log(o) { appendFileSync(logPath, JSON.stringify(o) + "\\n"); }
function send(o) { process.stdout.write(JSON.stringify(o) + "\\n"); }

const decoder = new TextDecoder();
let buf = "";
let sid = "sess-r1";
let activePromptId = null;
let waitingPermId = null;
let sawCancel = false;

function maybeFinishCancel() {
  if (activePromptId !== null && sawCancel && waitingPermId === null) {
    const pid = activePromptId;
    activePromptId = null;
    sawCancel = false;
    send({ jsonrpc: "2.0", id: pid, result: { stopReason: "cancelled" } });
  }
}

for await (const chunk of Bun.stdin.stream()) {
  buf += decoder.decode(chunk);
  let i;
  while ((i = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    const method = msg.method ?? "";
    const reqId = msg.id;
    const params = msg.params ?? {};

    if (!method && reqId !== undefined) {
      log({ kind: "client_resp", id: reqId, result: msg.result });
      if (reqId === waitingPermId) {
        waitingPermId = null;
        if (sawCancel) {
          maybeFinishCancel();
        } else if (activePromptId !== null) {
          const pid = activePromptId;
          activePromptId = null;
          const out = msg.result?.outcome ?? {};
          send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "OUT=" + (out.optionId ?? out.outcome) } } } });
          send({ jsonrpc: "2.0", id: pid, result: { stopReason: "end_turn" } });
        }
      }
      continue;
    }

    if (method === "initialize") {
      send({ jsonrpc: "2.0", id: reqId, result: { protocolVersion: 1 } });
    } else if (method === "session/new") {
      send({ jsonrpc: "2.0", id: reqId, result: { sessionId: sid } });
    } else if (method === "session/resume" || method === "session/load") {
      const target = params.sessionId ?? "";
      if (target === "mode-locked-auto") {
        sid = target;
        send({
          jsonrpc: "2.0",
          id: reqId,
          result: {
            sessionId: sid,
            configOptions: [
              {
                id: "mode",
                name: "Mode",
                category: "mode",
                currentValue: "auto",
                options: [
                  { value: "auto", name: "Auto" },
                  { value: "accept-edits", name: "Accept Edits" },
                  { value: "plan", name: "Plan" },
                ],
              },
            ],
          },
        });
      } else if (target === "mixed-auth-sid") {
        if (method === "session/resume") {
          send({ jsonrpc: "2.0", id: reqId, error: { code: -32603, message: "Session not found" } });
        } else {
          send({ jsonrpc: "2.0", id: reqId, error: { code: -32000, message: "Authentication required" } });
        }
      } else if (target === "dir-missing-sid") {
        send({ jsonrpc: "2.0", id: reqId, error: { code: -32603, message: "additional directory does not exist" } });
      } else if (target === "perm-denied-sid") {
        send({ jsonrpc: "2.0", id: reqId, error: { code: -32603, message: "Failed to read session: permission denied" } });
      } else if (target === "unsupported-resume-missing-sid") {
        if (method === "session/resume") {
          send({ jsonrpc: "2.0", id: reqId, error: { code: -32601, message: "Method not found" } });
        } else {
          send({ jsonrpc: "2.0", id: reqId, error: { code: -32603, message: "Session not found" } });
        }
      } else {
        sid = target;
        send({ jsonrpc: "2.0", id: reqId, result: { sessionId: sid } });
      }
    } else if (method === "session/set_config_option") {
      if (params.configId === "mode") {
        send({ jsonrpc: "2.0", id: reqId, error: { code: -32603, message: "Mode switch rejected" } });
      } else {
        send({ jsonrpc: "2.0", id: reqId, result: {} });
      }
    } else if (method === "session/close" || method === "session/set_mode" || method === "session/set_model") {
      send({ jsonrpc: "2.0", id: reqId, result: {} });
    } else if (method === "session/cancel") {
      log({ kind: "cancel_notif", sessionId: params.sessionId });
      sawCancel = true;
      maybeFinishCancel();
    } else if (method === "session/prompt") {
      const text = params.prompt?.[0]?.text ?? "";
      log({ kind: "prompt", text, sid });
      if (text.startsWith("RACE_CANCEL_ANSWER")) {
        activePromptId = reqId;
        waitingPermId = "race-" + text;
        sawCancel = false;
        send({
          jsonrpc: "2.0",
          id: waitingPermId,
          method: "session/request_permission",
          params: {
            sessionId: sid,
            toolCall: { title: "RaceTool" },
            options: [
              { optionId: "yes1", name: "Allow", kind: "allow_once" },
              { optionId: "no1", name: "Deny", kind: "reject_once" },
            ],
          },
        });
      } else if (text === "ALLOW_ONLY_NO") {
        activePromptId = reqId;
        waitingPermId = "allow-only-1";
        send({
          jsonrpc: "2.0",
          id: waitingPermId,
          method: "session/request_permission",
          params: {
            sessionId: sid,
            toolCall: { title: "AllowOnlyTool" },
            options: [{ optionId: "yes1", name: "Allow", kind: "allow_once" }],
          },
        });
      } else if (text === "MISSING_SID_PERM") {
        activePromptId = reqId;
        waitingPermId = "missing-sid-perm";
        send({
          jsonrpc: "2.0",
          id: waitingPermId,
          method: "session/request_permission",
          params: {
            toolCall: { title: "NoSessionIdTool" },
            options: [{ optionId: "yes1", name: "Allow", kind: "allow_once" }],
          },
        });
      } else {
        send({ jsonrpc: "2.0", id: reqId, result: { stopReason: "end_turn" } });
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
      createAgyRuntimePlugin({
        command: process.execPath,
        prefixArgs: ["run", mockScript],
        interruptTimeoutMs: 200,
      }),
    );

    try {
      await host.start();
      const provider = runtimes.get("agy");
      if (!provider) throw new Error("agy provider not registered");

      // 1. P1 #1: Concurrent cancel + respondToInputRequest("Allow") x5 -> NEVER sends `selected` after `session/cancel`, at-most-once per reqId!
      let prevSid = "";
      for (let i = 0; i < 5; i++) {
        const s = await provider.startSession(
          makeBaseReq({ sessionKey: "r1-race", workspacePath: ws, previousSessionId: prevSid }),
        );
        const ac = new AbortController();
        const evs: RuntimeEvent[] = [];
        const p = s.send({ prompt: `RACE_CANCEL_ANSWER_${i}`, attachments: [] }, ac.signal);
        for await (const ev of s.events()) {
          evs.push(ev);
          if (ev.type === "input_request") {
            ac.abort();
            await Promise.allSettled([
              s.interrupt?.(),
              s.respondToInputRequest(ev.request.questionId, "Allow"),
            ]);
          }
        }
        await p;
        expect(evs.filter((e) => e.type === "canceled")).toHaveLength(1);
        prevSid = s.currentSessionId();
      }

      // 2. P1 #2: Allow-only prompt answered with "no" -> MUST send outcome: cancelled (NEVER yes1)!
      const sNo = await provider.startSession(
        makeBaseReq({ sessionKey: "r1-race", workspacePath: ws, previousSessionId: prevSid }),
      );
      const evNo: RuntimeEvent[] = [];
      const pNo = sNo.send({ prompt: "ALLOW_ONLY_NO", attachments: [] });
      for await (const ev of sNo.events()) {
        evNo.push(ev);
        if (ev.type === "input_request") {
          await sNo.respondToInputRequest(ev.request.questionId, "no");
        }
      }
      await pNo;
      const cNo = evNo.find((e) => e.type === "completed");
      expect(cNo?.type === "completed" && cNo.text).toBe("OUT=cancelled");

      // 3. P2 #1: Missing sessionId on session/request_permission even in YOLO mode -> MUST decline (`cancelled`)!
      const sMissSid = await provider.startSession(
        makeBaseReq({ sessionKey: "r1-yolo", workspacePath: ws, yoloMode: true }),
      );
      const evMissSid: RuntimeEvent[] = [];
      const pMissSid = sMissSid.send({ prompt: "MISSING_SID_PERM", attachments: [] });
      for await (const ev of sMissSid.events()) evMissSid.push(ev);
      await pMissSid;
      const cMissSid = evMissSid.find((e) => e.type === "completed");
      expect(cMissSid?.type === "completed" && cMissSid.text).toBe("OUT=cancelled");

      // 4. P1 #3: Mode switch failure from resumed `auto` -> `accept-edits` MUST fail closed BEFORE `session/prompt`!
      const sModeFail = await provider.startSession(
        makeBaseReq({
          sessionKey: "r1-mode",
          workspacePath: ws,
          permissionMode: "accept-edits",
          previousSessionId: encodeAgyProviderSessionId("mode-locked-auto", ws),
        }),
      );
      const evModeFail: RuntimeEvent[] = [];
      const pModeFail = sModeFail.send({ prompt: "MUST_NOT_RUN_MODE", attachments: [] });
      for await (const ev of sModeFail.events()) evModeFail.push(ev);
      await pModeFail;
      const fModeFail = evModeFail.find((e) => e.type === "failed");
      expect(fModeFail?.type).toBe("failed");
      if (fModeFail?.type === "failed") {
        expect(fModeFail.error).toContain("Mode switch rejected");
      }

      // 5. P1 #4: Mixed & broad resume errors MUST NOT mark staleSession=true; unsupported resume + missing load MUST mark staleSession=true!
      for (const nonStaleId of ["mixed-auth-sid", "dir-missing-sid", "perm-denied-sid"]) {
        const sErr = await provider.startSession(
          makeBaseReq({
            sessionKey: `r1-err-${nonStaleId}`,
            workspacePath: ws,
            previousSessionId: encodeAgyProviderSessionId(nonStaleId, ws),
          }),
        );
        const evErr: RuntimeEvent[] = [];
        const pErr = sErr.send({ prompt: "HI", attachments: [] });
        for await (const ev of sErr.events()) evErr.push(ev);
        await pErr;
        const fErr = evErr.find((e) => e.type === "failed");
        expect(fErr?.type).toBe("failed");
        expect(fErr?.type === "failed" && Boolean(fErr.staleSession)).toBe(false);
      }

      const sUnsup = await provider.startSession(
        makeBaseReq({
          sessionKey: "r1-unsup-missing",
          workspacePath: ws,
          previousSessionId: encodeAgyProviderSessionId("unsupported-resume-missing-sid", ws),
        }),
      );
      const evUnsup: RuntimeEvent[] = [];
      const pUnsup = sUnsup.send({ prompt: "HI", attachments: [] });
      for await (const ev of sUnsup.events()) evUnsup.push(ev);
      await pUnsup;
      const fUnsup = evUnsup.find((e) => e.type === "failed");
      expect(fUnsup?.type === "failed" && fUnsup.staleSession).toBe(true);

      // Verify protocol log invariants: 0 `selected` on any race-* request, 1 response per race-* reqId, 0 MUST_NOT_RUN_MODE prompts!
      const logs = (await Bun.file(logFile).text())
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as Record<string, unknown>);
      for (let i = 0; i < 5; i++) {
        const reqId = `race-RACE_CANCEL_ANSWER_${i}`;
        const resps = logs.filter((l) => l.kind === "client_resp" && l.id === reqId);
        expect(resps).toHaveLength(1);
        expect((resps[0]?.result as { outcome?: { outcome?: string } })?.outcome?.outcome).toBe(
          "cancelled",
        );
      }
      expect(logs.some((l) => l.kind === "prompt" && l.text === "MUST_NOT_RUN_MODE")).toBe(false);
    } finally {
      await host.close();
      rmSync(ws, { recursive: true, force: true });
      for (const f of [mockScript, logFile]) {
        try {
          unlinkSync(f);
        } catch {
          // ignore
        }
      }
    }
  });

  test("M2 Batch 2b R2 fixes: prevent allow_always escalation & duplicate-name ambiguity, enforce final mode after model switch and when mode omitted, and bind missing-session errors to target ID", async () => {
    const mockScript = join(tmpdir(), `mock-agy-r2-${Date.now()}.ts`);
    const logFile = join(tmpdir(), `mock-agy-r2-log-${Date.now()}.jsonl`);
    const ws = mkdtempSync(join(tmpdir(), "agy-r2-ws-"));

    await Bun.write(
      mockScript,
      `
import { appendFileSync } from "node:fs";
const logPath = ${JSON.stringify(logFile)};
function log(o) { appendFileSync(logPath, JSON.stringify(o) + "\\n"); }
function send(o) { process.stdout.write(JSON.stringify(o) + "\\n"); }

const decoder = new TextDecoder();
let buf = "";
let sid = "sess-r2";
let curMode = "auto";
let curModel = "m1";
let activePromptId = null;
let waitingPermId = null;

function makeOpts(mode, model, includeMode = true) {
  const opts = [];
  if (includeMode) {
    opts.push({
      id: "mode",
      name: "Mode",
      category: "mode",
      currentValue: mode,
      options: [
        { value: "auto", name: "Auto" },
        { value: "accept-edits", name: "Accept Edits" },
        { value: "plan", name: "Plan" },
      ],
    });
  }
  opts.push({
    id: "model",
    name: "Model",
    category: "model",
    currentValue: model,
    options: [
      { value: "m1", name: "Model 1" },
      { value: "m2", name: "Model 2" },
    ],
  });
  return opts;
}

for await (const chunk of Bun.stdin.stream()) {
  buf += decoder.decode(chunk);
  let i;
  while ((i = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    const method = msg.method ?? "";
    const reqId = msg.id;
    const params = msg.params ?? {};

    if (!method && reqId !== undefined) {
      log({ kind: "client_resp", id: reqId, result: msg.result });
      if (reqId === waitingPermId && activePromptId !== null) {
        waitingPermId = null;
        const pid = activePromptId;
        activePromptId = null;
        const out = msg.result?.outcome ?? {};
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: sid,
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "OUT=" + (out.optionId ?? out.outcome) } },
          },
        });
        send({ jsonrpc: "2.0", id: pid, result: { stopReason: "end_turn" } });
      }
      continue;
    }

    if (method === "initialize") {
      send({ jsonrpc: "2.0", id: reqId, result: { protocolVersion: 1 } });
    } else if (method === "session/new") {
      sid = "sess-r2-new";
      curMode = "default";
      curModel = "m1";
      send({ jsonrpc: "2.0", id: reqId, result: { sessionId: sid } });
    } else if (method === "session/resume" || method === "session/load") {
      const target = params.sessionId ?? "";
      if (target === "mode-normal-auto" || target === "mode-revert-on-model" || target === "mode-omit-on-set" || target === "mode-revert-always") {
        sid = target;
        curMode = "auto";
        curModel = "m1";
        send({ jsonrpc: "2.0", id: reqId, result: { sessionId: sid, configOptions: makeOpts(curMode, curModel, true) } });
      } else if (target === "old") {
        const scenario = process.env.STALE_SCENARIO ?? "";
        if (scenario === "format") {
          send({ jsonrpc: "2.0", id: reqId, error: { code: -32603, message: "Unknown session format version 2" } });
        } else if (scenario === "metadata") {
          send({ jsonrpc: "2.0", id: reqId, error: { code: -32603, message: "Session metadata not found" } });
        } else if (scenario === "other-id") {
          send({ jsonrpc: "2.0", id: reqId, error: { code: -32603, message: "Session other-id not found" } });
        } else if (scenario === "dotted-other-id") {
          send({ jsonrpc: "2.0", id: reqId, error: { code: -32603, message: "Failed to read session old.2; retry, or load it with session/load" } });
        } else {
          send({ jsonrpc: "2.0", id: reqId, error: { code: -32603, message: "Session old not found" } });
        }
      } else {
        sid = target;
        send({ jsonrpc: "2.0", id: reqId, result: { sessionId: sid } });
      }
    } else if (method === "session/set_config_option") {
      log({ kind: "set_config", sid, configId: params.configId, value: params.value });
      if (params.configId === "model") {
        curModel = params.value;
        if (sid === "mode-revert-on-model" || sid === "mode-revert-always") {
          // Server resets mode back to auto whenever model changes!
          curMode = "auto";
        }
        send({ jsonrpc: "2.0", id: reqId, result: { configOptions: makeOpts(curMode, curModel, true) } });
      } else if (params.configId === "mode") {
        if (sid === "mode-omit-on-set") {
          // Server keeps auto internally and omits mode from returned configOptions!
          send({ jsonrpc: "2.0", id: reqId, result: { configOptions: makeOpts(curMode, curModel, false) } });
        } else if (sid === "mode-revert-always") {
          // Server silently ignores mode switch and keeps auto!
          send({ jsonrpc: "2.0", id: reqId, result: { configOptions: makeOpts("auto", curModel, true) } });
        } else {
          curMode = params.value;
          send({ jsonrpc: "2.0", id: reqId, result: { configOptions: makeOpts(curMode, curModel, true) } });
        }
      } else {
        send({ jsonrpc: "2.0", id: reqId, result: {} });
      }
    } else if (method === "session/close" || method === "session/set_mode" || method === "session/set_model") {
      send({ jsonrpc: "2.0", id: reqId, result: {} });
    } else if (method === "session/prompt") {
      const text = params.prompt?.[0]?.text ?? "";
      log({ kind: "prompt", text, sid, mode: curMode, model: curModel });
      if (text === "PERM_ALWAYS_ONLY") {
        activePromptId = reqId;
        waitingPermId = "perm-always-" + Date.now();
        send({
          jsonrpc: "2.0",
          id: waitingPermId,
          method: "session/request_permission",
          params: {
            sessionId: sid,
            toolCall: { title: "AlwaysOnlyTool" },
            options: [
              { optionId: "forever", name: "Allow Always", kind: "allow_always" },
              { optionId: "deny", name: "Deny", kind: "reject_once" },
            ],
          },
        });
      } else if (text === "PERM_DUP_NAMES") {
        activePromptId = reqId;
        waitingPermId = "perm-dup-" + Date.now();
        send({
          jsonrpc: "2.0",
          id: waitingPermId,
          method: "session/request_permission",
          params: {
            sessionId: sid,
            toolCall: { title: "DupNamesTool" },
            options: [
              { optionId: "forever", name: "Allow", kind: "allow_always" },
              { optionId: "once", name: "Allow", kind: "allow_once" },
              { optionId: "deny", name: "Deny", kind: "reject_once" },
            ],
          },
        });
      } else if (text === "PERM_GENERIC_ID_ALWAYS") {
        activePromptId = reqId;
        waitingPermId = "perm-genid-" + Date.now();
        send({
          jsonrpc: "2.0",
          id: waitingPermId,
          method: "session/request_permission",
          params: {
            sessionId: sid,
            toolCall: { title: "GenericIdAlwaysTool" },
            options: [
              { optionId: "allow", name: "Allow", kind: "allow_always" },
              { optionId: "deny", name: "Deny", kind: "reject_once" },
            ],
          },
        });
      } else {
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: sid,
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "MODE=" + curMode + " MODEL=" + curModel } },
          },
        });
        send({ jsonrpc: "2.0", id: reqId, result: { stopReason: "end_turn" } });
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
      createAgyRuntimePlugin({
        command: process.execPath,
        prefixArgs: ["run", mockScript],
        interruptTimeoutMs: 200,
      }),
    );

    try {
      await host.start();
      const provider = runtimes.get("agy");
      if (!provider) throw new Error("agy provider not registered");

      const runPerm = async (prompt: string, answer: string): Promise<string> => {
        const s = await provider.startSession(
          makeBaseReq({ sessionKey: "r2-perm", workspacePath: ws }),
        );
        const evs: RuntimeEvent[] = [];
        const p = s.send({ prompt, attachments: [] });
        for await (const ev of s.events()) {
          evs.push(ev);
          if (ev.type === "input_request") {
            await s.respondToInputRequest(ev.request.questionId, answer);
          }
        }
        await p;
        const c = evs.find((e) => e.type === "completed");
        return c?.type === "completed" ? (c.text ?? "") : "";
      };

      // P1 #2: Live permission answers never escalate to allow_always & fail closed on duplicate names
      expect(await runPerm("PERM_ALWAYS_ONLY", "allow once")).toBe("OUT=cancelled");
      expect(await runPerm("PERM_ALWAYS_ONLY", "yes")).toBe("OUT=cancelled");
      expect(await runPerm("PERM_ALWAYS_ONLY", "Allow Always")).toBe("OUT=forever");
      expect(await runPerm("PERM_DUP_NAMES", "Allow")).toBe("OUT=cancelled");
      expect(await runPerm("PERM_DUP_NAMES", "yes")).toBe("OUT=once");
      expect(await runPerm("PERM_GENERIC_ID_ALWAYS", "Allow")).toBe("OUT=cancelled");
      expect(await runPerm("PERM_GENERIC_ID_ALWAYS", "allow")).toBe("OUT=cancelled");

      // P1 #3 Normal control: resumed auto -> accept-edits + model m2 succeeds in accept-edits
      const sNorm = await provider.startSession(
        makeBaseReq({
          sessionKey: "r2-mode-norm",
          workspacePath: ws,
          permissionMode: "accept-edits",
          model: "m2",
          previousSessionId: encodeAgyProviderSessionId("mode-normal-auto", ws),
        }),
      );
      const evNorm: RuntimeEvent[] = [];
      const pNorm = sNorm.send({ prompt: "RUN_NORM", attachments: [] });
      for await (const ev of sNorm.events()) evNorm.push(ev);
      await pNorm;
      const cNorm = evNorm.find((e) => e.type === "completed");
      expect(cNorm?.type === "completed" && cNorm.text).toBe("MODE=accept-edits MODEL=m2");

      // P1 #3 Scenario A: model switch resets mode to auto -> mode reconciled LAST so prompt runs in accept-edits (NEVER auto!)
      const sRev = await provider.startSession(
        makeBaseReq({
          sessionKey: "r2-mode-rev",
          workspacePath: ws,
          permissionMode: "accept-edits",
          model: "m2",
          previousSessionId: encodeAgyProviderSessionId("mode-revert-on-model", ws),
        }),
      );
      const evRev: RuntimeEvent[] = [];
      const pRev = sRev.send({ prompt: "RUN_AFTER_REVERT", attachments: [] });
      for await (const ev of sRev.events()) evRev.push(ev);
      await pRev;
      const cRev = evRev.find((e) => e.type === "completed");
      expect(cRev?.type === "completed" && cRev.text).toBe("MODE=accept-edits MODEL=m2");

      // P1 #3 Scenario B: set_config_option(mode) omits mode from response -> MUST fail closed BEFORE session/prompt!
      const sOmit = await provider.startSession(
        makeBaseReq({
          sessionKey: "r2-mode-omit",
          workspacePath: ws,
          permissionMode: "accept-edits",
          model: "m2",
          previousSessionId: encodeAgyProviderSessionId("mode-omit-on-set", ws),
        }),
      );
      const evOmit: RuntimeEvent[] = [];
      const pOmit = sOmit.send({ prompt: "MUST_NOT_RUN_OMIT", attachments: [] });
      for await (const ev of sOmit.events()) evOmit.push(ev);
      await pOmit;
      expect(evOmit.some((e) => e.type === "failed")).toBe(true);

      // P1 #3 Scenario A2: server keeps auto even on final mode set -> MUST fail closed BEFORE session/prompt!
      const sStuck = await provider.startSession(
        makeBaseReq({
          sessionKey: "r2-mode-stuck",
          workspacePath: ws,
          permissionMode: "accept-edits",
          model: "m2",
          previousSessionId: encodeAgyProviderSessionId("mode-revert-always", ws),
        }),
      );
      const evStuck: RuntimeEvent[] = [];
      const pStuck = sStuck.send({ prompt: "MUST_NOT_RUN_STUCK", attachments: [] });
      for await (const ev of sStuck.events()) evStuck.push(ev);
      await pStuck;
      expect(evStuck.some((e) => e.type === "failed")).toBe(true);

      // P1 #4: Non-missing format/metadata/other-id/dotted-other-id errors -> staleSession: false; exact target missing -> staleSession: true
      for (const scenario of ["format", "metadata", "other-id", "dotted-other-id"]) {
        const sNonStale = await provider.startSession(
          makeBaseReq({
            sessionKey: `r2-stale-${scenario}`,
            workspacePath: ws,
            env: { STALE_SCENARIO: scenario },
            previousSessionId: encodeAgyProviderSessionId("old", ws),
          }),
        );
        const evs: RuntimeEvent[] = [];
        const p = sNonStale.send({ prompt: "HI", attachments: [] });
        for await (const ev of sNonStale.events()) evs.push(ev);
        await p;
        const fail = evs.find((e) => e.type === "failed");
        expect(fail?.type).toBe("failed");
        expect(fail?.type === "failed" && Boolean(fail.staleSession)).toBe(false);
      }

      const sRealStale = await provider.startSession(
        makeBaseReq({
          sessionKey: "r2-stale-real",
          workspacePath: ws,
          env: { STALE_SCENARIO: "real" },
          previousSessionId: encodeAgyProviderSessionId("old", ws),
        }),
      );
      const evReal: RuntimeEvent[] = [];
      const pReal = sRealStale.send({ prompt: "HI", attachments: [] });
      for await (const ev of sRealStale.events()) evReal.push(ev);
      await pReal;
      const failReal = evReal.find((e) => e.type === "failed");
      expect(failReal?.type === "failed" && failReal.staleSession).toBe(true);

      const logs = (await Bun.file(logFile).text())
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as Record<string, unknown>);
      expect(logs.some((l) => l.kind === "prompt" && l.text === "MUST_NOT_RUN_OMIT")).toBe(false);
      expect(logs.some((l) => l.kind === "prompt" && l.text === "MUST_NOT_RUN_STUCK")).toBe(false);
      const revertPrompt = logs.find((l) => l.kind === "prompt" && l.text === "RUN_AFTER_REVERT");
      expect(revertPrompt?.mode).toBe("accept-edits");
    } finally {
      await host.close();
      rmSync(ws, { recursive: true, force: true });
      for (const f of [mockScript, logFile]) {
        try {
          unlinkSync(f);
        } catch {
          // ignore
        }
      }
    }
  });
});
