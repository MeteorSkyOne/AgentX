import { describe, expect, test } from "bun:test";
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type AgentRuntimeProvider,
  type BackgroundTask,
  BackgroundTaskNotFoundError,
  BackgroundTaskOutputAccessError,
  type StartSessionRequest,
} from "@agentx/plugin-sdk";
import { createTestHost } from "@agentx/plugin-sdk/testing";
import {
  AgyBrainMonitor,
  AgyTaskRegistry,
  classifyAgyMessage,
  classifyStepOutputFile,
  createAgyRuntimePlugin,
  extractSystemMessageBlocks,
} from "../src/index.ts";

function makeReq(overrides: Partial<StartSessionRequest> = {}): StartSessionRequest {
  return {
    agentId: "agt_agy_bg",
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
    sessionKey: "thread:thr_bg:agt_agy_bg",
    ...overrides,
  };
}

function makeBrainLayout(root: string, sessionId: string) {
  const sysGen = join(root, "brain", sessionId, ".system_generated");
  const logsDir = join(sysGen, "logs");
  const msgDir = join(sysGen, "messages");
  const tasksDir = join(sysGen, "tasks");
  const stepsDir = join(sysGen, "steps");
  mkdirSync(logsDir, { recursive: true });
  mkdirSync(msgDir, { recursive: true });
  mkdirSync(tasksDir, { recursive: true });
  mkdirSync(stepsDir, { recursive: true });
  return {
    sysGen,
    transcriptPath: join(logsDir, "transcript_full.jsonl"),
    msgDir,
    tasksDir,
    stepsDir,
  };
}

function writeStepOutput(stepsDir: string, stepIndex: number, text: string): void {
  const dir = join(stepsDir, String(stepIndex));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "output.txt"), text);
}

