import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  Agent,
  AgentRuntimeProvider,
  RuntimeEvent,
  StartSessionRequest,
  Workspace,
} from "@agentx/plugin-sdk";
import { createTestHost } from "@agentx/plugin-sdk/testing";
import { createClaudeRuntimePlugin } from "../src/index.ts";
import { inspectClaudeLimits, inspectClaudeSkills } from "../src/inspect.ts";
import { ClaudeProgressTracker } from "../src/progress.ts";
import { encodeClaudeUserPrompt, parseClaudeStreamLine } from "../src/protocol.ts";
import { ClaudeBackgroundTracker, mergeClaudeUsage, subagentSignalItems } from "../src/tracker.ts";
import { ClaudeTurnState } from "../src/turn-state.ts";

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeReq(overrides: Partial<StartSessionRequest> = {}): StartSessionRequest {
  return {
    agentId: "agt_claude_parity",
    workspacePath: tmpdir(),
    model: "claude-sonnet-4-6",
    effort: "high",
    systemPrompt: "Be concise.",
    systemPromptMode: "append",
    permissionMode: "acceptEdits",
    fastMode: false,
    yoloMode: false,
    env: {},
    sessionKey: `channel:chn_parity:${Math.random().toString(36).slice(2, 8)}`,
    runtimeConfig: {},
    ...overrides,
  };
}

function makeInspectContext(
  workspacePath: string,
  env: Record<string, string> = {},
): { agent: Agent; workspace: Workspace } {
  const now = Date.now();
  return {
    agent: {
      id: "agt_claude_parity",
      orgId: "org_1",
      kind: "claude",
      name: "Claude",
      handle: "claude",
      description: "",
      systemPrompt: "",
      systemPromptMode: "append",
      model: "",
      effort: "",
      configWorkspaceId: "wks_1",
      defaultWorkspaceId: "wks_1",
      flags: { enabled: true, fastMode: false, yoloMode: false },
      env,
      mcpConfig: { disabledTools: [], disabledPlugins: [] },
      runtimeConfig: {},
      createdAt: now,
      updatedAt: now,
    },
    workspace: {
      id: "wks_1",
      orgId: "org_1",
      type: "local",
      name: "WS",
      path: workspacePath,
      config: {},
      createdBy: "usr_1",
      createdAt: now,
      updatedAt: now,
    },
  };
}

function createRuntimesHost() {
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
  return { host, runtimes };
}

