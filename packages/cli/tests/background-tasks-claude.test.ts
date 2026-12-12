import { describe, expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createKernel } from "@agentx/kernel";
import type { BackgroundTask, BackgroundTaskOutput } from "@agentx/plugin-sdk";
import { createClaudeRuntimePlugin } from "../../../plugins/runtime-claude/src/index.ts";
import {
  claudeSanitizeWorkspacePath,
  claudeTaskOutputBase,
  claudeTaskOutputBases,
  extractTaskOutputPathFromText,
} from "../../../plugins/runtime-claude/src/tasks.ts";

function writeMockClaudeTasksScript(
  dir: string,
  logFile: string,
  outsideSecretFile: string,
): string {
  const scriptPath = join(dir, "mock-claude-tasks.mjs");
  const source = `#!/usr/bin/env node
import { appendFileSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import * as readline from "node:readline";

const logFile = ${JSON.stringify(logFile)};
const outsideSecretFile = ${JSON.stringify(outsideSecretFile)};
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const sid = "claude-task-sess-" + process.pid;
let refusedAttempts = 0;

function emit(obj) {
  process.stdout.write(JSON.stringify(obj) + "\\n");
}

function log(entry) {
  appendFileSync(logFile, JSON.stringify({ pid: process.pid, ...entry }) + "\\n");
}

function taskOutputBase() {
  const tmp = process.env.CLAUDE_CODE_TMPDIR || process.env.TMPDIR || "/tmp";
  const sanitized = process.cwd().replace(/[^a-zA-Z0-9]/g, "-");
  const uid = typeof process.getuid === "function" ? process.getuid() : 0;
  return join(tmp, "claude-" + uid, sanitized);
}

rl.on("line", (raw) => {
  const line = raw.trim();
  if (!line) return;
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }

  if (msg.type === "control_request" && msg.request?.subtype === "stop_task") {
    const taskId = msg.request.task_id;
    log({ kind: "stop_task", request_id: msg.request_id, task_id: taskId });
    if (taskId === "refused_task") {
      refusedAttempts++;
      if (refusedAttempts === 1) {
        emit({
          type: "control_response",
          response: { subtype: "error", request_id: msg.request_id, error: "Permission denied to stop task" },
        });
        return;
      }
      emit({
        type: "control_response",
        response: { subtype: "success", request_id: msg.request_id },
      });
      return;
    }
    if (taskId === "deny_subtype_task") {
      emit({
        type: "control_response",
        response: { subtype: "deny", request_id: msg.request_id, error: "Denied by policy" },
      });
      return;
    }
    if (taskId === "malformed_ack_task") {
      // Malformed control_response without explicit subtype:"success" MUST NOT confirm stop!
      emit({
        type: "control_response",
        response: { request_id: msg.request_id },
      });
      return;
    }
    if (taskId === "silent_task") {
      // Intentionally do NOT send control_response so caller times out (504)!
      return;
    }
    if (taskId === "late_confirm_task") {
      // Reply AFTER the caller's short timeout so late confirmation reconciles cleanly!
      setTimeout(() => {
        emit({
          type: "control_response",
          response: { subtype: "success", request_id: msg.request_id },
        });
      }, 240);
      return;
    }
    if (taskId === "notify_first_task") {
      // Emit task_updated + task_notification BEFORE control_response (matches real Claude CLI!)
      emit({ type: "system", subtype: "task_updated", task_id: taskId, patch: { status: "killed" } });
      emit({ type: "system", subtype: "task_notification", task_id: taskId, status: "stopped", summary: "Killed" });
      setTimeout(() => {
        emit({
          type: "control_response",
          response: { subtype: "success", request_id: msg.request_id },
        });
      }, 25);
      return;
    }
    emit({
      type: "control_response",
      response: { subtype: "success", request_id: msg.request_id },
    });
    return;
  }

  if (msg.type === "control_request" && msg.request?.subtype === "interrupt") {
    log({ kind: "interrupt", request_id: msg.request_id });
    return;
  }

  if (msg.type !== "user") return;
  const text = String(msg.message?.content ?? "");
  log({ kind: "user", text });

  emit({ type: "system", subtype: "init", session_id: sid });

  if (text.includes("START_ALL_KINDS")) {
    const base = taskOutputBase();
    const tasksDir = join(base, sid, "tasks");
    mkdirSync(tasksDir, { recursive: true });

    // 1. Shell task with > 64 KiB output named via tool_result
    const shellOut = join(tasksDir, "shell_1.output");
    const bigLines = Array.from({ length: 1800 }, (_, i) => "line-" + String(i).padStart(4, "0") + "-abcdefghijklmnopqrstuvwxyz0123456789\\n").join("");
    writeFileSync(shellOut, bigLines);

    // 2. Monitor task discovered via default <base>/<sid>/tasks/<taskId>.output path
    const monitorOut = join(tasksDir, "mon_1.output");
    writeFileSync(monitorOut, "watching build...\\nready\\n");

    // 3. Symlink escape attack inside tasksDir pointing to outsideSecretFile
    const symlinkOut = join(tasksDir, "evil_sym.output");
    try { symlinkSync(outsideSecretFile, symlinkOut); } catch {}

    emit({
      type: "assistant",
      message: {
        content: [
          { type: "tool_use", id: "tu_shell", name: "Bash", input: { command: "npm run dev" } },
          { type: "tool_use", id: "tu_mon", name: "Monitor", input: { command: "tail -f app.log" } },
          { type: "tool_use", id: "tu_agent", name: "Agent", input: {} },
          { type: "tool_use", id: "tu_evil_direct", name: "Bash", input: { command: "cat /etc/passwd" } },
          { type: "tool_use", id: "tu_evil_sym", name: "Bash", input: { command: "ln -s secret" } },
        ],
      },
    });
    emit({
      type: "user",
      message: {
        content: [
          { type: "tool_result", tool_use_id: "tu_shell", content: "Running in background. Output is being written to: " + shellOut },
          { type: "tool_result", tool_use_id: "tu_evil_direct", content: "Output is being written to: " + outsideSecretFile },
          { type: "tool_result", tool_use_id: "tu_evil_sym", content: "Output is being written to: " + symlinkOut },
        ],
      },
    });
    emit({ type: "system", subtype: "task_started", task_id: "shell_1", task_type: "local_bash", description: "Dev server", tool_use_id: "tu_shell", is_backgrounded: true });
    emit({ type: "system", subtype: "task_started", task_id: "mon_1", task_type: "local_bash", description: "Log monitor", tool_use_id: "tu_mon", is_backgrounded: true });
    emit({ type: "system", subtype: "task_started", task_id: "agent_1", task_type: "local_agent", description: "Background reviewer", tool_use_id: "tu_agent", is_backgrounded: true });
    emit({ type: "system", subtype: "task_started", task_id: "evil_direct", task_type: "local_bash", description: "Direct escape", tool_use_id: "tu_evil_direct", is_backgrounded: true });
    emit({ type: "system", subtype: "task_started", task_id: "evil_sym", task_type: "local_bash", description: "Symlink escape", tool_use_id: "tu_evil_sym", is_backgrounded: true });
    emit({ type: "assistant", message: { content: [{ type: "text", text: "Started all background tasks." }] } });
    emit({ type: "result", subtype: "success", result: "Started all background tasks.", session_id: sid });
    return;
  }

  if (text.includes("IDLE_FINISH_MON")) {
    emit({ type: "assistant", message: { content: [{ type: "text", text: "Will finish monitor while idle." }] } });
    emit({ type: "result", subtype: "success", result: "Will finish monitor while idle.", session_id: sid });
    setTimeout(() => {
      // Drop mon_1 & evil_* from background_tasks_changed while keeping agent_1 (foreground/agent task ends by notification)
      emit({
        type: "system",
        subtype: "background_tasks_changed",
        tasks: [],
      });
      emit({
        type: "system",
        subtype: "task_notification",
        task_id: "agent_1",
        status: "completed",
        summary: "Review finished",
      });
    }, 30);
    return;
  }

  if (text.includes("START_TASK_FOR_RECYCLE")) {
    emit({ type: "system", subtype: "task_started", task_id: "recycle_task_" + process.pid, task_type: "local_bash", description: "Task on PID " + process.pid, command: "sleep 999", is_backgrounded: true });
    emit({ type: "assistant", message: { content: [{ type: "text", text: "Started recycle task." }] } });
    emit({ type: "result", subtype: "success", result: "Started recycle task.", session_id: sid });
    return;
  }

  if (text.includes("START_STOP_CASES")) {
    const base = taskOutputBase();
    const tasksDir = join(base, sid, "tasks");
    mkdirSync(tasksDir, { recursive: true });
    for (const tid of ["refused_task", "deny_subtype_task", "malformed_ack_task", "silent_task", "late_confirm_task", "notify_first_task"]) {
      const f = join(tasksDir, tid + ".output");
      writeFileSync(f, "running:" + tid + "\\n");
      emit({
        type: "assistant",
        message: { content: [{ type: "tool_use", id: "tu_" + tid, name: "Bash", input: { command: "run " + tid } }] },
      });
      emit({
        type: "user",
        tool_use_result: { backgroundOutputPath: f },
        message: {
          content: [
            {
              type: "tool_result",
              tool_use_id: "tu_" + tid,
              content: "Output is being written to: " + f + ". You will be notified when it completes.",
            },
          ],
        },
      });
      emit({
        type: "system",
        subtype: "task_started",
        task_id: tid,
        task_type: "local_bash",
        description: "Desc " + tid,
        tool_use_id: "tu_" + tid,
        is_backgrounded: true,
      });
    }
    emit({ type: "assistant", message: { content: [{ type: "text", text: "Started stop cases." }] } });
    emit({ type: "result", subtype: "success", result: "Started stop cases.", session_id: sid });
    return;
  }

  if (text.includes("HANG_FOR_CANCEL_RECYCLE")) {
    // Ignore interrupt so cancel times out and recycles the process!
    rl.removeAllListeners("line");
    emit({ type: "assistant", message: { content: [{ type: "text", text: "Hanging..." }] } });
    return;
  }

  emit({ type: "assistant", message: { content: [{ type: "text", text: "ECHO:" + text }] } });
  emit({ type: "result", subtype: "success", result: "ECHO:" + text, session_id: sid });
});
`;
  writeFileSync(scriptPath, source, "utf8");
  chmodSync(scriptPath, 0o755);
  return scriptPath;
}

