import { describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createKernel } from "@agentx/kernel";
import { createClaudeRuntimePlugin } from "../../../plugins/runtime-claude/src/index.ts";

function writeMockClaudeBgScript(dir: string, logFile: string): string {
  const scriptPath = join(dir, "mock-claude-bg.mjs");
  const source = `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
import * as readline from "node:readline";

const logFile = ${JSON.stringify(logFile)};
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const sid = "claude-bg-sess-" + process.pid;
let bgTimer = null;

function emit(obj) {
  process.stdout.write(JSON.stringify(obj) + "\\n");
}

function log(entry) {
  appendFileSync(logFile, JSON.stringify({ pid: process.pid, ...entry }) + "\\n");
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
  if (msg.type === "control_response") {
    log({ kind: "control_response", response: msg.response });
    return;
  }
  if (msg.type === "control_request" && msg.request?.subtype === "interrupt") {
    log({ kind: "interrupt", request_id: msg.request_id });
    if (bgTimer) {
      clearTimeout(bgTimer);
      bgTimer = null;
    }
    emit({
      type: "control_response",
      response: { subtype: "success", request_id: msg.request_id },
    });
    emit({ type: "result", subtype: "error_during_execution", is_error: true, errors: ["interrupted"] });
    return;
  }
  if (msg.type !== "user") return;
  const text = String(msg.message?.content ?? "");
  log({ kind: "user", text });

  emit({ type: "system", subtype: "init", session_id: sid });

  if (text.includes("LAUNCH_BG_REPLY")) {
    emit({
      type: "assistant",
      message: { content: [{ type: "text", text: "Launched background job." }] },
    });
    emit({ type: "result", subtype: "success", result: "Launched background job.", session_id: sid });

    // After foreground turn ends, emit an idle background control_request (tool allow + AskUserQuestion deny)
    // followed by an unprompted background wakeup turn!
    setTimeout(() => {
      emit({
        type: "control_request",
        request_id: "idle_bash_1",
        request: { subtype: "can_use_tool", tool_name: "Bash", input: { command: "echo hi" } },
      });
      emit({
        type: "control_request",
        request_id: "idle_ask_2",
        request: { subtype: "can_use_tool", tool_name: "AskUserQuestion", input: { questions: [] } },
      });
    }, 30);

    setTimeout(() => {
      emit({
        type: "assistant",
        message: { content: [{ type: "text", text: "Background command finished: OK" }] },
      });
      emit({
        type: "result",
        subtype: "success",
        result: "Background command finished: OK",
        session_id: sid,
      });
    }, 90);
    return;
  }

  if (text.includes("LAUNCH_BG_CANCEL")) {
    emit({
      type: "assistant",
      message: { content: [{ type: "text", text: "Launched long background job." }] },
    });
    emit({ type: "result", subtype: "success", result: "Launched long background job.", session_id: sid });

    setTimeout(() => {
      emit({
        type: "assistant",
        message: { content: [{ type: "text", text: "BG_STREAMING_START" }] },
      });
      bgTimer = setTimeout(() => {
        emit({
          type: "result",
          subtype: "success",
          result: "BG_SHOULD_NOT_COMPLETE",
          session_id: sid,
        });
      }, 4000);
    }, 40);
    return;
  }

  if (text.includes("LAUNCH_BG_UNRESPONSIVE")) {
    emit({
      type: "assistant",
      message: { content: [{ type: "text", text: "Launched unresponsive bg." }] },
    });
    emit({ type: "result", subtype: "success", result: "Launched unresponsive bg.", session_id: sid });

    setTimeout(() => {
      emit({
        type: "assistant",
        message: { content: [{ type: "text", text: "BG_HANG_START" }] },
      });
      // Intentionally ignore interrupts until killed by recycle/shutdown!
      rl.removeAllListeners("line");
      bgTimer = setTimeout(() => {
        emit({
          type: "result",
          subtype: "success",
          result: "BG_HANG_SHOULD_NOT_LEAK",
          session_id: sid,
        });
      }, 8000);
    }, 40);
    return;
  }

  if (text.includes("LAUNCH_BG_DECLINED")) {
    emit({
      type: "assistant",
      message: { content: [{ type: "text", text: "Launched declined bg." }] },
    });
    emit({ type: "result", subtype: "success", result: "Launched declined bg.", session_id: sid });

    setTimeout(() => {
      emit({
        type: "assistant",
        message: { content: [{ type: "text", text: "BG_DECLINED_DIRTY_START" }] },
      });
      bgTimer = setTimeout(() => {
        emit({
          type: "result",
          subtype: "success",
          result: "BG_DECLINED_STALE_RESULT",
          session_id: sid,
        });
      }, 150);
    }, 30);
    return;
  }

  emit({
    type: "assistant",
    message: { content: [{ type: "text", text: "FG_ECHO:" + text }] },
  });
  emit({ type: "result", subtype: "success", result: "FG_ECHO:" + text, session_id: sid });
});
`;
  writeFileSync(scriptPath, source, "utf8");
  chmodSync(scriptPath, 0o755);
  return scriptPath;
}