describe("plugins/runtime-claude parity regressions (M3a)", () => {
  test("D-26: encodeClaudeUserPrompt renders context, attachment references, and base64 image blocks", () => {
    const dir = makeTempDir("claude-d26-");
    const imgPath = join(dir, "screenshot.png");
    const imgBytes = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
    writeFileSync(imgPath, imgBytes);
    const notePath = join(dir, "notes.txt");
    writeFileSync(notePath, "hello");

    const encoded = JSON.parse(
      encodeClaudeUserPrompt({
        prompt: "",
        context: "Earlier: Alice asked about layout.",
        attachments: [
          {
            id: "att_img",
            filename: "screenshot.png",
            contentType: "image/png",
            kind: "image",
            sizeBytes: imgBytes.length,
            localPath: imgPath,
          },
          {
            id: "att_txt",
            filename: "notes.txt",
            contentType: "text/plain",
            kind: "text",
            sizeBytes: 5,
            localPath: notePath,
          },
        ],
      }).trim(),
    ) as {
      type: string;
      message: {
        role: string;
        content: Array<{
          type: string;
          text?: string;
          source?: { type: string; media_type: string; data: string };
        }>;
      };
    };

    expect(encoded.type).toBe("user");
    expect(encoded.message.role).toBe("user");
    expect(encoded.message.content).toHaveLength(2);
    const textBlock = encoded.message.content[0];
    expect(textBlock?.type).toBe("text");
    expect(textBlock?.text).toContain("Earlier: Alice asked about layout.");
    expect(textBlock?.text).toContain("Please review the attached file(s).");
    expect(textBlock?.text).toContain("Attachments available to this agent:");
    expect(textBlock?.text).toContain(`- screenshot.png (image, image/png, 8 bytes): ${imgPath}`);
    expect(textBlock?.text).toContain(`- notes.txt (text, text/plain, 5 bytes): ${notePath}`);

    const imageBlock = encoded.message.content[1];
    expect(imageBlock).toEqual({
      type: "image",
      source: {
        type: "base64",
        media_type: "image/png",
        data: imgBytes.toString("base64"),
      },
    });
  });

  test("D-27: emits tool_call + user tool_result frames and handles AskUserQuestion questions[] + updatedInput.answers", async () => {
    const toolUseParsed = parseClaudeStreamLine(
      JSON.stringify({
        type: "assistant",
        message: {
          content: [{ type: "tool_use", id: "tu_skill", name: "Skill", input: { skill: "lint" } }],
        },
      }),
    );
    expect(toolUseParsed?.event?.type).toBe("delta");
    if (toolUseParsed?.event?.type === "delta") {
      expect(toolUseParsed.event.process?.[0]).toMatchObject({
        type: "tool_call",
        toolCallId: "tu_skill",
        toolName: "Skill",
        status: "running",
      });
    }

    const userResultParsed = parseClaudeStreamLine(
      JSON.stringify({
        type: "user",
        message: {
          content: [
            { type: "text", text: "should not appear as assistant text" },
            {
              type: "tool_result",
              tool_use_id: "tu_skill",
              is_error: true,
              content: "command failed",
            },
          ],
        },
      }),
    );
    expect(userResultParsed?.event?.type).toBe("delta");
    if (userResultParsed?.event?.type === "delta") {
      expect(userResultParsed.event.text).toBe("");
      expect(userResultParsed.event.process?.[0]).toMatchObject({
        type: "tool_result",
        toolCallId: "tu_skill",
        status: "error",
        output: "command failed",
      });
    }

    const askParsed = parseClaudeStreamLine(
      JSON.stringify({
        type: "control_request",
        request_id: "req_ask_1",
        request: {
          subtype: "can_use_tool",
          tool_name: "AskUserQuestion",
          tool_use_id: "tu_ask_1",
          input: {
            questions: [
              {
                question: "Pick a deployment target",
                multiSelect: true,
                options: [
                  { label: "Staging", description: "Pre-prod cluster" },
                  { label: "Prod", description: "Live cluster" },
                ],
              },
            ],
          },
        },
      }),
    );
    expect(askParsed?.controlQuestionKey).toBe("Pick a deployment target");
    expect(askParsed?.event).toEqual({
      type: "input_request",
      request: {
        questionId: "req_ask_1",
        question: "Pick a deployment target (multiple choices allowed)",
        toolCallId: "tu_ask_1",
        options: [
          { label: "Staging", description: "Pre-prod cluster" },
          { label: "Prod", description: "Live cluster" },
        ],
      },
    });

    const dir = makeTempDir("claude-ask-session-");
    const mockScript = join(dir, "mock-claude-ask.ts");
    writeFileSync(
      mockScript,
      `
const decoder = new TextDecoder();
let buf = "";
console.log(JSON.stringify({ type: "system", subtype: "init", session_id: "sess_ask" }));
for await (const chunk of Bun.stdin.stream()) {
  buf += decoder.decode(chunk);
  let idx;
  while ((idx = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.type === "user") {
      console.log(JSON.stringify({
        type: "control_request",
        request_id: "req_ask_live",
        request: {
          subtype: "can_use_tool",
          tool_name: "AskUserQuestion",
          input: {
            questions: [
              {
                question: "Choose color",
                options: [{ label: "Blue" }, { label: "Green" }]
              }
            ]
          }
        }
      }));
    } else if (msg.type === "control_response") {
      const updated = msg.response?.response?.updatedInput;
      console.log(JSON.stringify({
        type: "result",
        subtype: "success",
        result: "ANSWERS=" + JSON.stringify(updated?.answers ?? {})
      }));
    }
  }
}
`,
    );

    const { host, runtimes } = createRuntimesHost();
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
      const session = await rt.startSession(makeReq({ workspacePath: dir }));
      const sendPromise = session.send({ prompt: "ask me", attachments: [] });
      const events: RuntimeEvent[] = [];
      for await (const ev of session.events()) {
        events.push(ev);
        if (ev.type === "input_request") {
          expect(ev.request.question).toBe("Choose color");
          expect(ev.request.options).toEqual([{ label: "Blue" }, { label: "Green" }]);
          await session.respondToInputRequest(ev.request.questionId, "Blue");
        }
      }
      await sendPromise;
      const done = events.find((e) => e.type === "completed");
      expect(done?.type === "completed" && done.text).toBe('ANSWERS={"Choose color":"Blue"}');
    } finally {
      await host.close();
    }
  });

  test("D-28: ProgressTracker tracks TodoWrite, TaskCreate/TaskUpdate, and /goal lifecycle", () => {
    const tracker = new ClaudeProgressTracker();

    // TodoWrite
    const todoUpdate = tracker.track({
      type: "assistant",
      message: {
        content: [
          {
            type: "tool_use",
            id: "tu_todo",
            name: "TodoWrite",
            input: {
              todos: [
                { content: "Inspect diff", status: "completed" },
                { content: "Write tests", status: "in_progress" },
              ],
            },
          },
        ],
      },
    });
    expect(todoUpdate?.plan).toEqual({
      steps: [
        { step: "Inspect diff", status: "completed" },
        { step: "Write tests", status: "in_progress" },
      ],
    });

    // Subagent payloads with parent_tool_use_id must be ignored
    expect(
      tracker.track({
        type: "assistant",
        parent_tool_use_id: "tu_parent",
        message: {
          content: [{ type: "tool_use", id: "tu_sub", name: "TodoWrite", input: { todos: [] } }],
        },
      }),
    ).toBeNull();

    // TaskCreate -> user tool_result -> TaskUpdate
    expect(
      tracker.track({
        type: "assistant",
        message: {
          content: [
            {
              type: "tool_use",
              id: "tu_tc1",
              name: "TaskCreate",
              input: { subject: "Verify parity" },
            },
          ],
        },
      }),
    ).toBeNull();
    const taskCreated = tracker.track({
      type: "user",
      message: {
        content: [
          {
            type: "tool_result",
            tool_use_id: "tu_tc1",
            content: "Task #7 created successfully",
          },
        ],
      },
    });
    expect(taskCreated?.plan).toEqual({
      steps: [{ step: "Verify parity", status: "pending" }],
    });

    const taskUpdated = tracker.track({
      type: "assistant",
      message: {
        content: [
          {
            type: "tool_use",
            id: "tu_tu1",
            name: "TaskUpdate",
            input: { taskId: "#7", status: "completed", subject: "Parity verified" },
          },
        ],
      },
    });
    expect(taskUpdated?.plan).toEqual({
      steps: [{ step: "Parity verified", status: "completed" }],
    });

    // /goal command + stop hook feedback + finish
    const goalStart = tracker.track({
      type: "assistant",
      local_command_run: { command: "goal", args: "All tests pass" },
      message: { content: [{ type: "text", text: "Goal set: All tests pass" }] },
    });
    expect(goalStart?.goal).toMatchObject({
      objective: "All tests pass",
      status: "active",
      iterations: 0,
    });

    const goalFeedback = tracker.track({
      type: "user",
      isSynthetic: true,
      message: {
        content: "Stop hook feedback:\n[All tests pass]: 1 test remaining",
      },
    });
    expect(goalFeedback?.goal).toMatchObject({
      objective: "All tests pass",
      status: "active",
      iterations: 1,
      lastReason: "1 test remaining",
    });

    const finished = tracker.finish();
    expect(finished).toMatchObject({
      objective: "All tests pass",
      status: "complete",
      iterations: 1,
    });
    expect(finished?.lastReason).toBeUndefined();
  });

  test("D-28: ClaudeTurnState handles parent_tool_use_id, thinking dedup, process-break, immediate subagent signals, ProgressTracker finish, and MergeUsage", () => {
    const turn = new ClaudeTurnState();

    // Dedup consecutive identical thinking blocks
    const d1 = turn.handleAssistantOrUserDelta({
      event: { type: "delta", text: "Step one", thinking: "pondering" },
    });
    expect(d1?.type === "delta" && d1.thinking).toBe("pondering");
    const d2 = turn.handleAssistantOrUserDelta({
      event: {
        type: "delta",
        text: "",
        thinking: "pondering",
        process: [
          { type: "thinking", text: "pondering" },
          { type: "tool_call", toolCallId: "tu_agent", toolName: "Agent", status: "running" },
        ],
      },
    });
    expect(d2?.type === "delta" && d2.thinking).toBeUndefined();
    expect(d2?.type === "delta" && d2.process).toHaveLength(1);
    expect(d2?.type === "delta" && d2.process?.[0]?.toolCallId).toBe("tu_agent");

    // Subagent started via system message emits immediately
    const started = turn.handleSystemPayload({
      type: "system",
      subtype: "task_started",
      task_id: "tsk_1",
      tool_use_id: "tu_agent",
      is_backgrounded: true,
    });
    expect(started[0]).toEqual({
      type: "delta",
      text: "",
      process: [{ type: "subagent_started", toolCallId: "tu_agent" }],
    });

    // Nested subagent delta gets parentToolCallId and keeps text out of main reply
    const subDelta = turn.handleAssistantOrUserDelta({
      parentToolUseId: "tu_agent",
      event: {
        type: "delta",
        text: "subagent internal text",
        process: [{ type: "tool_call", toolCallId: "tu_sub_read", toolName: "Read" }],
      },
    });
    expect(subDelta).toEqual({
      type: "delta",
      text: "",
      process: [
        {
          type: "tool_call",
          toolCallId: "tu_sub_read",
          toolName: "Read",
          parentToolCallId: "tu_agent",
        },
      ],
    });

    // Next main-agent text after tools inserts <!-- process-break:N -->
    const d3 = turn.handleAssistantOrUserDelta({
      event: { type: "delta", text: "After tool" },
    });
    expect(d3?.type === "delta" && d3.text).toMatch(
      /^\n\n<!-- process-break:\d+ -->\n\nAfter tool$/,
    );

    // Background task finishes -> emits subagent_completed immediately
    const doneSub = turn.handleSystemPayload({
      type: "system",
      subtype: "task_notification",
      task_id: "tsk_1",
      status: "completed",
    });
    expect(doneSub[0]).toEqual({
      type: "delta",
      text: "",
      process: [{ type: "subagent_completed", toolCallId: "tu_agent", status: "completed" }],
    });

    // Active /goal is finished when completeTurn runs immediately on result
    turn.progress.track({
      type: "assistant",
      local_command_run: { command: "goal", args: "Finish parity" },
      message: { content: [{ type: "text", text: "Goal set: Finish parity" }] },
    });
    const completedEvents = turn.completeTurn({
      type: "completed",
      text: "Final summary",
      usage: { inputTokens: 150, outputTokens: 50, totalCostUsd: 0.03, firstTokenAt: 200 },
    });
    expect(completedEvents).toHaveLength(2);
    expect(completedEvents[0]).toMatchObject({
      type: "delta",
      goal: { objective: "Finish parity", status: "complete" },
    });
    const finalized = completedEvents[1];
    expect(finalized?.type).toBe("completed");
    if (finalized?.type === "completed") {
      expect(finalized.text).toContain("<!-- process-break:");
      expect(finalized.text).toContain("Final summary");
      expect(finalized.usage).toMatchObject({
        inputTokens: 150,
        outputTokens: 50,
        totalCostUsd: 0.03,
        firstTokenAt: 200,
      });
    }

    // Detached local_bash does not hold turn open; mergeClaudeUsage sums usage cleanly
    const bg = new ClaudeBackgroundTracker();
    const bashStart = bg.trackSystemMessage({
      type: "system",
      subtype: "task_started",
      task_id: "bash_1",
      tool_use_id: "tu_bash",
      task_type: "local_bash",
    });
    expect(subagentSignalItems(bashStart)).toEqual([]);
    expect(bg.waiting).toBe(false);
    expect(
      mergeClaudeUsage(
        { inputTokens: 10, firstTokenAt: 300 },
        { outputTokens: 5, firstTokenAt: 150 },
      ),
    ).toEqual({
      inputTokens: 10,
      outputTokens: 5,
      firstTokenAt: 150,
    });
  });

  test("D-28: live set_permission_mode toggles plan mode without killing process and ExitPlanMode restores baseMode", async () => {
    const dir = makeTempDir("claude-perm-mode-");
    const modeLog = join(dir, "modes.log");
    const mockScript = join(dir, "mock-claude-perm.ts");
    writeFileSync(
      mockScript,
      `
import { appendFileSync } from "node:fs";
const decoder = new TextDecoder();
let buf = "";
console.log(JSON.stringify({ type: "system", subtype: "init", session_id: "sess_perm" }));
for await (const chunk of Bun.stdin.stream()) {
  buf += decoder.decode(chunk);
  let idx;
  while ((idx = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.type === "control_request" && msg.request?.subtype === "set_permission_mode") {
      appendFileSync(${JSON.stringify(modeLog)}, msg.request.mode + "\\n");
    } else if (msg.type === "user") {
      const text = typeof msg.message?.content === "string" ? msg.message.content : "";
      if (text.includes("TRY_EXIT_PLAN")) {
        console.log(JSON.stringify({
          type: "control_request",
          request_id: "req_exit_plan",
          request: { subtype: "can_use_tool", tool_name: "ExitPlanMode", input: {} }
        }));
      } else {
        console.log(JSON.stringify({ type: "result", subtype: "success", result: "PID=" + process.pid + " TEXT=" + text }));
      }
    } else if (msg.type === "control_response") {
      console.log(JSON.stringify({
        type: "result",
        subtype: "success",
        result: "PID=" + process.pid + " EXIT=" + msg.response?.response?.behavior
      }));
    }
  }
}
`,
    );

    const { host, runtimes } = createRuntimesHost();
    host.register(
      createClaudeRuntimePlugin({
        command: process.execPath,
        prefixArgs: ["run", mockScript],
      }),
    );

    const readLoggedModes = async (expectedCount: number): Promise<string[]> => {
      const deadline = Date.now() + 2_000;
      while (true) {
        const text = (
          await Bun.file(modeLog)
            .text()
            .catch(() => "")
        ).trim();
        const lines = text ? text.split("\n") : [];
        if (lines.length >= expectedCount || Date.now() >= deadline) {
          return lines;
        }
        await Bun.sleep(15);
      }
    };

    try {
      await host.start();
      const rt = runtimes.get("claude");
      if (!rt) throw new Error("missing claude runtime");

      const base = makeReq({ workspacePath: dir, sessionKey: "channel:perm:agt" });

      // Turn 1 in acceptEdits
      const s1 = await rt.startSession(base);
      const send1 = s1.send({ prompt: "normal", attachments: [] });
      const ev1: RuntimeEvent[] = [];
      for await (const ev of s1.events()) ev1.push(ev);
      await send1;
      const pid1 =
        ev1.find((e) => e.type === "completed")?.type === "completed"
          ? (
              ev1.find((e) => e.type === "completed") as Extract<
                RuntimeEvent,
                { type: "completed" }
              >
            ).text?.match(/PID=(\d+)/)?.[1]
          : undefined;
      expect(pid1).toBeDefined();

      // Turn 2 switches to plan mode on the SAME PID and triggers ExitPlanMode auto-deny + restore
      const s2 = await rt.startSession({ ...base, permissionMode: "plan" });
      const send2 = s2.send({ prompt: "TRY_EXIT_PLAN", attachments: [] });
      const ev2: RuntimeEvent[] = [];
      for await (const ev of s2.events()) ev2.push(ev);
      await send2;
      const done2 = ev2.find((e) => e.type === "completed");
      expect(done2?.type === "completed" && done2.text).toBe(`PID=${pid1} EXIT=deny`);
      await s2.close();

      expect(await readLoggedModes(3)).toEqual(["acceptEdits", "plan", "acceptEdits"]);

      // yoloMode=true with default permissionMode="acceptEdits" does NOT downgrade bypassPermissions,
      // while yoloMode=true with permissionMode="plan" switches to plan and restores bypassPermissions.
      const yoloBase = makeReq({
        workspacePath: dir,
        sessionKey: "channel:yolo-perm:agt",
        yoloMode: true,
        permissionMode: "acceptEdits",
      });
      const y1 = await rt.startSession(yoloBase);
      const y1Send = y1.send({ prompt: "yolo-normal", attachments: [] });
      for await (const _ev of y1.events()) {
        // drain
      }
      await y1Send;
      expect(await readLoggedModes(3)).toEqual(["acceptEdits", "plan", "acceptEdits"]);

      const y2 = await rt.startSession({ ...yoloBase, permissionMode: "plan" });
      const y2Send = y2.send({ prompt: "TRY_EXIT_PLAN", attachments: [] });
      for await (const _ev of y2.events()) {
        // drain
      }
      await y2Send;
      await y2.close();
      expect(await readLoggedModes(5)).toEqual([
        "acceptEdits",
        "plan",
        "acceptEdits",
        "plan",
        "bypassPermissions",
      ]);
    } finally {
      await host.close();
    }
  });

  test("D-29(a): inspectClaudeSkills discovers plugins, marketplaces, enabledPlugins, symlinks, and deep paths", async () => {
    const dir = makeTempDir("claude-skills-d29-");
    const homeDir = join(dir, "home");
    const claudeHome = join(homeDir, ".claude");
    const wsDir = join(dir, "workspace");
    mkdirSync(wsDir, { recursive: true });

    // Symlinked workspace skill + deep nested skill (> depth 4) + cycle symlink
    const realSharedSkill = join(dir, "shared-skills", "symlinked");
    mkdirSync(realSharedSkill, { recursive: true });
    writeFileSync(
      join(realSharedSkill, "SKILL.md"),
      "---\nname: symlinked\ndescription: From symlink\n---\nRun symlinked",
    );
    mkdirSync(join(wsDir, ".claude", "skills"), { recursive: true });
    symlinkSync(realSharedSkill, join(wsDir, ".claude", "skills", "symlinked"));
    symlinkSync(join(wsDir, ".claude", "skills"), join(realSharedSkill, "cycle"));

    const deepDir = join(wsDir, ".claude", "skills", "a", "b", "c", "d", "e", "deep");
    mkdirSync(deepDir, { recursive: true });
    writeFileSync(join(deepDir, "SKILL.md"), "---\nname: deep-skill\n---\nDeep body");

    // Installed plugin + enabledPlugins + known_marketplaces
    const pluginInstall = join(dir, "installed-plugin");
    mkdirSync(join(pluginInstall, "skills", "enabled-plug"), { recursive: true });
    writeFileSync(
      join(pluginInstall, "skills", "enabled-plug", "SKILL.md"),
      "---\nname: enabled-plug\n---\nEnabled plugin prompt",
    );

    const disabledInstall = join(dir, "disabled-plugin");
    mkdirSync(join(disabledInstall, "skills", "disabled-plug"), { recursive: true });
    writeFileSync(
      join(disabledInstall, "skills", "disabled-plug", "SKILL.md"),
      "---\nname: disabled-plug\n---\nShould not appear",
    );

    const marketplaceDir = join(dir, "marketplace-repo");
    mkdirSync(join(marketplaceDir, "external_plugins", "ext", "skills", "mkt-skill"), {
      recursive: true,
    });
    writeFileSync(
      join(marketplaceDir, "external_plugins", "ext", "skills", "mkt-skill", "SKILL.md"),
      "---\nname: mkt-skill\n---\nFrom marketplace",
    );

    mkdirSync(join(claudeHome, "plugins"), { recursive: true });
    writeFileSync(
      join(claudeHome, "plugins", "installed_plugins.json"),
      JSON.stringify({
        plugins: {
          "good@official": [{ installPath: pluginInstall }],
          "off@official": [{ installPath: disabledInstall }],
        },
      }),
    );
    writeFileSync(
      join(claudeHome, "settings.json"),
      JSON.stringify({
        enabledPlugins: {
          "good@official": true,
          "off@official": false,
          "ext@official": true,
        },
      }),
    );
    writeFileSync(
      join(claudeHome, "plugins", "known_marketplaces.json"),
      JSON.stringify({
        official: { installLocation: marketplaceDir },
      }),
    );

    const ctx = makeInspectContext(wsDir, { HOME: homeDir, CLAUDE_CONFIG_DIR: claudeHome });
    const skills = await inspectClaudeSkills(ctx.agent, ctx.workspace);
    const names = skills.map((s) => s.name);

    expect(names).toContain("symlinked");
    expect(names).toContain("deep-skill");
    expect(names).toContain("enabled-plug");
    expect(names).toContain("mkt-skill");
    expect(names).not.toContain("disabled-plug");
    expect(skills.find((s) => s.name === "enabled-plug")?.source).toBe("plugin");
  });

  test("D-29(b) & D-41(b): OAuth usage fallback + scoped windows + force bypass + command + resetIdle", async () => {
    const dir = makeTempDir("claude-oauth-reset-");
    const claudeHome = join(dir, ".claude-auth");
    mkdirSync(claudeHome, { recursive: true });
    writeFileSync(
      join(claudeHome, ".credentials.json"),
      JSON.stringify({ claudeAiOauth: { accessToken: "tok_test_123" } }),
    );

    let oauthHits = 0;
    let seenAuth = "";
    const server = Bun.serve({
      port: 0,
      fetch(req) {
        oauthHits += 1;
        seenAuth = req.headers.get("authorization") ?? "";
        return Response.json({
          five_hour: { utilization: oauthHits * 10, resets_at: "2030-01-01T00:00:00Z" },
          seven_day: { utilization: 40, resets_at: 1893456000 },
          limits: [
            {
              group: "weekly",
              scope: { model: { display_name: "Opus" } },
              utilization: 12,
            },
          ],
        });
      },
    });

    const mockBin = join(dir, "custom-claude");
    writeFileSync(
      mockBin,
      `#!/bin/sh
if [ "$1" = "auth" ]; then
  echo '{"loggedIn":true,"authMethod":"oauth","subscriptionType":"max"}'
  exit 0
fi
exec ${process.execPath} -e '
console.log(JSON.stringify({ type: "system", subtype: "init", session_id: "sess_cmd" }));
const decoder = new TextDecoder();
let buf = "";
for await (const chunk of Bun.stdin.stream()) {
  buf += decoder.decode(chunk);
  if (buf.includes("\\n")) {
    const lines = buf.split("\\n");
    buf = lines.pop() ?? "";
    for (const line of lines) {
      if (!line.trim()) continue;
      const msg = JSON.parse(line);
      if (msg.type === "user") {
        if (String(msg.message?.content ?? "").includes("HOLD")) {
          setTimeout(() => {
            console.log(JSON.stringify({ type: "result", subtype: "success", result: "HELD=" + process.pid }));
          }, 120);
        } else {
          console.log(JSON.stringify({ type: "result", subtype: "success", result: "FAST=" + process.pid }));
        }
      }
    }
  }
}
'
`,
    );
    chmodSync(mockBin, 0o755);

    const { host, runtimes } = createRuntimesHost();
    host.register(createClaudeRuntimePlugin({ command: mockBin }));

    try {
      await host.start();
      const rt = runtimes.get("claude");
      if (!rt) throw new Error("missing claude runtime");

      const ctx = makeInspectContext(dir, {
        CLAUDE_CONFIG_DIR: claudeHome,
        CLAUDE_USAGE_API_URL: `http://127.0.0.1:${server.port}/usage`,
      });

      const lim1 = await rt.getLimits?.(ctx);
      expect(lim1?.available).toBe(true);
      expect(seenAuth).toBe("Bearer tok_test_123");
      expect(lim1?.windows.map((w) => w.label)).toEqual(["5h", "7d", "7d · Opus"]);
      expect(lim1?.windows[0]?.usedPercent).toBe(10);
      expect(lim1?.windows[0]?.resetAt).toBe(Date.parse("2030-01-01T00:00:00Z"));
      expect(lim1?.windows[1]?.resetAt).toBe(1893456000 * 1000);

      // Cached hit without force
      const limCached = await rt.getLimits?.(ctx);
      expect(limCached?.windows[0]?.usedPercent).toBe(10);
      expect(oauthHits).toBe(1);

      // force: true bypasses cache
      const limForced = await rt.getLimits?.({ ...ctx, force: true });
      expect(limForced?.windows[0]?.usedPercent).toBe(20);
      expect(oauthHits).toBe(2);

      // resetIdle closes idle session while keeping busy session alive
      const idleSession = await rt.startSession(
        makeReq({ workspacePath: dir, sessionKey: "reset:idle" }),
      );
      const idleSend = idleSession.send({ prompt: "fast", attachments: [] });
      for await (const _ev of idleSession.events()) {
        // drain
      }
      await idleSend;
      expect(idleSession.isAlive()).toBe(true);

      const busySession = await rt.startSession(
        makeReq({ workspacePath: dir, sessionKey: "reset:busy" }),
      );
      const busySend = busySession.send({ prompt: "HOLD", attachments: [] });
      await Bun.sleep(25);
      await rt.resetIdle?.();

      expect(idleSession.isAlive()).toBe(false);
      expect(busySession.isAlive()).toBe(true);

      const busyEvents: RuntimeEvent[] = [];
      for await (const ev of busySession.events()) busyEvents.push(ev);
      await busySend;
      expect(busyEvents.some((e) => e.type === "completed")).toBe(true);

      // Also verify direct inspectClaudeLimits handles 429 rate-limit cleanly
      const rateLimitServer = Bun.serve({
        port: 0,
        fetch: () => new Response("slow down", { status: 429 }),
      });
      try {
        const limited = await inspectClaudeLimits(mockBin, {
          ...ctx.agent,
          env: {
            CLAUDE_CONFIG_DIR: claudeHome,
            CLAUDE_USAGE_API_URL: `http://127.0.0.1:${rateLimitServer.port}/usage`,
          },
        });
        expect(limited.available).toBe(false);
        expect(limited.error).toContain("rate-limited");
      } finally {
        rateLimitServer.stop(true);
      }
    } finally {
      server.stop(true);
      await host.close();
    }
  });
});