describe("M2 Batch 3d: Kernel + Claude persistent Background Tasks integration (TDD)", () => {
  test("tracks shell/monitor/agent tasks, reads 64KiB tail output, blocks symlink/outside escapes (403), stops via control_request, reconciles idle completions, and stays consistent across process recycle & plugin reload", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "agentx-claude-bgtasks-"));
    const claudeTmpDir = join(tmpDir, "claude-tmp");
    const wsDir = join(tmpDir, "workspace");
    const secretDir = join(tmpDir, "outside-secret");
    mkdirSync(claudeTmpDir, { recursive: true });
    mkdirSync(wsDir, { recursive: true });
    mkdirSync(secretDir, { recursive: true });

    const outsideSecretFile = join(secretDir, "secret.txt");
    writeFileSync(outsideSecretFile, "TOP_SECRET_NEVER_LEAK");
    const logFile = join(tmpDir, "claude-tasks.log");
    const mockCmd = writeMockClaudeTasksScript(tmpDir, logFile, outsideSecretFile);

    const kernel = createKernel({ dbPath: ":memory:", setupToken: "tok-cbgt" });
    kernel.engine.register(
      createClaudeRuntimePlugin({
        command: mockCmd,
        interruptTimeoutMs: 250,
      }),
    );

    try {
      await kernel.start();
      const { user, org, token } = await kernel.auth.setupAdmin({
        setupToken: "tok-cbgt",
        username: "admin",
        displayName: "Admin",
        password: "password123",
      });
      const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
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
      const ch = kernel.chat.createChannel({
        orgId: org.id,
        projectId: prj.id,
        type: "text",
        name: "claude-bgtasks",
      });
      const agent = kernel.chat.createAgent({
        orgId: org.id,
        kind: "claude",
        name: "ClaudeTasks",
        handle: "claudetasks",
        configWorkspaceId: ws.id,
        defaultWorkspaceId: ws.id,
        env: { CLAUDE_CODE_TMPDIR: claudeTmpDir },
      });
      kernel.chat.setConversationMembers("channel", ch.id, [{ agentId: agent.id }]);

      // Verify helper path resolution matches env override
      expect(
        claudeTaskOutputBase(wsDir, { CLAUDE_CODE_TMPDIR: claudeTmpDir }).startsWith(claudeTmpDir),
      ).toBe(true);

      const sendMsg = async (body: string) => {
        const res = await kernel.httpApp.request(
          `/api/core/conversations/channel/${ch.id}/messages`,
          { method: "POST", headers, body: JSON.stringify({ body }) },
        );
        expect(res.status).toBe(201);
      };

      const getTasks = async (): Promise<BackgroundTask[]> => {
        const res = await kernel.httpApp.request(
          `/api/core/conversations/channel/${ch.id}/background-tasks`,
          { headers },
        );
        expect(res.status).toBe(200);
        return (await res.json()) as BackgroundTask[];
      };

      // 1. Start shell, monitor, agent, and malicious output-path tasks
      await sendMsg("START_ALL_KINDS");
      expect(await kernel.orchestrator.waitForIdle(2_000)).toBe(true);

      const tasks = await getTasks();
      const byId = new Map(tasks.map((t) => [t.id, t]));
      expect(byId.get("shell_1")).toMatchObject({
        kind: "shell",
        command: "npm run dev",
        description: "Dev server",
        hasOutput: true,
        status: "running",
      });
      expect(byId.get("mon_1")).toMatchObject({
        kind: "monitor",
        command: "tail -f app.log",
        description: "Log monitor",
        hasOutput: true,
        status: "running",
      });
      expect(byId.get("agent_1")).toMatchObject({
        kind: "agent",
        description: "Background reviewer",
        hasOutput: false,
        status: "running",
      });

      // 2. Read > 64 KiB shell tail output (truncated: true, clean whole-line boundary!)
      const shellOutRes = await kernel.httpApp.request(
        `/api/core/conversations/channel/${ch.id}/background-tasks/${agent.id}/shell_1/output`,
        { headers },
      );
      expect(shellOutRes.status).toBe(200);
      const shellOut = (await shellOutRes.json()) as BackgroundTaskOutput;
      expect(shellOut.truncated).toBe(true);
      expect(shellOut.output.startsWith("line-")).toBe(true);
      expect(shellOut.output.endsWith("line-1799-abcdefghijklmnopqrstuvwxyz0123456789\n")).toBe(
        true,
      );
      expect(Buffer.byteLength(shellOut.output, "utf8")).toBeLessThanOrEqual(64 * 1024);

      // Read default-path monitor output
      const monOutRes = await kernel.httpApp.request(
        `/api/core/conversations/channel/${ch.id}/background-tasks/${agent.id}/mon_1/output`,
        { headers },
      );
      expect(monOutRes.status).toBe(200);
      expect(await monOutRes.json()).toEqual({
        output: "watching build...\nready\n",
        truncated: false,
      });

      // 3. Output file boundary attacks: direct outside path AND symlink escape MUST both return 403!
      const evilDirectRes = await kernel.httpApp.request(
        `/api/core/conversations/channel/${ch.id}/background-tasks/${agent.id}/evil_direct/output`,
        { headers },
      );
      expect(evilDirectRes.status).toBe(403);
      expect(await evilDirectRes.text()).not.toContain("TOP_SECRET_NEVER_LEAK");

      const evilSymRes = await kernel.httpApp.request(
        `/api/core/conversations/channel/${ch.id}/background-tasks/${agent.id}/evil_sym/output`,
        { headers },
      );
      expect(evilSymRes.status).toBe(403);
      expect(await evilSymRes.text()).not.toContain("TOP_SECRET_NEVER_LEAK");

      // 4. Stop shell_1 via HTTP -> sends control_request(stop_task) to Claude stdin and removes shell_1 immediately
      const stopRes = await kernel.httpApp.request(
        `/api/core/conversations/channel/${ch.id}/background-tasks/${agent.id}/shell_1/stop`,
        { method: "POST", headers },
      );
      expect(stopRes.status).toBe(200);
      expect((await getTasks()).some((t) => t.id === "shell_1")).toBe(false);

      // Stopping already-stopped shell_1 returns 404
      expect(
        (
          await kernel.httpApp.request(
            `/api/core/conversations/channel/${ch.id}/background-tasks/${agent.id}/shell_1/stop`,
            { method: "POST", headers },
          )
        ).status,
      ).toBe(404);

      await Bun.sleep(30);
      const logAfterStop = readFileSync(logFile, "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as { kind: string; task_id?: string; pid: number });
      expect(logAfterStop.some((e) => e.kind === "stop_task" && e.task_id === "shell_1")).toBe(
        true,
      );

      // 5. Idle terminal cleanup via background_tasks_changed + task_notification clears ALL remaining tasks!
      await sendMsg("IDLE_FINISH_MON");
      expect(await kernel.orchestrator.waitForIdle(2_000)).toBe(true);
      await Bun.sleep(80);
      expect(await getTasks()).toEqual([]);

      // 6. Process recycle consistency: start task -> trigger unresponsive cancel recycle -> task IMMEDIATELY cleared!
      await sendMsg("START_TASK_FOR_RECYCLE");
      expect(await kernel.orchestrator.waitForIdle(2_000)).toBe(true);
      const beforeRecycle = await getTasks();
      expect(beforeRecycle).toHaveLength(1);
      const oldTaskId = beforeRecycle[0]?.id;

      const hangDelta = new Promise<void>((resolve) => {
        const unsub = kernel.engine.events.subscribe("run.delta", "wait-hang", (raw) => {
          if ((raw as { text?: string }).text?.includes("Hanging...")) {
            unsub();
            resolve();
          }
        });
      });
      await sendMsg("HANG_FOR_CANCEL_RECYCLE");
      await hangDelta;
      await kernel.httpApp.request(`/api/core/conversations/channel/${ch.id}/cancel`, {
        method: "POST",
        headers,
        body: JSON.stringify({ agentId: agent.id }),
      });
      expect(await kernel.orchestrator.waitForIdle(2_000)).toBe(true);
      expect(await getTasks()).toEqual([]);

      // Fresh process after recycle starts its own task cleanly (different PID, old task gone!)
      await sendMsg("START_TASK_FOR_RECYCLE");
      expect(await kernel.orchestrator.waitForIdle(2_000)).toBe(true);
      const afterRecycle = await getTasks();
      expect(afterRecycle).toHaveLength(1);
      expect(afterRecycle[0]?.id).not.toBe(oldTaskId);

      // 7. Config-signature respawn: rebinding member to ws2 kills old PID, clears old task,
      //    and dead old PID's exit MUST NOT clobber the new PID's task!
      const wsDir2 = join(tmpDir, "workspace-2");
      mkdirSync(wsDir2, { recursive: true });
      const ws2 = kernel.chat.createWorkspace({
        orgId: org.id,
        name: "WS2",
        path: wsDir2,
        createdBy: user.id,
      });
      const prevTaskId = afterRecycle[0]?.id;
      kernel.chat.setConversationMembers("channel", ch.id, [
        { agentId: agent.id, runWorkspaceId: ws2.id },
      ]);
      // Next foreground turn triggers ProcessPool signature rebuild (new cwd -> new signature -> new PID!)
      await sendMsg("PING_NEW_WORKSPACE");
      expect(await kernel.orchestrator.waitForIdle(2_000)).toBe(true);
      // Old PID's task is gone immediately!
      expect(await getTasks()).toEqual([]);

      await sendMsg("START_TASK_FOR_RECYCLE");
      expect(await kernel.orchestrator.waitForIdle(2_000)).toBe(true);
      await Bun.sleep(60);
      const ws2Tasks = await getTasks();
      expect(ws2Tasks).toHaveLength(1);
      expect(ws2Tasks[0]?.id).not.toBe(prevTaskId);

      // 8. Plugin reload while task is running clears stale tasks immediately & works cleanly after reload
      await kernel.engine.reloadPlugin("@agentx/plugin-runtime-claude");
      expect(await getTasks()).toEqual([]);

      await sendMsg("START_TASK_FOR_RECYCLE");
      expect(await kernel.orchestrator.waitForIdle(2_000)).toBe(true);
      expect(await getTasks()).toHaveLength(1);
    } finally {
      await kernel.shutdown().catch(() => {});
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("Batch 3d R1 P1 #1 & P2 #2 regressions: rejected/silent stop keeps task running (409/504), late confirmation reconciles, notify-first stop is idempotent, and special workspace paths/env precedence work", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "agentx-claude-bgtasks-r1-"));
    const claudeTmpDir = join(tmpDir, "claude-tmp");
    const wsDir = join(tmpDir, "workspace");
    const secretFile = join(tmpDir, "secret.txt");
    mkdirSync(claudeTmpDir, { recursive: true });
    mkdirSync(wsDir, { recursive: true });
    writeFileSync(secretFile, "SECRET");
    const logFile = join(tmpDir, "claude-r1.log");
    const mockCmd = writeMockClaudeTasksScript(tmpDir, logFile, secretFile);

    const kernel = createKernel({
      dbPath: ":memory:",
      setupToken: "tok-cbgt-r1",
      backgroundTaskOpTimeoutMs: 120,
    });
    kernel.engine.register(
      createClaudeRuntimePlugin({
        command: mockCmd,
        interruptTimeoutMs: 250,
      }),
    );

    try {
      await kernel.start();
      const { user, org, token } = await kernel.auth.setupAdmin({
        setupToken: "tok-cbgt-r1",
        username: "admin",
        displayName: "Admin",
        password: "password123",
      });
      const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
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
      const ch = kernel.chat.createChannel({
        orgId: org.id,
        projectId: prj.id,
        type: "text",
        name: "r1-stops",
      });
      const agent = kernel.chat.createAgent({
        orgId: org.id,
        kind: "claude",
        name: "ClaudeStopR1",
        handle: "claudestopr1",
        configWorkspaceId: ws.id,
        defaultWorkspaceId: ws.id,
        env: { CLAUDE_CODE_TMPDIR: claudeTmpDir },
      });
      kernel.chat.setConversationMembers("channel", ch.id, [{ agentId: agent.id }]);

      const getTasks = async (): Promise<BackgroundTask[]> => {
        const res = await kernel.httpApp.request(
          `/api/core/conversations/channel/${ch.id}/background-tasks`,
          { headers },
        );
        expect(res.status).toBe(200);
        return (await res.json()) as BackgroundTask[];
      };

      const sendRes = await kernel.httpApp.request(
        `/api/core/conversations/channel/${ch.id}/messages`,
        { method: "POST", headers, body: JSON.stringify({ body: "START_STOP_CASES" }) },
      );
      expect(sendRes.status).toBe(201);
      expect(await kernel.orchestrator.waitForIdle(2_000)).toBe(true);
      expect((await getTasks()).map((t) => t.id).sort()).toEqual([
        "deny_subtype_task",
        "late_confirm_task",
        "malformed_ack_task",
        "notify_first_task",
        "refused_task",
        "silent_task",
      ]);

      // 1a. subtype:"deny" -> HTTP 409 AND task stays running & output readable!
      const denySubtypeRes = await kernel.httpApp.request(
        `/api/core/conversations/channel/${ch.id}/background-tasks/${agent.id}/deny_subtype_task/stop`,
        { method: "POST", headers },
      );
      expect(denySubtypeRes.status).toBe(409);
      expect((await getTasks()).some((t) => t.id === "deny_subtype_task")).toBe(true);
      expect(
        (
          await kernel.httpApp.request(
            `/api/core/conversations/channel/${ch.id}/background-tasks/${agent.id}/deny_subtype_task/output`,
            { headers },
          )
        ).status,
      ).toBe(200);

      // 1b. Malformed control_response (only request_id, no explicit success) -> NOT confirmed -> HTTP 504 & stays running!
      const malformedRes = await kernel.httpApp.request(
        `/api/core/conversations/channel/${ch.id}/background-tasks/${agent.id}/malformed_ack_task/stop`,
        { method: "POST", headers },
      );
      expect(malformedRes.status).toBe(504);
      expect((await getTasks()).some((t) => t.id === "malformed_ack_task")).toBe(true);
      expect(
        (
          await kernel.httpApp.request(
            `/api/core/conversations/channel/${ch.id}/background-tasks/${agent.id}/malformed_ack_task/output`,
            { headers },
          )
        ).status,
      ).toBe(200);

      // 1. Rejected stop -> HTTP 409 AND task stays running & output readable!
      const refusedRes = await kernel.httpApp.request(
        `/api/core/conversations/channel/${ch.id}/background-tasks/${agent.id}/refused_task/stop`,
        { method: "POST", headers },
      );
      expect(refusedRes.status).toBe(409);
      expect((await getTasks()).some((t) => t.id === "refused_task")).toBe(true);
      const refusedOut = await kernel.httpApp.request(
        `/api/core/conversations/channel/${ch.id}/background-tasks/${agent.id}/refused_task/output`,
        { headers },
      );
      expect(refusedOut.status).toBe(200);
      expect(await refusedOut.json()).toEqual({
        output: "running:refused_task\n",
        truncated: false,
      });

      // 2. Silent stop -> HTTP 504 (waits for timeout!) AND task stays running & output readable!
      const t0 = Date.now();
      const silentRes = await kernel.httpApp.request(
        `/api/core/conversations/channel/${ch.id}/background-tasks/${agent.id}/silent_task/stop`,
        { method: "POST", headers },
      );
      expect(silentRes.status).toBe(504);
      expect(Date.now() - t0).toBeGreaterThanOrEqual(90);
      expect((await getTasks()).some((t) => t.id === "silent_task")).toBe(true);
      expect(
        (
          await kernel.httpApp.request(
            `/api/core/conversations/channel/${ch.id}/background-tasks/${agent.id}/silent_task/output`,
            { headers },
          )
        ).status,
      ).toBe(200);

      // 3. Late confirmation -> HTTP 504 initially, task still running, then after late control_response(success) task clears!
      const lateRes = await kernel.httpApp.request(
        `/api/core/conversations/channel/${ch.id}/background-tasks/${agent.id}/late_confirm_task/stop`,
        { method: "POST", headers },
      );
      expect(lateRes.status).toBe(504);
      expect((await getTasks()).some((t) => t.id === "late_confirm_task")).toBe(true);
      await Bun.sleep(220);
      expect((await getTasks()).some((t) => t.id === "late_confirm_task")).toBe(false);

      // 4. Terminal notification arriving BEFORE control_response -> HTTP 200 and idempotent!
      const notifyFirstRes = await kernel.httpApp.request(
        `/api/core/conversations/channel/${ch.id}/background-tasks/${agent.id}/notify_first_task/stop`,
        { method: "POST", headers },
      );
      expect(notifyFirstRes.status).toBe(200);
      expect((await getTasks()).some((t) => t.id === "notify_first_task")).toBe(false);
      await Bun.sleep(50);
      // Late control_response(success) for notify_first_task causes no errors; remaining tasks untouched!
      expect((await getTasks()).map((t) => t.id).sort()).toEqual([
        "deny_subtype_task",
        "malformed_ack_task",
        "refused_task",
        "silent_task",
      ]);

      // 5. Retrying stop on previously-rejected task succeeds cleanly (200) and removes it!
      const retryRefusedRes = await kernel.httpApp.request(
        `/api/core/conversations/channel/${ch.id}/background-tasks/${agent.id}/refused_task/stop`,
        { method: "POST", headers },
      );
      expect(retryRefusedRes.status).toBe(200);
      expect((await getTasks()).map((t) => t.id).sort()).toEqual([
        "deny_subtype_task",
        "malformed_ack_task",
        "silent_task",
      ]);

      // 6. Special path/env helpers: long path (>200 chars), symlink realpath, merged env precedence, trailing punctuation
      expect(
        extractTaskOutputPathFromText(
          "Output is being written to: /tmp/claude-1000/-ws/sid/tasks/t1.output. You will be notified.",
        ),
      ).toBe("/tmp/claude-1000/-ws/sid/tasks/t1.output");
      const longWs = join(tmpDir, "a".repeat(80), "b".repeat(80), "c".repeat(80));
      const longSanitized = claudeSanitizeWorkspacePath(longWs);
      expect(longSanitized.length).toBeGreaterThan(200);
      expect(longSanitized.length).toBeLessThan(220);
      const linkWs = join(tmpDir, "ws-link");
      symlinkSync(wsDir, linkWs);
      const linkBases = claudeTaskOutputBases(linkWs, { CLAUDE_CODE_TMPDIR: claudeTmpDir });
      expect(linkBases).toHaveLength(2);
      expect(linkBases[0]).toBe(claudeTaskOutputBase(wsDir, { CLAUDE_CODE_TMPDIR: claudeTmpDir }));
      const prevHostTmp = process.env.CLAUDE_CODE_TMPDIR;
      try {
        process.env.CLAUDE_CODE_TMPDIR = claudeTmpDir;
        const mergedBases = claudeTaskOutputBases(wsDir, { TMPDIR: join(tmpDir, "agent-tmp") });
        expect(mergedBases[0]?.startsWith(claudeTmpDir)).toBe(true);
      } finally {
        if (prevHostTmp === undefined) delete process.env.CLAUDE_CODE_TMPDIR;
        else process.env.CLAUDE_CODE_TMPDIR = prevHostTmp;
      }
    } finally {
      await kernel.shutdown().catch(() => {});
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  const claudeBin = Bun.which("claude");
  (claudeBin ? test : test.skip)(
    "real Claude Code CLI: background Bash output & stop_task work for long (>200-char) workspace, symlink workspace, and host CLAUDE_CODE_TMPDIR precedence",
    async () => {
      const tmpDir = mkdtempSync(join(tmpdir(), "agentx-real-claude-bgtasks-"));
      const hostClaudeTmp = join(tmpDir, "host-claude-tmp");
      const agentTmp = join(tmpDir, "agent-tmp");
      const realWs = join(tmpDir, "real-workspace");
      const linkWs = join(tmpDir, "symlink-workspace");
      const longWs = join(tmpDir, "seg-a-".repeat(16), "seg-b-".repeat(16), "seg-c-".repeat(12));
      mkdirSync(hostClaudeTmp, { recursive: true });
      mkdirSync(agentTmp, { recursive: true });
      mkdirSync(realWs, { recursive: true });
      mkdirSync(longWs, { recursive: true });
      symlinkSync(realWs, linkWs);

      // Local mock Anthropic Messages SSE server (zero external network calls).
      let callCount = 0;
      const mockApi = Bun.serve({
        port: 0,
        async fetch(req) {
          const url = new URL(req.url);
          if (!url.pathname.endsWith("/v1/messages")) {
            return new Response(JSON.stringify({ ok: true }), {
              headers: { "content-type": "application/json" },
            });
          }
          const body = (await req.json()) as {
            messages?: Array<{ role?: string; content?: unknown }>;
            tools?: Array<{ name?: string }>;
          };
          const serialized = JSON.stringify(body.messages ?? []);
          const hasToolResult = serialized.includes("tool_result");
          const hasBashTool =
            Array.isArray(body.tools) && body.tools.some((t) => t?.name === "Bash");
          const marker = serialized.includes("MARKER_LONG")
            ? "MARKER_LONG_OK"
            : serialized.includes("MARKER_SYMLINK")
              ? "MARKER_SYMLINK_OK"
              : serialized.includes("MARKER_ENV")
                ? "MARKER_ENV_OK"
                : "";
          callCount++;

          const sse = (chunks: string[]) =>
            new Response(chunks.join(""), {
              headers: {
                "content-type": "text/event-stream; charset=utf-8",
                "cache-control": "no-cache",
              },
            });

          if (!hasToolResult && hasBashTool && marker) {
            const toolId = `toolu_bg_${callCount}`;
            const inputJson = JSON.stringify({
              command: `echo ${marker}; sleep 30`,
              run_in_background: true,
              description: `bg ${marker}`,
            });
            return sse([
              `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { id: `msg_${callCount}`, type: "message", role: "assistant", content: [], model: "claude-sonnet-4-6", stop_reason: null, usage: { input_tokens: 10, output_tokens: 1 } } })}\n\n`,
              `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: toolId, name: "Bash", input: {} } })}\n\n`,
              `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: inputJson } })}\n\n`,
              `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 0 })}\n\n`,
              `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 20 } })}\n\n`,
              `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`,
            ]);
          }

          return sse([
            `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { id: `msg_${callCount}`, type: "message", role: "assistant", content: [], model: "claude-sonnet-4-6", stop_reason: null, usage: { input_tokens: 10, output_tokens: 1 } } })}\n\n`,
            `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } })}\n\n`,
            `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Background command started." } })}\n\n`,
            `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 0 })}\n\n`,
            `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 5 } })}\n\n`,
            `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`,
          ]);
        },
      });

      const prevHostClaudeTmp = process.env.CLAUDE_CODE_TMPDIR;
      const kernel = createKernel({ dbPath: ":memory:", setupToken: "tok-real-claude-bgt" });
      kernel.engine.register(createClaudeRuntimePlugin({ command: claudeBin ?? "claude" }));

      try {
        process.env.CLAUDE_CODE_TMPDIR = hostClaudeTmp;
        await kernel.start();
        const { user, org, token } = await kernel.auth.setupAdmin({
          setupToken: "tok-real-claude-bgt",
          username: "admin",
          displayName: "Admin",
          password: "password123",
        });
        const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
        const baseEnv = {
          ANTHROPIC_BASE_URL: `http://127.0.0.1:${mockApi.port}`,
          ANTHROPIC_API_KEY: "sk-ant-mock-local-test",
          DISABLE_TELEMETRY: "1",
          DISABLE_ERROR_REPORTING: "1",
          CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
        };

        const runRealCase = async (
          name: string,
          wsPath: string,
          markerPrompt: string,
          expectedMarker: string,
          extraEnv: Record<string, string>,
        ) => {
          const ws = kernel.chat.createWorkspace({
            orgId: org.id,
            name: `WS-${name}`,
            path: wsPath,
            createdBy: user.id,
          });
          const prj = kernel.chat.createProject({
            orgId: org.id,
            name: `Prj-${name}`,
            workspaceId: ws.id,
            createdBy: user.id,
          });
          const ch = kernel.chat.createChannel({
            orgId: org.id,
            projectId: prj.id,
            type: "text",
            name: `ch-${name}`,
          });
          const agent = kernel.chat.createAgent({
            orgId: org.id,
            kind: "claude",
            name: `Claude-${name}`,
            handle: `claude${name}`,
            configWorkspaceId: ws.id,
            defaultWorkspaceId: ws.id,
            env: { ...baseEnv, ...extraEnv },
          });
          kernel.chat.setConversationMembers("channel", ch.id, [{ agentId: agent.id }]);

          const msgRes = await kernel.httpApp.request(
            `/api/core/conversations/channel/${ch.id}/messages`,
            {
              method: "POST",
              headers,
              body: JSON.stringify({ body: markerPrompt }),
            },
          );
          expect(msgRes.status).toBe(201);
          expect(await kernel.orchestrator.waitForIdle(15_000)).toBe(true);

          const tasksRes = await kernel.httpApp.request(
            `/api/core/conversations/channel/${ch.id}/background-tasks`,
            { headers },
          );
          expect(tasksRes.status).toBe(200);
          const tasks = (await tasksRes.json()) as BackgroundTask[];
          expect(tasks).toHaveLength(1);
          const task = tasks[0];
          expect(task?.status).toBe("running");

          // Poll briefly for the shell echo to flush into the task output file
          let outputBody: BackgroundTaskOutput | null = null;
          for (let i = 0; i < 20; i++) {
            const outRes = await kernel.httpApp.request(
              `/api/core/conversations/channel/${ch.id}/background-tasks/${agent.id}/${task?.id}/output`,
              { headers },
            );
            expect(outRes.status).toBe(200);
            outputBody = (await outRes.json()) as BackgroundTaskOutput;
            if (outputBody.output.includes(expectedMarker)) break;
            await Bun.sleep(50);
          }
          expect(outputBody?.output).toContain(expectedMarker);

          // Real stop_task confirmation -> HTTP 200 and task cleared!
          const stopRes = await kernel.httpApp.request(
            `/api/core/conversations/channel/${ch.id}/background-tasks/${agent.id}/${task?.id}/stop`,
            { method: "POST", headers },
          );
          expect(stopRes.status).toBe(200);
          const afterStopRes = await kernel.httpApp.request(
            `/api/core/conversations/channel/${ch.id}/background-tasks`,
            { headers },
          );
          expect(await afterStopRes.json()).toEqual([]);
        };

        // Case 1: Long >200-char workspace path
        await runRealCase("long", longWs, "MARKER_LONG", "MARKER_LONG_OK", {
          CLAUDE_CODE_TMPDIR: hostClaudeTmp,
        });
        // Case 2: Symlinked workspace (wsLink -> realWs)
        await runRealCase("symlink", linkWs, "MARKER_SYMLINK", "MARKER_SYMLINK_OK", {
          CLAUDE_CODE_TMPDIR: hostClaudeTmp,
        });
        // Case 3: Host process.env.CLAUDE_CODE_TMPDIR takes precedence over agent.env.TMPDIR
        await runRealCase("env", realWs, "MARKER_ENV", "MARKER_ENV_OK", {
          TMPDIR: agentTmp,
        });
      } finally {
        if (prevHostClaudeTmp === undefined) delete process.env.CLAUDE_CODE_TMPDIR;
        else process.env.CLAUDE_CODE_TMPDIR = prevHostClaudeTmp;
        await kernel.shutdown().catch(() => {});
        mockApi.stop(true);
        rmSync(tmpDir, { recursive: true, force: true });
      }
    },
    30_000,
  );
});