describe("plugins/runtime-agy background tasks & v1 ghost-task bug fixes (TDD)", () => {
  test("extractSystemMessageBlocks handles unclosed prose <SYSTEM_MESSAGE> preamble and multiple blocks", () => {
    const raw = [
      "The following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system as important information to pay attention to.",
      "",
      "<SYSTEM_MESSAGE>",
      '[Message] timestamp=2026-12-14T06:21:29Z sender=conv-1/task-101 priority=MESSAGE_PRIORITY_HIGH content=Task id "conv-1/task-101" finished with result:',
      "Command exited with code 0.",
      "</SYSTEM_MESSAGE>",
      "",
      "<SYSTEM_MESSAGE>",
      '[Message] timestamp=2026-12-14T06:21:30Z sender=conv-1/task-102 priority=MESSAGE_PRIORITY_LOW content=Task id "conv-1/task-102" was canceled with result:',
      "Timer cancelled early",
      "</SYSTEM_MESSAGE>",
    ].join("\n");

    const blocks = extractSystemMessageBlocks(raw);
    expect(blocks).toHaveLength(2);
    expect(blocks[0]).toContain("sender=conv-1/task-101");
    expect(blocks[0]).not.toContain("not actually sent by the user");
    expect(blocks[1]).toContain("sender=conv-1/task-102");
  });

  test("classifyAgyMessage keeps NotificationTimeoutSeconds heartbeats and cron ticks running", () => {
    expect(
      classifyAgyMessage(
        "Background command is still running after 60s: timeout -k 5 300 bun run check",
      ),
    ).toEqual({ terminal: false });

    expect(
      classifyAgyMessage("Check periodic status\nNext scheduled fire time: 2026-12-14T08:00:00Z"),
    ).toEqual({ terminal: false });

    expect(
      classifyAgyMessage(
        'Task id "conv/task-1" finished with result:\nDuration: 1m15s\nCommand exited with code 0.\n\nCommand output:\nok',
      ),
    ).toEqual({ terminal: true, status: "completed", summary: "" });

    expect(
      classifyAgyMessage(
        'Task id "conv/task-2" finished with result:\nDuration: 4m36s\nCommand exited with code 1.',
      ),
    ).toEqual({ terminal: true, status: "failed", summary: "Command exited with code 1." });

    expect(
      classifyAgyMessage(
        'Task id "conv/task-3" was canceled with result:\nTool execution was canceled.',
      ),
    ).toEqual({ terminal: true, status: "stopped", summary: "Task was canceled." });
  });

  test("classifyStepOutputFile detects early-cancelled timers, fired one-shot timers, and shell completions without stdout spoofing", () => {
    expect(
      classifyStepOutputFile(
        "Duration: 6s\nTimer cancelled early: its early-termination condition (sid/task-14306) was met by a message from sid/task-14306.",
        "monitor",
        false,
      ),
    ).toEqual({ terminal: true, status: "stopped", summary: "Timer cancelled early." });

    expect(classifyStepOutputFile("Duration: 1m1s", "monitor", false)).toEqual({
      terminal: true,
      status: "completed",
      summary: "",
    });

    // Recurring cron should NOT be treated as terminal on a bare Duration line or Next scheduled fire time
    expect(classifyStepOutputFile("Duration: 1m1s", "monitor", true)).toEqual({ terminal: false });
    expect(
      classifyStepOutputFile("Next scheduled fire time: 2026-12-14T09:00:00Z", "monitor", true),
    ).toEqual({ terminal: false });

    expect(
      classifyStepOutputFile(
        "Command was terminated by signal or canceled.\n\nCommand output:\nCommand exited with code 0.",
        "shell",
        false,
      ),
    ).toEqual({ terminal: true, status: "stopped", summary: "Task was canceled." });

    expect(
      classifyStepOutputFile(
        "Duration: 3m54s\nCommand exited with code 0.\n\nCommand output:\nCommand exited with code 1.",
        "shell",
        false,
      ),
    ).toEqual({ terminal: true, status: "completed", summary: "" });

    // Body-only text without a valid header must NOT spoof completion
    expect(
      classifyStepOutputFile(
        "Some partial output\n\nCommand output:\nCommand exited with code 0.",
        "shell",
        false,
      ),
    ).toEqual({ terminal: false });
  });

  test("fixes all 4 v1 ghost-task bugs on real Antigravity transcript/message/step-output sequences", async () => {
    const appDataDir = mkdtempSync(join(tmpdir(), "agy-tasks-unit-"));
    const sessionId = "10576619-dd25-4155-8012-e0aa208fa9a5";
    const layout = makeBrainLayout(appDataDir, sessionId);
    const snapshots: BackgroundTask[][] = [];

    try {
      const reg = new AgyTaskRegistry({
        sessionKey: "thread:thr_1:agt_neon",
        agentId: "agt_neon",
        appDataDir,
        report: (_key, tasks) => snapshots.push(tasks),
      });
      reg.setSession(sessionId);

      // 1. Start shell task-14306 + conditional one-shot timer task-14324 (reproduces thr_xpwq63wldgc53b4lszy6chgozq)
      reg.observeStep({
        step_index: 14305,
        type: "PLANNER_RESPONSE",
        created_at: "2026-12-14T07:12:03Z",
        tool_calls: [
          {
            id: "tc_shell_1",
            name: "run_command",
            args: {
              CommandLine: "timeout -k 5 300 bun run check",
              toolSummary: "Re-run full bun run check",
            },
          },
        ],
      });
      reg.observeStep({
        step_index: 14306,
        type: "GENERIC",
        created_at: "2026-12-14T07:12:13Z",
        content: [
          "Created At: 2026-12-14T15:12:13+08:00",
          `Tool is running as a background task with task id: ${sessionId}/task-14306`,
          "Task Description: timeout -k 5 300 bun run check",
          `Task logs are available at: file://${join(layout.tasksDir, "task-14306.log")}`,
        ].join("\n"),
      });

      // Bug #3 check: 60s progress heartbeat arrives in messages/ -> task-14306 MUST stay running!
      reg.observeMessageFile({
        sender: `${sessionId}/task-14306`,
        timestamp: "2026-12-14T07:13:13Z",
        content: "Background command is still running after 60s: timeout -k 5 300 bun run check",
      });
      expect(reg.runningIds()).toEqual(["task-14306"]);

      // Start conditional timer task-14324 watching task-14306
      reg.observeStep({
        step_index: 14323,
        type: "PLANNER_RESPONSE",
        created_at: "2026-12-14T07:16:01Z",
        tool_calls: [
          {
            id: "tc_timer_1",
            name: "schedule",
            args: {
              DurationSeconds: 60,
              Prompt: "Check status of task-14306 (bun run check)",
              TimerCondition: `${sessionId}/task-14306`,
            },
          },
        ],
      });
      reg.observeStep({
        step_index: 14324,
        type: "GENERIC",
        created_at: "2026-12-14T07:16:06Z",
        content: [
          "Created At: 2026-12-14T15:16:06+08:00",
          `Tool is running as a background task with task id: ${sessionId}/task-14324`,
          "Task Description: Timer: 1m, Prompt: Check status of task-14306 (bun run check)",
          `Task logs are available at: file://${join(layout.tasksDir, "task-14324.log")}`,
        ].join("\n"),
      });
      expect(reg.runningIds()).toEqual(["task-14306", "task-14324"]);

      // Shell task-14306 completes via SYSTEM_MESSAGE with prose preamble (Bug #4)
      reg.observeStep({
        step_index: 14326,
        type: "SYSTEM_MESSAGE",
        created_at: "2026-12-14T07:16:12Z",
        content: [
          "The following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system.",
          "",
          "<SYSTEM_MESSAGE>",
          `[Message] timestamp=2026-12-14T07:16:09Z sender=${sessionId}/task-14306 priority=MESSAGE_PRIORITY_HIGH content=Task id "${sessionId}/task-14306" finished with result:`,
          "Duration: 3m56s",
          "Command exited with code 0.",
          "</SYSTEM_MESSAGE>",
        ].join("\n"),
      });
      expect(reg.runningIds()).toEqual(["task-14324"]);

      // Bug #1 fix: Antigravity writes steps/14324/output.txt with NO message file for task-14324
      writeStepOutput(
        layout.stepsDir,
        14324,
        `Duration: 6s\nTimer cancelled early: its early-termination condition (${sessionId}/task-14306) was met by a message from ${sessionId}/task-14306.`,
      );
      reg.reconcileStepOutputs();
      expect(reg.runningIds()).toEqual([]);
      const timerSnap = reg.snapshot().find((t) => t.id === "task-14324");
      expect(timerSnap?.status).toBe("stopped");
      expect(timerSnap?.summary).toBe("Timer cancelled early.");

      // 2. Bug #2 fix: <SYSTEM_MESSAGE> embedded in PLANNER_RESPONSE.content closes task-10408
      reg.observeStep({
        step_index: 10407,
        type: "PLANNER_RESPONSE",
        created_at: "2026-12-13T14:22:28Z",
        tool_calls: [
          {
            id: "tc_timer_old",
            name: "schedule",
            args: { DurationSeconds: 120, Prompt: "Check progress", TimerCondition: "any" },
          },
        ],
      });
      reg.observeStep({
        step_index: 10408,
        type: "GENERIC",
        created_at: "2026-12-13T14:22:33Z",
        content: `Tool is running as a background task with task id: ${sessionId}/task-10408`,
      });
      expect(reg.runningIds()).toEqual(["task-10408"]);

      reg.observeStep({
        step_index: 10409,
        type: "PLANNER_RESPONSE",
        created_at: "2026-12-13T14:23:54Z",
        content: `\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-13T14:23:54Z sender=${sessionId}/task-10408 priority=MESSAGE_PRIORITY_LOW content=Task id "${sessionId}/task-10408" was canceled with result:\nTimer cancelled early\n</SYSTEM_MESSAGE>\n`,
      });
      expect(reg.runningIds()).toEqual([]);

      // 3. manage_task(list) authoritative empty result clears any remaining stale tasks
      reg.observeStep({
        step_index: 15000,
        type: "GENERIC",
        created_at: "2026-12-14T07:30:00Z",
        content: `Tool is running as a background task with task id: ${sessionId}/task-15000`,
      });
      expect(reg.runningIds()).toEqual(["task-15000"]);
      reg.observeStep({
        step_index: 15001,
        type: "GENERIC",
        created_at: "2026-12-14T07:30:05Z",
        content:
          "Created At: 2026-12-14T15:30:05+08:00\nNo background tasks are currently running.",
      });
      expect(reg.runningIds()).toEqual([]);

      // 3b. Subagent spawn/completion and system restart notice
      reg.observeStep({
        step_index: 15010,
        type: "PLANNER_RESPONSE",
        created_at: "2026-12-14T07:31:00Z",
        tool_calls: [
          {
            id: "tc_sub_1",
            name: "invoke_subagent",
            args: { Role: "Codebase Researcher", TypeName: "research" },
          },
        ],
      });
      reg.observeStep({
        step_index: 15011,
        type: "GENERIC",
        created_at: "2026-12-14T07:31:01Z",
        content:
          'Created the following subagent:\n{"conversationId":"sub-conv-1"}\nWaiting for reply.',
      });
      expect(reg.runningIds()).toEqual(["sub-conv-1"]);
      reg.observeMessageFile({
        sender: "sub-conv-1",
        timestamp: "2026-12-14T07:31:20Z",
        content: "Research complete.",
      });
      expect(reg.runningIds()).toEqual([]);

      reg.observeStep({
        step_index: 15012,
        type: "GENERIC",
        created_at: "2026-12-14T07:32:00Z",
        content: `Tool is running as a background task with task id: ${sessionId}/task-15012`,
      });
      expect(reg.runningIds()).toEqual(["task-15012"]);
      reg.observeMessageFile({
        sender: "system",
        timestamp: "2026-12-14T07:32:10Z",
        content: "All your subagents and background tasks have been stopped due to restart.",
      });
      expect(reg.runningIds()).toEqual([]);

      // 4. readOutput enforces bounded reads & fail-closed path confinement inside tasksDir
      writeFileSync(join(layout.tasksDir, "task-14306.log"), "line1\nline2\n");
      const okOut = await reg.readOutput("task-14306");
      expect(okOut).toEqual({ output: "line1\nline2\n", truncated: false });

      // Symlink escaping outside tasksDir MUST fail closed with BackgroundTaskOutputAccessError
      const secretFile = join(appDataDir, "secret.txt");
      writeFileSync(secretFile, "TOP_SECRET");
      symlinkSync(secretFile, join(layout.tasksDir, "task-15000.log"));
      await expect(reg.readOutput("task-15000")).rejects.toBeInstanceOf(
        BackgroundTaskOutputAccessError,
      );
      await expect(reg.readOutput("task-missing")).rejects.toBeInstanceOf(
        BackgroundTaskNotFoundError,
      );

      // Verify snapshots were emitted on state transitions
      expect(snapshots.length).toBeGreaterThan(0);
    } finally {
      rmSync(appDataDir, { recursive: true, force: true });
    }
  });

  test("AgyBrainMonitor skips historical tasks on resume and tracks/reconciles live tasks via polling", () => {
    const appDataDir = mkdtempSync(join(tmpdir(), "agy-monitor-resume-"));
    const sessionId = "sess-resume-1";
    const layout = makeBrainLayout(appDataDir, sessionId);
    const reports: BackgroundTask[][] = [];
    let touched = 0;

    try {
      // Pre-populate historical transcript with an old unfinished timer (prior process)
      appendFileSync(
        layout.transcriptPath,
        `${JSON.stringify({
          step_index: 10,
          type: "GENERIC",
          created_at: "2026-12-14T01:00:00Z",
          content: `Tool is running as a background task with task id: ${sessionId}/task-10`,
        })}\n`,
      );

      const monitor = new AgyBrainMonitor({
        sessionKey: "thread:thr_r:agt_neon",
        agentId: "agt_neon",
        appDataDir,
        pollIntervalMs: 0, // manual poll for deterministic testing
        onTouch: () => {
          touched += 1;
        },
        report: (_key, tasks) => reports.push(tasks),
      });

      monitor.activateSession(sessionId, true);
      monitor.pollNow();
      expect(monitor.registry.runningIds()).toEqual([]);
      expect(touched).toBe(0);

      // Append a new timer after resume
      appendFileSync(
        layout.transcriptPath,
        `${JSON.stringify({
          step_index: 20,
          type: "PLANNER_RESPONSE",
          created_at: "2026-12-14T07:20:00Z",
          tool_calls: [
            {
              id: "tc_new_timer",
              name: "schedule",
              args: { DurationSeconds: 60, Prompt: "Wait", TimerCondition: "any" },
            },
          ],
        })}\n${JSON.stringify({
          step_index: 21,
          type: "GENERIC",
          created_at: "2026-12-14T07:20:01Z",
          content: `Tool is running as a background task with task id: ${sessionId}/task-21`,
        })}\n`,
      );
      monitor.pollNow();
      expect(monitor.registry.runningIds()).toEqual(["task-21"]);
      expect(touched).toBe(1);

      // Early cancel via steps/21/output.txt -> stops task & stops touching idle timer!
      writeStepOutput(
        layout.stepsDir,
        21,
        "Duration: 3s\nTimer cancelled early: its early-termination condition (any) was met by a message from sid/task-19.",
      );
      monitor.pollNow();
      expect(monitor.registry.runningIds()).toEqual([]);
      const touchAfterCancel = touched;
      monitor.pollNow();
      expect(touched).toBe(touchAfterCancel);
      expect(reports[reports.length - 1]?.filter((t) => t.status === "running")).toEqual([]);
      monitor.dispose();
    } finally {
      rmSync(appDataDir, { recursive: true, force: true });
    }
  });

  test("end-to-end AgyRuntimePlugin wires onBackgroundTasks, readBackgroundTaskOutput, and stopBackgroundTask", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "agy-plugin-bg-e2e-"));
    const appDataDir = join(tmpDir, "appdata");
    const sessionId = "sess-e2e-bg-1";
    const layout = makeBrainLayout(appDataDir, sessionId);
    const bgWorker = join(tmpDir, "bg-worker.ts");
    writeFileSync(bgWorker, "setInterval(() => {}, 1000);\n");
    const bgCmdLine = `${process.execPath} run ${bgWorker} --agy-bg-marker-50`;
    const mockScript = join(tmpDir, "mock-agy.ts");

    // Mock agy acp that spawns a real descendant background process and writes transcript entries
    writeFileSync(
      mockScript,
      `
import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const appDataDir = process.env.TEST_APPDATA!;
const sessionId = "${sessionId}";
const sysGen = join(appDataDir, "brain", sessionId, ".system_generated");
const transcriptPath = join(sysGen, "logs", "transcript_full.jsonl");
const taskLogPath = join(sysGen, "tasks", "task-50.log");
let childProc: ReturnType<typeof Bun.spawn> | null = null;

function cleanupChild() {
  if (!childProc) return;
  try {
    process.kill(-childProc.pid, "SIGKILL");
  } catch {
    // process group already exited
  }
  try {
    childProc.kill("SIGKILL");
  } catch {
    // process already exited
  }
}

process.on("SIGTERM", () => {
  cleanupChild();
  process.exit(0);
});
process.on("SIGINT", () => {
  cleanupChild();
  process.exit(0);
});

function send(obj: unknown) {
  process.stdout.write(JSON.stringify(obj) + "\\n");
}

const decoder = new TextDecoder();
let buf = "";
try {
  for await (const chunk of Bun.stdin.stream()) {
    buf += decoder.decode(chunk, { stream: true });
    let nl: number;
    while ((nl = buf.indexOf("\\n")) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      const req = JSON.parse(line);
      if (req.method === "initialize") {
        send({ jsonrpc: "2.0", id: req.id, result: { protocolVersion: 1 } });
      } else if (req.method === "session/new") {
        send({
          jsonrpc: "2.0",
          id: req.id,
          result: {
            sessionId,
            modes: { currentModeId: "default", availableModes: [{ id: "default" }] },
          },
        });
      } else if (req.method === "session/set_mode") {
        send({ jsonrpc: "2.0", id: req.id, result: {} });
      } else if (req.method === "session/prompt") {
        const cmdLine = ${JSON.stringify(bgCmdLine)};
        childProc = Bun.spawn(["bash", "-c", "exec " + cmdLine], {
          stdout: "ignore",
          stderr: "ignore",
          detached: true,
        });
        writeFileSync(taskLogPath, "started background worker\\nready\\n");
        appendFileSync(
          transcriptPath,
          JSON.stringify({
            step_index: 49,
            type: "PLANNER_RESPONSE",
            created_at: new Date().toISOString(),
            tool_calls: [{ id: "tc50", name: "run_command", args: { CommandLine: cmdLine, toolSummary: "BG worker" } }],
          }) + "\\n" +
          JSON.stringify({
            step_index: 50,
            type: "GENERIC",
            created_at: new Date().toISOString(),
            content:
              "Tool is running as a background task with task id: " + sessionId + "/task-50\\n" +
              "Task Description: " + cmdLine + "\\n" +
              "Task logs are available at: file://" + taskLogPath,
          }) + "\\n",
        );
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "spawned" } } },
        });
        send({ jsonrpc: "2.0", id: req.id, result: { stopReason: "end_turn" } });
      }
    }
  }
} finally {
  cleanupChild();
}
`,
    );

    const registered: AgentRuntimeProvider[] = [];
    const host = createTestHost();
    host.engine.provideHostService("runtimes", {
      register(provider: AgentRuntimeProvider) {
        registered.push(provider);
        return () => {};
      },
      get: () => undefined,
      list: () => [],
    });

    const plugin = createAgyRuntimePlugin({
      command: process.execPath,
      prefixArgs: ["run", mockScript],
      appDataDir,
      brainPollIntervalMs: 25,
      env: { TEST_APPDATA: appDataDir },
    });

    const observed: Array<{ sessionKey: string; runningIds: string[] }> = [];
    try {
      host.register(plugin);
      await host.start();
      const provider = registered[0];
      expect(provider).toBeDefined();
      expect(provider?.onBackgroundTasks).toBeDefined();
      expect(provider?.readBackgroundTaskOutput).toBeDefined();
      expect(provider?.stopBackgroundTask).toBeDefined();
      if (!provider) throw new Error("provider missing");

      const unsub = provider.onBackgroundTasks?.((sessionKey, tasks) => {
        observed.push({
          sessionKey,
          runningIds: tasks.filter((t) => t.status === "running").map((t) => t.id),
        });
      });

      const req = makeReq({ workspacePath: tmpDir });
      const sess = await provider.startSession(req);
      await sess.send({ prompt: "run bg", attachments: [] });
      const events: string[] = [];
      for await (const ev of sess.events()) {
        events.push(ev.type);
      }
      expect(events).toContain("completed");

      // Wait briefly for poll to observe task-50
      const deadline = Date.now() + 2_000;
      while (Date.now() < deadline) {
        if (observed.some((o) => o.runningIds.includes("task-50"))) break;
        await Bun.sleep(25);
      }
      expect(observed.some((o) => o.runningIds.includes("task-50"))).toBe(true);

      // Read task output
      const out = await provider.readBackgroundTaskOutput?.(req.sessionKey, "task-50");
      expect(out).toEqual({ output: "started background worker\nready\n", truncated: false });

      // Stop running shell task -> kills descendant process and reports empty running list
      await provider.stopBackgroundTask?.(req.sessionKey, "task-50");
      expect(observed[observed.length - 1]?.runningIds).toEqual([]);

      // Second stop returns BackgroundTaskNotFoundError
      await expect(provider.stopBackgroundTask?.(req.sessionKey, "task-50")).rejects.toBeInstanceOf(
        BackgroundTaskNotFoundError,
      );

      // Append a monitor task, verify stopping it recycles the process and clears tasks
      appendFileSync(
        layout.transcriptPath,
        `${JSON.stringify({
          step_index: 51,
          type: "PLANNER_RESPONSE",
          created_at: new Date().toISOString(),
          tool_calls: [
            { id: "tc51", name: "schedule", args: { DurationSeconds: 60, Prompt: "watch" } },
          ],
        })}\n${JSON.stringify({
          step_index: 52,
          type: "GENERIC",
          created_at: new Date().toISOString(),
          content: `Tool is running as a background task with task id: ${sessionId}/task-52`,
        })}\n`,
      );
      const monDeadline = Date.now() + 2_000;
      while (Date.now() < monDeadline) {
        if (observed[observed.length - 1]?.runningIds.includes("task-52")) break;
        await Bun.sleep(25);
      }
      expect(observed[observed.length - 1]?.runningIds).toContain("task-52");

      await provider.stopBackgroundTask?.(req.sessionKey, "task-52");
      expect(observed[observed.length - 1]?.runningIds).toEqual([]);
      expect(sess.isAlive()).toBe(false);

      unsub?.();
      await sess.close();
      await provider.shutdown?.();
    } finally {
      await host.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