describe("M2 Batch 3c: Kernel + Claude persistent Background Turns integration (TDD)", () => {
  test("Claude runtime answers idle control_requests, adopts autonomous wakeup turn on same PID, cancels mid-background-turn cleanly, and keeps subsequent foreground turns isolated", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "agentx-claude-bg-"));
    const logFile = join(tmpDir, "claude-bg.log");
    const mockCmd = writeMockClaudeBgScript(tmpDir, logFile);
    const kernel = createKernel({ dbPath: ":memory:", setupToken: "tok-cbg" });
    kernel.engine.register(
      createClaudeRuntimePlugin({
        command: mockCmd,
        interruptTimeoutMs: 500,
      }),
    );

    try {
      await kernel.start();
      const { user, org, token } = await kernel.auth.setupAdmin({
        setupToken: "tok-cbg",
        username: "admin",
        displayName: "Admin",
        password: "password123",
      });
      const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
      const ws = kernel.chat.createWorkspace({
        orgId: org.id,
        name: "WS",
        path: tmpDir,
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
        name: "claude-bg",
      });
      const agent = kernel.chat.createAgent({
        orgId: org.id,
        kind: "claude",
        name: "ClaudeBG",
        handle: "claudebg",
        configWorkspaceId: ws.id,
        defaultWorkspaceId: ws.id,
      });
      kernel.chat.setConversationMembers("channel", ch.id, [{ agentId: agent.id }]);

      const bgReplyReceived = new Promise<void>((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error("Timed out waiting for Claude background turn reply")),
          3_000,
        );
        const unsub = kernel.engine.events.subscribe("message.created", "test-cbg", (raw) => {
          const msg = (raw as { message?: { body?: string; replyToId?: string | null } }).message;
          if (msg?.body === "Background command finished: OK") {
            clearTimeout(timer);
            unsub();
            resolve();
          }
        });
      });

      // 1. Trigger foreground turn that launches idle control_requests + autonomous background wakeup
      const send1 = await kernel.httpApp.request(
        `/api/core/conversations/channel/${ch.id}/messages`,
        {
          method: "POST",
          headers,
          body: JSON.stringify({ body: "LAUNCH_BG_REPLY" }),
        },
      );
      expect(send1.status).toBe(201);

      await bgReplyReceived;
      expect(await kernel.orchestrator.waitForIdle(2_000)).toBe(true);

      const msgsAfterBg = kernel.chat.listMessages("channel", ch.id);
      const bgMsg = msgsAfterBg.find((m) => m.body === "Background command finished: OK");
      expect(bgMsg).toBeDefined();
      expect(bgMsg?.senderType).toBe("agent");
      expect(bgMsg?.replyToId).toBeNull();
      expect((bgMsg?.metadata as { backgroundTurn?: boolean } | undefined)?.backgroundTurn).toBe(
        true,
      );

      // Verify idle control_requests were answered properly (Bash -> allow, AskUserQuestion -> deny)
      const logEntries = readFileSync(logFile, "utf8")
        .trim()
        .split("\n")
        .map(
          (l) =>
            JSON.parse(l) as {
              pid: number;
              kind: string;
              response?: { request_id?: string; response?: { behavior?: string } };
            },
        );
      const bashResp = logEntries.find(
        (e) => e.kind === "control_response" && e.response?.request_id === "idle_bash_1",
      );
      const askResp = logEntries.find(
        (e) => e.kind === "control_response" && e.response?.request_id === "idle_ask_2",
      );
      expect(bashResp?.response?.response?.behavior).toBe("allow");
      expect(askResp?.response?.response?.behavior).toBe("deny");

      // 2. Cancel an autonomous background turn mid-stream and verify subsequent foreground turn works cleanly on same PID!
      const bgStreaming = new Promise<void>((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error("Timed out waiting for BG_STREAMING_START")),
          3_000,
        );
        const unsub = kernel.engine.events.subscribe("run.delta", "test-cbg-delta", (raw) => {
          const text = (raw as { text?: string }).text ?? "";
          if (text.includes("BG_STREAMING_START")) {
            clearTimeout(timer);
            unsub();
            resolve();
          }
        });
      });

      await kernel.httpApp.request(`/api/core/conversations/channel/${ch.id}/messages`, {
        method: "POST",
        headers,
        body: JSON.stringify({ body: "LAUNCH_BG_CANCEL" }),
      });
      await bgStreaming;

      const cancelRes = await kernel.httpApp.request(
        `/api/core/conversations/channel/${ch.id}/cancel`,
        {
          method: "POST",
          headers,
          body: JSON.stringify({ agentId: agent.id }),
        },
      );
      expect(cancelRes.status).toBe(200);
      expect(((await cancelRes.json()) as { canceled: number }).canceled).toBe(1);
      expect(await kernel.orchestrator.waitForIdle(2_000)).toBe(true);

      // Next foreground turn must run cleanly without any stale background output leaking in!
      await kernel.httpApp.request(`/api/core/conversations/channel/${ch.id}/messages`, {
        method: "POST",
        headers,
        body: JSON.stringify({ body: "AFTER_BG_CANCEL" }),
      });
      expect(await kernel.orchestrator.waitForIdle(2_000)).toBe(true);

      const finalMsgs = kernel.chat.listMessages("channel", ch.id);
      expect(finalMsgs.some((m) => m.body === "FG_ECHO:AFTER_BG_CANCEL")).toBe(true);
      expect(finalMsgs.some((m) => m.body.includes("BG_SHOULD_NOT_COMPLETE"))).toBe(false);

      // Same persistent PID reused across foreground + background + post-cancel foreground!
      const userPids = new Set(
        readFileSync(logFile, "utf8")
          .trim()
          .split("\n")
          .map((l) => JSON.parse(l) as { pid: number; kind: string })
          .filter((e) => e.kind === "user")
          .map((e) => e.pid),
      );
      expect(userPids.size).toBe(1);
    } finally {
      await kernel.shutdown();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("recycles unresponsive Claude background turn on cancel, rebinds after plugin reload, recycles declined unfinished turns, and shuts down cleanly mid-background-turn", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "agentx-claude-bg-edge-"));
    const logFile = join(tmpDir, "claude-bg-edge.log");
    const mockCmd = writeMockClaudeBgScript(tmpDir, logFile);
    const kernel = createKernel({ dbPath: ":memory:", setupToken: "tok-cbg2" });
    kernel.engine.register(
      createClaudeRuntimePlugin({
        command: mockCmd,
        interruptTimeoutMs: 120,
        backgroundTurnClaimTimeoutMs: 120,
      }),
    );

    const isAlive = (pid: number): boolean => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };

    try {
      await kernel.start();
      const { user, org, token } = await kernel.auth.setupAdmin({
        setupToken: "tok-cbg2",
        username: "admin",
        displayName: "Admin",
        password: "password123",
      });
      const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
      const ws = kernel.chat.createWorkspace({
        orgId: org.id,
        name: "WS",
        path: tmpDir,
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
        name: "claude-bg-edge",
      });
      const agent = kernel.chat.createAgent({
        orgId: org.id,
        kind: "claude",
        name: "ClaudeEdge",
        handle: "claudeedge",
        configWorkspaceId: ws.id,
        defaultWorkspaceId: ws.id,
      });
      kernel.chat.setConversationMembers("channel", ch.id, [{ agentId: agent.id }]);

      const waitForDelta = (needle: string) =>
        new Promise<void>((resolve, reject) => {
          const timer = setTimeout(
            () => reject(new Error(`Timed out waiting for delta "${needle}"`)),
            3_000,
          );
          const unsub = kernel.engine.events.subscribe("run.delta", `t-${needle}`, (raw) => {
            if (((raw as { text?: string }).text ?? "").includes(needle)) {
              clearTimeout(timer);
              unsub();
              resolve();
            }
          });
        });

      const waitForMessage = (body: string) =>
        new Promise<void>((resolve, reject) => {
          const timer = setTimeout(
            () => reject(new Error(`Timed out waiting for message "${body}"`)),
            3_000,
          );
          const unsub = kernel.engine.events.subscribe("message.created", `m-${body}`, (raw) => {
            const msg = (raw as { message?: { body?: string } }).message;
            if (msg?.body === body) {
              clearTimeout(timer);
              unsub();
              resolve();
            }
          });
        });

      // 1. Unresponsive cancel mid-background-turn recycles the process onto a fresh PID
      const hangStarted = waitForDelta("BG_HANG_START");
      await kernel.httpApp.request(`/api/core/conversations/channel/${ch.id}/messages`, {
        method: "POST",
        headers,
        body: JSON.stringify({ body: "LAUNCH_BG_UNRESPONSIVE" }),
      });
      await hangStarted;
      const cancelRes = await kernel.httpApp.request(
        `/api/core/conversations/channel/${ch.id}/cancel`,
        { method: "POST", headers, body: JSON.stringify({ agentId: agent.id }) },
      );
      expect(cancelRes.status).toBe(200);
      expect(await kernel.orchestrator.waitForIdle(3_000)).toBe(true);

      await kernel.httpApp.request(`/api/core/conversations/channel/${ch.id}/messages`, {
        method: "POST",
        headers,
        body: JSON.stringify({ body: "AFTER_UNRESPONSIVE_RECYCLE" }),
      });
      expect(await kernel.orchestrator.waitForIdle(2_000)).toBe(true);

      const log1 = readFileSync(logFile, "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as { pid: number; kind: string; text?: string });
      const hangPid = log1.find(
        (e) => e.kind === "user" && e.text?.includes("LAUNCH_BG_UNRESPONSIVE"),
      )?.pid;
      const afterPid = log1.find(
        (e) => e.kind === "user" && e.text?.includes("AFTER_UNRESPONSIVE_RECYCLE"),
      )?.pid;
      expect(hangPid).toBeDefined();
      expect(afterPid).toBeDefined();
      expect(afterPid).not.toBe(hangPid);
      expect(isAlive(hangPid as number)).toBe(false);
      expect(
        kernel.chat
          .listMessages("channel", ch.id)
          .some((m) => m.body === "FG_ECHO:AFTER_UNRESPONSIVE_RECYCLE"),
      ).toBe(true);

      // 2. Declined unfinished background turn (agent removed before wakeup) recycles dirty stdout
      await kernel.httpApp.request(`/api/core/conversations/channel/${ch.id}/messages`, {
        method: "POST",
        headers,
        body: JSON.stringify({ body: "LAUNCH_BG_DECLINED" }),
      });
      expect(await kernel.orchestrator.waitForIdle(2_000)).toBe(true);
      // Remove agent from channel before the 30ms background turn arrives -> host declines!
      kernel.chat.setConversationMembers("channel", ch.id, []);
      await Bun.sleep(90);
      // Re-add agent and send a fresh foreground turn BEFORE the 150ms stale result would have fired
      kernel.chat.setConversationMembers("channel", ch.id, [{ agentId: agent.id }]);
      await kernel.httpApp.request(`/api/core/conversations/channel/${ch.id}/messages`, {
        method: "POST",
        headers,
        body: JSON.stringify({ body: "CLEAN_AFTER_DECLINED_BG" }),
      });
      expect(await kernel.orchestrator.waitForIdle(2_000)).toBe(true);
      const msgsAfterDecline = kernel.chat.listMessages("channel", ch.id);
      expect(msgsAfterDecline.some((m) => m.body === "FG_ECHO:CLEAN_AFTER_DECLINED_BG")).toBe(true);
      expect(msgsAfterDecline.some((m) => m.body.includes("BG_DECLINED_STALE_RESULT"))).toBe(false);

      // 3. Reloading runtime-claude cleanly rebinds onBackgroundTurn to the new provider instance
      await kernel.engine.reloadPlugin("@agentx/plugin-runtime-claude");
      const bgAfterReload = waitForMessage("Background command finished: OK");
      await kernel.httpApp.request(`/api/core/conversations/channel/${ch.id}/messages`, {
        method: "POST",
        headers,
        body: JSON.stringify({ body: "LAUNCH_BG_REPLY" }),
      });
      await bgAfterReload;
      expect(await kernel.orchestrator.waitForIdle(2_000)).toBe(true);

      // 4. Graceful kernel.shutdown() mid-background-turn kills child & exits with zero DB errors
      const hangBeforeShutdown = waitForDelta("BG_HANG_START");
      await kernel.httpApp.request(`/api/core/conversations/channel/${ch.id}/messages`, {
        method: "POST",
        headers,
        body: JSON.stringify({ body: "LAUNCH_BG_UNRESPONSIVE" }),
      });
      await hangBeforeShutdown;
      const logBeforeShutdown = readFileSync(logFile, "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as { pid: number; kind: string });
      const shutdownPid = logBeforeShutdown[logBeforeShutdown.length - 1]?.pid;
      expect(shutdownPid).toBeDefined();

      await kernel.shutdown();
      expect(kernel.orchestrator.listActiveRuns("channel", ch.id)).toHaveLength(0);
      expect(isAlive(shutdownPid as number)).toBe(false);
    } finally {
      await kernel.shutdown().catch(() => {});
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
