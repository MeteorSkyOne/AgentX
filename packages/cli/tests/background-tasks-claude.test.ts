import { describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createKernel } from "@agentx/kernel";
import type { BackgroundTask, BackgroundTaskOutput } from "@agentx/plugin-sdk";
import { createClaudeRuntimePlugin } from "../../../plugins/runtime-claude/src/index.ts";
import { claudeTaskOutputBase } from "../../../plugins/runtime-claude/src/tasks.ts";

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
    log({ kind: "stop_task", request_id: msg.request_id, task_id: msg.request.task_id });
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
});
