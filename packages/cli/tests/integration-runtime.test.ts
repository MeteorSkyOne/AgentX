import { describe, expect, test } from "bun:test";
import { unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createKernel } from "@agentx/kernel";
import { createClaudeRuntimePlugin } from "@agentx/plugin-runtime-claude";
import { createCodexRuntimePlugin } from "@agentx/plugin-runtime-codex";
import { createFakeRuntimePlugin } from "@agentx/plugin-runtime-fake";
import { createPiRuntimePlugin } from "@agentx/plugin-runtime-pi";
import { definePlugin } from "@agentx/plugin-sdk";

describe("Kernel + Real Runtimes Integration (M1 Review TDD)", () => {
  test("P0 #1 & P1 #3: Claude cancel prevents cross-turn leakage AND persists/resumes agent_sessions", async () => {
    const mockScript = join(tmpdir(), `mock-claude-int-${Date.now()}.ts`);
    await Bun.write(
      mockScript,
      `
const decoder = new TextDecoder();
let buf = "";
let timer = null;
const resumeIdx = process.argv.indexOf("--resume");
const resumed = resumeIdx >= 0 ? process.argv[resumeIdx + 1] : "";
console.log(JSON.stringify({ type: "system", subtype: "init", session_id: resumed || "claude_real_sess_77" }));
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
      if (text === "one") {
        console.log(JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "one-start" }] } }));
        timer = setTimeout(() => {
          console.log(JSON.stringify({ type: "result", subtype: "success", result: "one result" }));
          timer = null;
        }, 350);
      } else {
        console.log(JSON.stringify({ type: "result", subtype: "success", result: "REPLY=" + text + " RESUMED=" + resumed + " PID=" + process.pid }));
      }
    } else if (msg.type === "control_request" && msg.request?.subtype === "interrupt") {
      // Simulate non-interruptible slow process when IGNORE_INT=1 so fallback recycle is also exercised
      if (timer && !process.env.IGNORE_INT) {
        clearTimeout(timer);
        timer = null;
        console.log(JSON.stringify({ type: "result", subtype: "error", is_error: true, result: "Interrupted" }));
      }
    }
  }
}
`,
    );

    const kernel = createKernel({ dbPath: ":memory:", setupToken: "tok-rt" });
    kernel.engine.register(
      createClaudeRuntimePlugin({
        command: process.execPath,
        prefixArgs: ["run", mockScript],
        interruptTimeoutMs: 120,
      }),
    );

    try {
      await kernel.start();
      const { org, user } = await kernel.auth.setupAdmin({
        setupToken: "tok-rt",
        username: "admin",
        displayName: "Admin",
        password: "password123",
      });
      const ws = kernel.chat.createWorkspace({
        orgId: org.id,
        name: "Repo",
        path: tmpdir(),
        createdBy: user.id,
      });
      const prj = kernel.chat.createProject({
        orgId: org.id,
        name: "App",
        workspaceId: ws.id,
        createdBy: user.id,
      });
      const ch = kernel.chat.createChannel({
        orgId: org.id,
        projectId: prj.id,
        type: "text",
        name: "general",
      });
      const agent = kernel.chat.createAgent({
        orgId: org.id,
        kind: "claude",
        name: "Claude",
        handle: "claude",
        configWorkspaceId: ws.id,
        env: { IGNORE_INT: "1" },
      });
      kernel.chat.setConversationMembers("channel", ch.id, [{ agentId: agent.id }]);

      const seenEvents: string[] = [];
      let resolveDelta!: () => void;
      const gotDelta = new Promise<void>((r) => {
        resolveDelta = r;
      });
      kernel.engine.events.subscribe("run.delta", "test", () => {
        seenEvents.push("run.delta");
        resolveDelta();
      });
      kernel.engine.events.subscribe("run.canceled", "test", () => {
        seenEvents.push("run.canceled");
      });
      kernel.engine.events.subscribe("run.failed", "test", () => {
        seenEvents.push("run.failed");
      });

      // Send "one" -> wait for delta -> queue "two" -> cancel "one"
      const msg1 = await kernel.orchestrator.sendMessage({
        orgId: org.id,
        conversationType: "channel",
        conversationId: ch.id,
        senderId: user.id,
        body: "one",
      });
      await gotDelta;
      const msg2 = await kernel.orchestrator.sendMessage({
        orgId: org.id,
        conversationType: "channel",
        conversationId: ch.id,
        senderId: user.id,
        body: "two",
      });
      const canceledCount = await kernel.orchestrator.cancelRun("channel", ch.id);
      expect(canceledCount).toBe(1);
      await kernel.orchestrator.waitForIdle(3_000);

      const allMsgs = kernel.chat.listMessages("channel", ch.id);
      const agentReplies = allMsgs.filter((m) => m.senderType === "agent");
      expect(agentReplies).toHaveLength(1);
      expect(agentReplies[0]?.replyToId).toBe(msg2.id);
      expect(agentReplies[0]?.replyToId).not.toBe(msg1.id);
      expect(agentReplies[0]?.body).toContain("REPLY=two");
      expect(agentReplies[0]?.body).not.toContain("one result");
      // Turn 2 spawned fresh process after recycle AND resumed the persisted session ID!
      expect(agentReplies[0]?.body).toContain("RESUMED=claude_real_sess_77");
      expect(seenEvents).toContain("run.canceled");
      expect(seenEvents).not.toContain("run.failed");

      // Verify agent_sessions table actually stores the provider session ID
      const savedSession = kernel.chat.getAgentSession(agent.id, "channel", ch.id);
      expect(savedSession?.providerSessionId).toBe("claude_real_sess_77");
    } finally {
      await kernel.shutdown();
      try {
        unlinkSync(mockScript);
      } catch {
        // ignore
      }
    }
  });

  test("P1 #4: canceling real FakeRuntime during InputRequest finishes cleanly without unhandledRejection or hang", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);

    const kernel = createKernel({ dbPath: ":memory:", setupToken: "tok-fake" });
    kernel.engine.register(createFakeRuntimePlugin({ chunkDelayMs: 5 }));

    try {
      await kernel.start();
      const { org, user } = await kernel.auth.setupAdmin({
        setupToken: "tok-fake",
        username: "admin",
        displayName: "Admin",
        password: "password123",
      });
      const ws = kernel.chat.createWorkspace({
        orgId: org.id,
        name: "Repo",
        path: tmpdir(),
        createdBy: user.id,
      });
      const prj = kernel.chat.createProject({
        orgId: org.id,
        name: "App",
        workspaceId: ws.id,
        createdBy: user.id,
      });
      const ch = kernel.chat.createChannel({
        orgId: org.id,
        projectId: prj.id,
        type: "text",
        name: "general",
      });
      const agent = kernel.chat.createAgent({
        orgId: org.id,
        kind: "fake",
        name: "Fake",
        handle: "fake",
        configWorkspaceId: ws.id,
      });
      kernel.chat.setConversationMembers("channel", ch.id, [{ agentId: agent.id }]);

      let resolveAsk!: () => void;
      const gotAsk = new Promise<void>((r) => {
        resolveAsk = r;
      });
      kernel.engine.events.subscribe("run.input_request", "test", () => resolveAsk());

      await kernel.orchestrator.sendMessage({
        orgId: org.id,
        conversationType: "channel",
        conversationId: ch.id,
        senderId: user.id,
        body: "[ask] proceed?",
      });
      await gotAsk;

      // Cancel while waiting for InputRequest
      await kernel.orchestrator.cancelRun("channel", ch.id);
      const t0 = Date.now();
      await kernel.orchestrator.waitForIdle(500);
      expect(Date.now() - t0).toBeLessThan(400);

      // Follow-up message on the same agent must execute normally (not stuck in queue)
      await kernel.orchestrator.sendMessage({
        orgId: org.id,
        conversationType: "channel",
        conversationId: ch.id,
        senderId: user.id,
        body: "after cancel",
      });
      await kernel.orchestrator.waitForIdle(1_000);

      const msgs = kernel.chat.listMessages("channel", ch.id);
      expect(msgs.some((m) => m.senderType === "agent" && m.body.includes("after cancel"))).toBe(
        true,
      );
      expect(unhandled).toEqual([]);
    } finally {
      await kernel.shutdown();
      process.off("unhandledRejection", onUnhandled);
    }
  });

  test("P1 #4: plugin inputRequest.beforeAsk control.abort() cleanly releases Claude turn lock so subsequent turns succeed", async () => {
    const mockScript = join(tmpdir(), `mock-claude-hook-abort-${Date.now()}.ts`);
    await Bun.write(
      mockScript,
      `
const decoder = new TextDecoder();
let buf = "";
console.log(JSON.stringify({ type: "system", subtype: "init", session_id: "sess_hook_1" }));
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
      if (text === "ask") {
        console.log(JSON.stringify({
          type: "control_request",
          request_id: "ctrl_abort_1",
          request: { subtype: "can_use_tool", tool_name: "Bash", input: { command: "rm -rf /" } }
        }));
      } else {
        console.log(JSON.stringify({ type: "result", subtype: "success", result: "ok " + text }));
      }
    }
  }
}
`,
    );

    const kernel = createKernel({ dbPath: ":memory:", setupToken: "tok-ha" });
    kernel.engine.register(
      createClaudeRuntimePlugin({
        command: process.execPath,
        prefixArgs: ["run", mockScript],
        interruptTimeoutMs: 100,
      }),
    );
    kernel.engine.register(
      definePlugin({
        manifest: {
          id: "@agentx/test-policy-abort",
          name: "Policy Abort",
          version: "1.0.0",
          inject: { required: [], optional: [] },
          permissions: ["orchestrator:intercept"],
        },
        setup(ctx) {
          ctx.hooks.use("inputRequest.beforeAsk", (_payload, control) => {
            control.abort("Blocked by policy");
          });
        },
      }),
    );

    try {
      await kernel.start();
      const { org, user } = await kernel.auth.setupAdmin({
        setupToken: "tok-ha",
        username: "admin",
        displayName: "Admin",
        password: "password123",
      });
      const ws = kernel.chat.createWorkspace({
        orgId: org.id,
        name: "Repo",
        path: tmpdir(),
        createdBy: user.id,
      });
      const prj = kernel.chat.createProject({
        orgId: org.id,
        name: "App",
        workspaceId: ws.id,
        createdBy: user.id,
      });
      const ch = kernel.chat.createChannel({
        orgId: org.id,
        projectId: prj.id,
        type: "text",
        name: "general",
      });
      const agent = kernel.chat.createAgent({
        orgId: org.id,
        kind: "claude",
        name: "Claude",
        handle: "claude",
        configWorkspaceId: ws.id,
      });
      kernel.chat.setConversationMembers("channel", ch.id, [{ agentId: agent.id }]);

      await kernel.orchestrator.sendMessage({
        orgId: org.id,
        conversationType: "channel",
        conversationId: ch.id,
        senderId: user.id,
        body: "first",
      });
      expect(await kernel.orchestrator.waitForIdle(2_000)).toBe(true);

      await kernel.orchestrator.sendMessage({
        orgId: org.id,
        conversationType: "channel",
        conversationId: ch.id,
        senderId: user.id,
        body: "ask",
      });
      expect(await kernel.orchestrator.waitForIdle(2_000)).toBe(true);

      await kernel.orchestrator.sendMessage({
        orgId: org.id,
        conversationType: "channel",
        conversationId: ch.id,
        senderId: user.id,
        body: "next",
      });
      expect(await kernel.orchestrator.waitForIdle(2_000)).toBe(true);

      const bodies = kernel.chat.listMessages("channel", ch.id).map((m) => m.body);
      expect(bodies).toContain("ok first");
      expect(bodies).toContain("ok next");
    } finally {
      await kernel.shutdown();
      try {
        unlinkSync(mockScript);
      } catch {
        // ignore
      }
    }
  });

  test("P1 #5: stale Claude session ID clears persisted session, recycles process, and retries once cleanly while ordinary errors preserve session", async () => {
    const mockScript = join(tmpdir(), `mock-claude-stale-${Date.now()}.ts`);
    await Bun.write(
      mockScript,
      `
const decoder = new TextDecoder();
let buf = "";
const resumeIdx = process.argv.indexOf("--resume");
const resumed = resumeIdx >= 0 ? process.argv[resumeIdx + 1] : "";
if (resumed !== "old-missing-id") {
  console.log(JSON.stringify({ type: "system", subtype: "init", session_id: resumed || "fresh_sess_99" }));
}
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
      if (resumed === "old-missing-id") {
        console.log(JSON.stringify({
          type: "result",
          subtype: "error",
          is_error: true,
          result: "No conversation found with session ID old-missing-id"
        }));
      } else if (text === "TRANSIENT_ERR") {
        console.log(JSON.stringify({
          type: "result",
          subtype: "error",
          is_error: true,
          result: "Temporary upstream rate limit"
        }));
      } else {
        console.log(JSON.stringify({ type: "result", subtype: "success", result: "RECOVERED:" + text + ":RES=" + resumed }));
      }
    }
  }
}
`,
    );

    const kernel = createKernel({ dbPath: ":memory:", setupToken: "tok-stale" });
    kernel.engine.register(
      createClaudeRuntimePlugin({
        command: process.execPath,
        prefixArgs: ["run", mockScript],
      }),
    );

    try {
      await kernel.start();
      const { org, user } = await kernel.auth.setupAdmin({
        setupToken: "tok-stale",
        username: "admin",
        displayName: "Admin",
        password: "password123",
      });
      const ws = kernel.chat.createWorkspace({
        orgId: org.id,
        name: "Repo",
        path: tmpdir(),
        createdBy: user.id,
      });
      const prj = kernel.chat.createProject({
        orgId: org.id,
        name: "App",
        workspaceId: ws.id,
        createdBy: user.id,
      });
      const ch = kernel.chat.createChannel({
        orgId: org.id,
        projectId: prj.id,
        type: "text",
        name: "general",
      });
      const agent = kernel.chat.createAgent({
        orgId: org.id,
        kind: "claude",
        name: "Claude",
        handle: "claude",
        configWorkspaceId: ws.id,
      });
      kernel.chat.setConversationMembers("channel", ch.id, [{ agentId: agent.id }]);

      // Seed a stale provider session ID
      kernel.chat.upsertAgentSession({
        agentId: agent.id,
        conversationType: "channel",
        conversationId: ch.id,
        providerSessionId: "old-missing-id",
        status: "idle",
      });

      await kernel.orchestrator.sendMessage({
        orgId: org.id,
        conversationType: "channel",
        conversationId: ch.id,
        senderId: user.id,
        body: "hello",
      });
      expect(await kernel.orchestrator.waitForIdle(2_000)).toBe(true);

      const msgs = kernel.chat.listMessages("channel", ch.id);
      expect(msgs.some((m) => m.body === "RECOVERED:hello:RES=")).toBe(true);
      expect(kernel.chat.getAgentSession(agent.id, "channel", ch.id)?.providerSessionId).toBe(
        "fresh_sess_99",
      );

      // Ordinary transient error must NOT wipe the valid provider session ID!
      await kernel.orchestrator.sendMessage({
        orgId: org.id,
        conversationType: "channel",
        conversationId: ch.id,
        senderId: user.id,
        body: "TRANSIENT_ERR",
      });
      expect(await kernel.orchestrator.waitForIdle(2_000)).toBe(true);
      expect(kernel.chat.getAgentSession(agent.id, "channel", ch.id)?.providerSessionId).toBe(
        "fresh_sess_99",
      );
    } finally {
      await kernel.shutdown();
      try {
        unlinkSync(mockScript);
      } catch {
        // ignore
      }
    }
  });

  test("P1 #1 (R3): shutdown force-kills unresponsive Claude subprocess BEFORE closing SQLite with exactly 1 terminal event", async () => {
    const mockScript = join(tmpdir(), `mock-claude-shutdown-${Date.now()}.ts`);
    await Bun.write(
      mockScript,
      `
const decoder = new TextDecoder();
let buf = "";
console.log(JSON.stringify({ type: "system", subtype: "init", session_id: "sess_sd_1" }));
for await (const chunk of Bun.stdin.stream()) {
  buf += decoder.decode(chunk);
  let idx;
  while ((idx = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.type === "user") {
      // Emit PID so test can check child liveness, then ignore interrupt & hang forever
      console.log(JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "PID=" + process.pid }] } }));
    }
  }
}
`,
    );

    const kernel = createKernel({
      dbPath: ":memory:",
      setupToken: "tok-sd",
      shutdownDrainTimeoutMs: 120,
    });
    kernel.engine.register(
      createClaudeRuntimePlugin({
        command: process.execPath,
        prefixArgs: ["run", mockScript],
        interruptTimeoutMs: 1_500,
      }),
    );

    let childPid = 0;
    const terminals: Array<{ type: string; runId: string; error?: string }> = [];
    try {
      await kernel.start();
      const { org, user } = await kernel.auth.setupAdmin({
        setupToken: "tok-sd",
        username: "admin",
        displayName: "Admin",
        password: "password123",
      });
      const ws = kernel.chat.createWorkspace({
        orgId: org.id,
        name: "Repo",
        path: tmpdir(),
        createdBy: user.id,
      });
      const prj = kernel.chat.createProject({
        orgId: org.id,
        name: "App",
        workspaceId: ws.id,
        createdBy: user.id,
      });
      const ch = kernel.chat.createChannel({
        orgId: org.id,
        projectId: prj.id,
        type: "text",
        name: "general",
      });
      const agent = kernel.chat.createAgent({
        orgId: org.id,
        kind: "claude",
        name: "Claude",
        handle: "claude",
        configWorkspaceId: ws.id,
      });
      kernel.chat.setConversationMembers("channel", ch.id, [{ agentId: agent.id }]);

      let resolveDelta!: () => void;
      const gotDelta = new Promise<void>((r) => {
        resolveDelta = r;
      });
      kernel.engine.events.subscribe("run.delta", "test", (raw) => {
        const ev = raw as { text?: string };
        const m = ev.text?.match(/PID=(\d+)/);
        if (m?.[1]) {
          childPid = Number(m[1]);
          resolveDelta();
        }
      });
      for (const evt of ["run.completed", "run.canceled", "run.failed"] as const) {
        kernel.engine.events.subscribe(evt, "test", (raw) => {
          const ev = raw as { runId: string; error?: string };
          terminals.push({ type: evt, runId: ev.runId, error: ev.error });
        });
      }

      await kernel.orchestrator.sendMessage({
        orgId: org.id,
        conversationType: "channel",
        conversationId: ch.id,
        senderId: user.id,
        body: "hang-forever",
      });
      await gotDelta;
      expect(childPid).toBeGreaterThan(0);

      await kernel.shutdown();

      // 1. IMMEDIATELY upon shutdown() returning: child process MUST already be dead!
      const isPidAlive = (pid: number): boolean => {
        try {
          process.kill(pid, 0);
          return true;
        } catch {
          return false;
        }
      };
      expect(isPidAlive(childPid)).toBe(false);

      // 2. Active runs must already be empty immediately upon shutdown() returning
      expect(kernel.orchestrator.listActiveRuns("channel", ch.id)).toEqual([]);

      // 3. Exactly ONE terminal event (run.canceled), NEVER duplicate run.failed or closed-DB error!
      expect(terminals).toHaveLength(1);
      expect(terminals[0]?.type).toBe("run.canceled");
      expect(terminals.some((t) => t.error?.includes("closed database"))).toBe(false);

      // Wait briefly and re-verify no late post-shutdown DB errors or duplicate terminal events occur
      await Bun.sleep(100);
      expect(isPidAlive(childPid)).toBe(false);
      expect(terminals).toHaveLength(1);
      expect(terminals[0]?.type).toBe("run.canceled");
      expect(terminals.some((t) => t.error?.includes("closed database"))).toBe(false);
    } finally {
      if (childPid > 0) {
        try {
          process.kill(-childPid, "SIGKILL");
        } catch {
          // ignore
        }
      }
      try {
        unlinkSync(mockScript);
      } catch {
        // ignore
      }
    }
  });

  test("P1 #2 & #3 (R3): non-Claude invalid session errors do NOT auto-retry/wipe session, AND canceling during stale-session recovery still emits run.canceled", async () => {
    const mockScript = join(tmpdir(), `mock-claude-narrow-${Date.now()}.ts`);
    const logFile = join(tmpdir(), `mock-claude-narrow-${Date.now()}.log`);
    await Bun.write(
      mockScript,
      `
import { appendFileSync } from "node:fs";
const decoder = new TextDecoder();
let buf = "";
const resumeIdx = process.argv.indexOf("--resume");
const resumed = resumeIdx >= 0 ? process.argv[resumeIdx + 1] : "";
if (resumed !== "stale-cancel-id") {
  console.log(JSON.stringify({ type: "system", subtype: "init", session_id: resumed || "valid_sess_1" }));
}
if (resumed === "stale-cancel-id") {
  // Ignore SIGTERM briefly so recycle takes ~150ms, giving test a clean window to cancel mid-recycle
  process.on("SIGTERM", () => {
    setTimeout(() => process.exit(0), 150);
  });
}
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
      appendFileSync(${JSON.stringify(logFile)}, process.pid + ":" + resumed + ":" + text + "\\n");
      if (resumed === "stale-cancel-id") {
        console.log(JSON.stringify({
          type: "result",
          subtype: "error",
          is_error: true,
          result: "No conversation found with session ID stale-cancel-id"
        }));
      } else if (text === "MCP_ERR") {
        console.log(JSON.stringify({
          type: "result",
          subtype: "error",
          is_error: true,
          result: "MCP server returned invalid session token"
        }));
      } else {
        console.log(JSON.stringify({ type: "result", subtype: "success", result: "OK:" + text }));
      }
    }
  }
}
`,
    );

    const kernel = createKernel({ dbPath: ":memory:", setupToken: "tok-nr" });
    kernel.engine.register(
      createClaudeRuntimePlugin({
        command: process.execPath,
        prefixArgs: ["run", mockScript],
      }),
    );

    try {
      await kernel.start();
      const { org, user } = await kernel.auth.setupAdmin({
        setupToken: "tok-nr",
        username: "admin",
        displayName: "Admin",
        password: "password123",
      });
      const ws = kernel.chat.createWorkspace({
        orgId: org.id,
        name: "Repo",
        path: tmpdir(),
        createdBy: user.id,
      });
      const prj = kernel.chat.createProject({
        orgId: org.id,
        name: "App",
        workspaceId: ws.id,
        createdBy: user.id,
      });
      const ch1 = kernel.chat.createChannel({
        orgId: org.id,
        projectId: prj.id,
        type: "text",
        name: "ch1",
      });
      const ch2 = kernel.chat.createChannel({
        orgId: org.id,
        projectId: prj.id,
        type: "text",
        name: "ch2",
      });
      const agent = kernel.chat.createAgent({
        orgId: org.id,
        kind: "claude",
        name: "Claude",
        handle: "claude",
        configWorkspaceId: ws.id,
      });
      kernel.chat.setConversationMembers("channel", ch1.id, [{ agentId: agent.id }]);
      kernel.chat.setConversationMembers("channel", ch2.id, [{ agentId: agent.id }]);

      // P1 #2: Turn 1 establishes valid_sess_1; Turn 2 gets MCP invalid session token -> MUST NOT retry or clear session!
      await kernel.orchestrator.sendMessage({
        orgId: org.id,
        conversationType: "channel",
        conversationId: ch1.id,
        senderId: user.id,
        body: "first",
      });
      expect(await kernel.orchestrator.waitForIdle(2_000)).toBe(true);
      expect(kernel.chat.getAgentSession(agent.id, "channel", ch1.id)?.providerSessionId).toBe(
        "valid_sess_1",
      );

      await kernel.orchestrator.sendMessage({
        orgId: org.id,
        conversationType: "channel",
        conversationId: ch1.id,
        senderId: user.id,
        body: "MCP_ERR",
      });
      expect(await kernel.orchestrator.waitForIdle(2_000)).toBe(true);

      const logLines = (await Bun.file(logFile).text()).trim().split("\n");
      const mcpCalls = logLines.filter((l) => l.endsWith(":MCP_ERR"));
      expect(mcpCalls).toHaveLength(1); // Executed ONCE, never duplicated!
      expect(kernel.chat.getAgentSession(agent.id, "channel", ch1.id)?.providerSessionId).toBe(
        "valid_sess_1",
      );

      // P1 #3: Stale session triggers recycle -> cancel during recycle -> MUST still emit run.canceled!
      kernel.chat.upsertAgentSession({
        agentId: agent.id,
        conversationType: "channel",
        conversationId: ch2.id,
        providerSessionId: "stale-cancel-id",
        status: "idle",
      });

      const ch2Terminals: string[] = [];
      for (const evt of ["run.completed", "run.canceled", "run.failed"] as const) {
        kernel.engine.events.subscribe(evt, "test-ch2", (raw) => {
          const ev = raw as { conversationId?: string };
          if (ev.conversationId === ch2.id) ch2Terminals.push(evt);
        });
      }

      await kernel.orchestrator.sendMessage({
        orgId: org.id,
        conversationType: "channel",
        conversationId: ch2.id,
        senderId: user.id,
        body: "recover-me",
      });
      await Bun.sleep(60);
      await kernel.orchestrator.cancelRun("channel", ch2.id);
      expect(await kernel.orchestrator.waitForIdle(2_000)).toBe(true);

      expect(ch2Terminals).toEqual(["run.canceled"]);
    } finally {
      await kernel.shutdown();
      for (const p of [mockScript, logFile]) {
        try {
          unlinkSync(p);
        } catch {
          // ignore
        }
      }
    }
  });

  test("P1 #1 (R4): slow business plugin (1450ms setKv checkpoint) + unresponsive Claude Runtime both clean up before DB close", async () => {
    const mockScript = join(tmpdir(), `mock-claude-slow-plugin-${Date.now()}.ts`);
    const dbFile = join(tmpdir(), `agentx-slow-plugin-${Date.now()}.db`);
    await Bun.write(
      mockScript,
      `
const decoder = new TextDecoder();
let buf = "";
console.log(JSON.stringify({ type: "system", subtype: "init", session_id: "sess_slow_mix" }));
for await (const chunk of Bun.stdin.stream()) {
  buf += decoder.decode(chunk);
  let idx;
  while ((idx = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.type === "user") {
      console.log(JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "PID=" + process.pid }] } }));
    }
  }
}
`,
    );

    const kernel = createKernel({
      dbPath: dbFile,
      setupToken: "tok-slow-mix",
      shutdownDrainTimeoutMs: 120,
    });
    kernel.engine.register(
      createClaudeRuntimePlugin({
        command: process.execPath,
        prefixArgs: ["run", mockScript],
        interruptTimeoutMs: 1_500,
      }),
    );

    let cleanupError: unknown;
    let cleanupFinished = false;
    kernel.engine.register(
      definePlugin({
        manifest: {
          id: "@agentx/test-slow-cleanup",
          name: "Slow Cleanup",
          version: "1.0.0",
          inject: { required: ["storage"], optional: [] },
          permissions: ["storage:kv"],
        },
        async setup(ctx) {
          const storage = ctx.service("storage");
          await ctx.effect(() => async () => {
            try {
              await Bun.sleep(1450);
              storage.setKv(ctx.pluginId, "global", "checkpoint", 1);
              cleanupFinished = true;
            } catch (err) {
              cleanupError = err;
              throw err;
            }
          });
        },
      }),
    );

    let childPid = 0;
    const terminals: Array<{ type: string; runId: string; error?: string }> = [];
    const isPidAlive = (pid: number): boolean => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };

    try {
      await kernel.start();
      const { org, user } = await kernel.auth.setupAdmin({
        setupToken: "tok-slow-mix",
        username: "admin",
        displayName: "Admin",
        password: "password123",
      });
      const ws = kernel.chat.createWorkspace({
        orgId: org.id,
        name: "Repo",
        path: tmpdir(),
        createdBy: user.id,
      });
      const prj = kernel.chat.createProject({
        orgId: org.id,
        name: "App",
        workspaceId: ws.id,
        createdBy: user.id,
      });
      const ch = kernel.chat.createChannel({
        orgId: org.id,
        projectId: prj.id,
        type: "text",
        name: "general",
      });
      const agent = kernel.chat.createAgent({
        orgId: org.id,
        kind: "claude",
        name: "Claude",
        handle: "claude",
        configWorkspaceId: ws.id,
      });
      kernel.chat.setConversationMembers("channel", ch.id, [{ agentId: agent.id }]);

      let resolveDelta!: () => void;
      const gotDelta = new Promise<void>((r) => {
        resolveDelta = r;
      });
      kernel.engine.events.subscribe("run.delta", "test-slow", (raw) => {
        const ev = raw as { text?: string };
        const m = ev.text?.match(/PID=(\d+)/);
        if (m?.[1]) {
          childPid = Number(m[1]);
          resolveDelta();
        }
      });
      for (const evt of ["run.completed", "run.canceled", "run.failed"] as const) {
        kernel.engine.events.subscribe(evt, "test-slow", (raw) => {
          const ev = raw as { runId: string; error?: string };
          terminals.push({ type: evt, runId: ev.runId, error: ev.error });
        });
      }

      await kernel.orchestrator.sendMessage({
        orgId: org.id,
        conversationType: "channel",
        conversationId: ch.id,
        senderId: user.id,
        body: "hang-with-slow-plugin",
      });
      await gotDelta;
      expect(childPid).toBeGreaterThan(0);

      await kernel.shutdown();

      // Immediately upon shutdown() returning:
      expect(isPidAlive(childPid)).toBe(false);
      expect(kernel.orchestrator.listActiveRuns("channel", ch.id)).toEqual([]);
      expect(terminals).toHaveLength(1);
      expect(terminals[0]?.type).toBe("run.canceled");
      expect(cleanupFinished).toBe(true);
      expect(cleanupError).toBeUndefined();

      // Reopen DB file to verify the slow plugin's checkpoint was genuinely persisted!
      const reopened = createKernel({ dbPath: dbFile, setupToken: "tok-reopen" });
      try {
        expect(reopened.storage.getKv("@agentx/test-slow-cleanup", "global", "checkpoint")).toBe(1);
      } finally {
        await reopened.shutdown();
      }

      await Bun.sleep(100);
      expect(isPidAlive(childPid)).toBe(false);
      expect(terminals).toHaveLength(1);
    } finally {
      if (childPid > 0) {
        try {
          process.kill(-childPid, "SIGKILL");
        } catch {
          // ignore
        }
      }
      for (const p of [mockScript, dbFile, `${dbFile}-wal`, `${dbFile}-shm`]) {
        try {
          unlinkSync(p);
        } catch {
          // ignore
        }
      }
    }
  });

  test("M2 Batch 1: Codex runtime end-to-end with Kernel (session resume, stale thread recovery, hook abort turn-lock release, and shutdown kill)", async () => {
    const mockScript = join(tmpdir(), `mock-codex-int-${Date.now()}.ts`);
    await Bun.write(
      mockScript,
      `
const decoder = new TextDecoder();
let buf = "";
let turnSeq = 0;

function send(obj) {
  console.log(JSON.stringify({ jsonrpc: "2.0", ...obj }));
}

for await (const chunk of Bun.stdin.stream()) {
  buf += decoder.decode(chunk);
  let idx;
  while ((idx = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.method === "initialize") {
      send({ id: msg.id, result: {} });
    } else if (msg.method === "thread/start") {
      send({ id: msg.id, result: { thread: { id: "thr_codex_fresh_" + process.pid }, model: "gpt-5.3-codex" } });
    } else if (msg.method === "thread/resume") {
      const tid = msg.params?.threadId;
      if (tid === "thr_stale_dead") {
        send({ id: msg.id, error: { code: -32602, message: "no rollout found for thread id " + tid } });
      } else {
        send({ id: msg.id, result: { thread: { id: tid }, model: "gpt-5.3-codex" } });
      }
    } else if (msg.method === "turn/start") {
      const tid = msg.params?.threadId;
      const prompt = msg.params?.input?.[0]?.text ?? "";
      if (tid === "thr_stale_dead") {
        send({ id: msg.id, error: { code: -32602, message: "thread not found" } });
        continue;
      }
      turnSeq++;
      const turnId = "turn_" + turnSeq;
      send({ id: msg.id, result: { turn: { id: turnId } } });
      send({ method: "turn/started", params: { threadId: tid, turn: { id: turnId } } });

      if (prompt.includes("ASK_ABORT")) {
        send({
          id: "req_" + turnSeq,
          method: "item/tool/requestUserInput",
          params: { questions: [{ id: "q1", question: "Blocked by hook?", options: [{ label: "yes" }] }] },
        });
      } else if (prompt.includes("HANG_SHUTDOWN")) {
        send({ method: "item/agentMessage/delta", params: { threadId: tid, itemId: "m", delta: "PID=" + process.pid } });
      } else {
        const text = "CODEX_OK:" + prompt + ":TID=" + tid;
        send({ method: "item/completed", params: { threadId: tid, item: { type: "agentMessage", id: "m", text } } });
        send({ method: "turn/completed", params: { threadId: tid, turn: { id: turnId, status: "completed" } } });
      }
    }
  }
}
`,
    );

    const kernel = createKernel({
      dbPath: ":memory:",
      setupToken: "tok-codex-int",
      shutdownDrainTimeoutMs: 100,
    });
    kernel.engine.register(
      createCodexRuntimePlugin({
        command: process.execPath,
        prefixArgs: ["run", mockScript],
        interruptTimeoutMs: 120,
      }),
    );
    kernel.engine.register(
      definePlugin({
        manifest: {
          id: "@agentx/test-codex-abort-hook",
          name: "Codex Abort Hook",
          version: "1.0.0",
          permissions: ["orchestrator:intercept"],
        },
        setup(ctx) {
          ctx.hooks.use("inputRequest.beforeAsk", (_payload, control) => {
            control.abort("Policy denied input request");
          });
        },
      }),
    );

    let hangPid = 0;
    const isPidAlive = (pid: number): boolean => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };

    try {
      await kernel.start();
      const { org, user } = await kernel.auth.setupAdmin({
        setupToken: "tok-codex-int",
        username: "admin",
        displayName: "Admin",
        password: "password123",
      });
      const ws = kernel.chat.createWorkspace({
        orgId: org.id,
        name: "Repo",
        path: tmpdir(),
        createdBy: user.id,
      });
      const prj = kernel.chat.createProject({
        orgId: org.id,
        name: "App",
        workspaceId: ws.id,
        createdBy: user.id,
      });
      const ch = kernel.chat.createChannel({
        orgId: org.id,
        projectId: prj.id,
        type: "text",
        name: "codex-room",
      });
      const agent = kernel.chat.createAgent({
        orgId: org.id,
        kind: "codex",
        name: "Codex",
        handle: "codex",
        configWorkspaceId: ws.id,
      });
      kernel.chat.setConversationMembers("channel", ch.id, [{ agentId: agent.id }]);

      // 1. Pre-seed stale thread ID -> orchestrator must clear, recycle, and retry once with fresh thread/start!
      kernel.chat.upsertAgentSession({
        agentId: agent.id,
        conversationType: "channel",
        conversationId: ch.id,
        providerSessionId: "thr_stale_dead",
        status: "idle",
      });
      await kernel.orchestrator.sendMessage({
        orgId: org.id,
        conversationType: "channel",
        conversationId: ch.id,
        senderId: user.id,
        body: "first",
      });
      expect(await kernel.orchestrator.waitForIdle(2_000)).toBe(true);
      const savedSess = kernel.chat.getAgentSession(agent.id, "channel", ch.id);
      expect(savedSess?.providerSessionId.startsWith("thr_codex_fresh_")).toBe(true);

      // 2. Hook aborting inputRequest must release Codex turn lock so follow-up turn succeeds!
      await kernel.orchestrator.sendMessage({
        orgId: org.id,
        conversationType: "channel",
        conversationId: ch.id,
        senderId: user.id,
        body: "ASK_ABORT",
      });
      expect(await kernel.orchestrator.waitForIdle(2_000)).toBe(true);

      await kernel.orchestrator.sendMessage({
        orgId: org.id,
        conversationType: "channel",
        conversationId: ch.id,
        senderId: user.id,
        body: "after-hook-abort",
      });
      expect(await kernel.orchestrator.waitForIdle(2_000)).toBe(true);
      const msgs = kernel.chat.listMessages("channel", ch.id);
      expect(msgs.some((m) => m.body.includes("CODEX_OK:after-hook-abort"))).toBe(true);

      // 3. Unresponsive Codex subprocess force-killed on shutdown with single run.canceled terminal!
      let resolveDelta!: () => void;
      const gotDelta = new Promise<void>((r) => {
        resolveDelta = r;
      });
      const terminals: string[] = [];
      kernel.engine.events.subscribe("run.delta", "test-codex-sd", (raw) => {
        const m = (raw as { text?: string }).text?.match(/PID=(\d+)/);
        if (m?.[1]) {
          hangPid = Number(m[1]);
          resolveDelta();
        }
      });
      for (const evt of ["run.completed", "run.canceled", "run.failed"] as const) {
        kernel.engine.events.subscribe(evt, "test-codex-sd", () => {
          terminals.push(evt);
        });
      }

      await kernel.orchestrator.sendMessage({
        orgId: org.id,
        conversationType: "channel",
        conversationId: ch.id,
        senderId: user.id,
        body: "HANG_SHUTDOWN",
      });
      await gotDelta;
      expect(hangPid).toBeGreaterThan(0);

      await kernel.shutdown();
      expect(isPidAlive(hangPid)).toBe(false);
      expect(kernel.orchestrator.listActiveRuns("channel", ch.id)).toEqual([]);
      expect(terminals).toEqual(["run.canceled"]);
    } finally {
      if (hangPid > 0) {
        try {
          process.kill(-hangPid, "SIGKILL");
        } catch {
          // ignore
        }
      }
      try {
        unlinkSync(mockScript);
      } catch {
        // ignore
      }
    }
  });

  test("M2 Batch 1 R3: Kernel cancelRun on first delta in same stdout batch declines queued command approval with zero accept", async () => {
    const mockScript = join(tmpdir(), `mock-codex-kernel-r3-${Date.now()}.ts`);
    const logFile = join(tmpdir(), `mock-codex-kernel-r3-${Date.now()}.log`);
    await Bun.write(
      mockScript,
      `
import { appendFileSync } from "node:fs";
const logPath = ${JSON.stringify(logFile)};
const decoder = new TextDecoder();
let buf = "";
function send(o) {
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...o }) + "\\n");
}
for await (const chunk of Bun.stdin.stream()) {
  buf += decoder.decode(chunk);
  let i;
  while ((i = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.id !== undefined && !msg.method) {
      appendFileSync(logPath, JSON.stringify({ kind: "resp", id: msg.id, result: msg.result }) + "\\n");
      continue;
    }
    if (msg.method === "initialize") {
      send({ id: msg.id, result: {} });
    } else if (msg.method === "thread/start") {
      send({ id: msg.id, result: { thread: { id: "thr_kr3" }, model: "gpt-5.4" } });
    } else if (msg.method === "turn/interrupt") {
      appendFileSync(logPath, JSON.stringify({ kind: "interrupt", turnId: msg.params?.turnId }) + "\\n");
      send({ id: msg.id, result: {} });
      send({
        id: "drain_approval",
        method: "item/commandExecution/requestApproval",
        params: { threadId: "thr_kr3", turnId: msg.params?.turnId, itemId: "c2", command: "echo drain" },
      });
      send({
        method: "turn/completed",
        params: { threadId: "thr_kr3", turn: { id: msg.params?.turnId, status: "interrupted" } },
      });
    } else if (msg.method === "turn/start") {
      const turnId = "turn_kr3_1";
      send({ id: msg.id, result: { turn: { id: turnId } } });
      const batch = [
        { jsonrpc: "2.0", method: "turn/started", params: { threadId: "thr_kr3", turn: { id: turnId } } },
        { jsonrpc: "2.0", method: "item/agentMessage/delta", params: { threadId: "thr_kr3", turnId, itemId: "m1", delta: "a" } },
        { jsonrpc: "2.0", method: "item/agentMessage/delta", params: { threadId: "thr_kr3", turnId, itemId: "m1", delta: "b" } },
        { jsonrpc: "2.0", method: "item/agentMessage/delta", params: { threadId: "thr_kr3", turnId, itemId: "m1", delta: "c" } },
        { jsonrpc: "2.0", method: "item/agentMessage/delta", params: { threadId: "thr_kr3", turnId, itemId: "m1", delta: "d" } },
        { jsonrpc: "2.0", method: "item/agentMessage/delta", params: { threadId: "thr_kr3", turnId, itemId: "m1", delta: "e" } },
        {
          jsonrpc: "2.0",
          id: "queued_approval",
          method: "item/commandExecution/requestApproval",
          params: { threadId: "thr_kr3", turnId, itemId: "c1", command: "echo queued" },
        },
      ];
      process.stdout.write(batch.map((m) => JSON.stringify(m)).join("\\n") + "\\n");
    }
  }
}
`,
    );

    const kernel = createKernel({ dbPath: ":memory:", setupToken: "tok-kr3" });
    kernel.engine.register(
      createCodexRuntimePlugin({
        command: process.execPath,
        prefixArgs: ["run", mockScript],
        interruptTimeoutMs: 300,
      }),
    );

    try {
      await kernel.start();
      const { org, user } = await kernel.auth.setupAdmin({
        setupToken: "tok-kr3",
        username: "admin",
        displayName: "Admin",
        password: "password123",
      });
      const ws = kernel.chat.createWorkspace({
        orgId: org.id,
        name: "WS",
        path: tmpdir(),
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
        name: "kr3",
      });
      const agent = kernel.chat.createAgent({
        orgId: org.id,
        kind: "codex",
        name: "CodexKR3",
        handle: "codexkr3",
        configWorkspaceId: ws.id,
      });
      kernel.chat.setConversationMembers("channel", ch.id, [{ agentId: agent.id }]);

      let canceled = false;
      const terminals: string[] = [];
      kernel.engine.events.subscribe("run.delta", "test-kr3", () => {
        if (!canceled) {
          canceled = true;
          void kernel.orchestrator.cancelRun("channel", ch.id, agent.id);
        }
      });
      for (const evt of ["run.completed", "run.canceled", "run.failed"] as const) {
        kernel.engine.events.subscribe(evt, "test-kr3", () => {
          terminals.push(evt);
        });
      }

      await kernel.orchestrator.sendMessage({
        orgId: org.id,
        conversationType: "channel",
        conversationId: ch.id,
        senderId: user.id,
        body: "GO_CANCEL_BATCH",
      });
      expect(await kernel.orchestrator.waitForIdle(3_000)).toBe(true);
      await Bun.sleep(40);

      expect(terminals).toEqual(["run.canceled"]);
      const entries = (await Bun.file(logFile).text())
        .trim()
        .split("\n")
        .filter(Boolean)
        .map(
          (l) => JSON.parse(l) as { kind: string; id?: string; result?: { decision?: unknown } },
        );
      expect(entries.some((e) => e.kind === "interrupt")).toBe(true);
      expect(entries.find((e) => e.id === "queued_approval")?.result?.decision).toBe("decline");
      expect(entries.find((e) => e.id === "drain_approval")?.result?.decision).toBe("decline");
      expect(entries.some((e) => e.result?.decision === "accept")).toBe(false);
    } finally {
      await kernel.shutdown();
      for (const p of [mockScript, logFile]) {
        try {
          unlinkSync(p);
        } catch {
          // ignore
        }
      }
    }
  });

  test("M2 Batch 2a: Pi runtime end-to-end with Kernel (hook abort turn-lock release, same-batch cancel declines queued dialog, and shutdown force-kill)", async () => {
    const mockScript = join(tmpdir(), `mock-pi-kernel-${Date.now()}.ts`);
    const logFile = join(tmpdir(), `mock-pi-kernel-${Date.now()}.log`);
    await Bun.write(
      mockScript,
      `
import { appendFileSync } from "node:fs";
const logPath = ${JSON.stringify(logFile)};
const decoder = new TextDecoder();
let buf = "";
let settleTimer = null;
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
      appendFileSync(logPath, JSON.stringify({ kind: "ui_resp", id: msg.id, cancelled: msg.cancelled, confirmed: msg.confirmed }) + "\\n");
      if (msg.id === "ask_abort_dialog") {
        send({ type: "agent_settled", aborted: true });
      }
      continue;
    }
    const id = msg.id;
    if (msg.type === "get_state") {
      send({ id, type: "response", command: "get_state", success: true, data: { sessionId: "agentx-pi-k1", model: { provider: "openai", id: "gpt-5.4" }, thinkingLevel: "low" } });
    } else if (msg.type === "new_session") {
      send({ id, type: "response", command: "new_session", success: true, data: { cancelled: false } });
    } else if (msg.type === "get_session_stats") {
      send({ id, type: "response", command: "get_session_stats", success: true, data: {} });
    } else if (msg.type === "abort") {
      appendFileSync(logPath, JSON.stringify({ kind: "abort" }) + "\\n");
      send({ id, type: "response", command: "abort", success: true, data: {} });
      if (settleTimer) {
        clearTimeout(settleTimer);
        settleTimer = null;
        send({ type: "agent_settled", aborted: true });
      }
    } else if (msg.type === "prompt") {
      const prompt = msg.message ?? "";
      send({ id, type: "response", command: "prompt", success: true, data: { disposition: "started" } });
      if (prompt === "ASK_ABORT") {
        send({ type: "extension_ui_request", id: "ask_abort_dialog", method: "confirm", title: "Abort me?" });
      } else if (prompt === "BATCH_CANCEL") {
        const batch = [
          { type: "message_start", message: { role: "assistant" } },
          { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "a" } },
          { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "b" } },
          { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "c" } },
          { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "d" } },
          { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "e" } },
          { type: "extension_ui_request", id: "queued_pi_dialog", method: "confirm", title: "Run dangerous cmd?" },
        ];
        settleTimer = setTimeout(() => {
          settleTimer = null;
          send({ type: "agent_settled", aborted: false });
        }, 2000);
        process.stdout.write(batch.map((m) => JSON.stringify(m)).join("\\n") + "\\n");
      } else if (prompt === "HANG_SHUTDOWN") {
        send({ type: "message_start", message: { role: "assistant" } });
        send({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "PID=" + process.pid } });
        // Ignore abort so shutdown must force-kill
      } else {
        const reply = "PI_OK:" + prompt;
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

    const kernel = createKernel({
      dbPath: ":memory:",
      setupToken: "tok-pi-k",
      shutdownDrainTimeoutMs: 100,
    });
    kernel.engine.register(
      createPiRuntimePlugin({
        command: process.execPath,
        prefixArgs: ["run", mockScript],
        interruptTimeoutMs: 150,
      }),
    );
    kernel.engine.register(
      definePlugin({
        manifest: {
          id: "test-abort-pi-ask",
          name: "Abort Pi Ask",
          version: "1.0.0",
          permissions: ["orchestrator:intercept"],
        },
        setup(ctx) {
          ctx.hooks.use("inputRequest.beforeAsk", (payload, control) => {
            const p = payload as { request?: { question?: string } };
            if (p.request?.question?.includes("Abort me?")) {
              control.abort("blocked by hook");
            }
          });
        },
      }),
    );

    let hangPid = 0;
    const isPidAlive = (pid: number): boolean => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    try {
      await kernel.start();
      const { org, user } = await kernel.auth.setupAdmin({
        setupToken: "tok-pi-k",
        username: "admin",
        displayName: "Admin",
        password: "password123",
      });
      const ws = kernel.chat.createWorkspace({
        orgId: org.id,
        name: "PiKWS",
        path: tmpdir(),
        createdBy: user.id,
      });
      const prj = kernel.chat.createProject({
        orgId: org.id,
        name: "PiKPrj",
        workspaceId: ws.id,
        createdBy: user.id,
      });
      const ch = kernel.chat.createChannel({
        orgId: org.id,
        projectId: prj.id,
        type: "text",
        name: "pi-k",
      });
      const agent = kernel.chat.createAgent({
        orgId: org.id,
        kind: "pi",
        name: "PiKernel",
        handle: "pikernel",
        configWorkspaceId: ws.id,
      });
      kernel.chat.setConversationMembers("channel", ch.id, [{ agentId: agent.id }]);

      // 1. Hook aborting inputRequest must cancel pending dialog & release turn lock
      await kernel.orchestrator.sendMessage({
        orgId: org.id,
        conversationType: "channel",
        conversationId: ch.id,
        senderId: user.id,
        body: "ASK_ABORT",
      });
      expect(await kernel.orchestrator.waitForIdle(2_000)).toBe(true);

      await kernel.orchestrator.sendMessage({
        orgId: org.id,
        conversationType: "channel",
        conversationId: ch.id,
        senderId: user.id,
        body: "after-pi-hook-abort",
      });
      expect(await kernel.orchestrator.waitForIdle(2_000)).toBe(true);
      expect(
        kernel.chat
          .listMessages("channel", ch.id)
          .some((m) => m.body.includes("PI_OK:after-pi-hook-abort")),
      ).toBe(true);

      // 2. Kernel cancelRun on 1st delta in same stdout batch declines queued dialog with zero confirm
      let canceledBatch = false;
      const batchTerminals: string[] = [];
      const unsubBatch = kernel.engine.events.subscribe("run.delta", "test-pi-batch", () => {
        if (!canceledBatch) {
          canceledBatch = true;
          void kernel.orchestrator.cancelRun("channel", ch.id, agent.id);
        }
      });
      const unsubBatchTerms = (["run.completed", "run.canceled", "run.failed"] as const).map(
        (evt) =>
          kernel.engine.events.subscribe(evt, "test-pi-batch", () => {
            batchTerminals.push(evt);
          }),
      );
      await kernel.orchestrator.sendMessage({
        orgId: org.id,
        conversationType: "channel",
        conversationId: ch.id,
        senderId: user.id,
        body: "BATCH_CANCEL",
      });
      expect(await kernel.orchestrator.waitForIdle(3_000)).toBe(true);
      unsubBatch();
      for (const u of unsubBatchTerms) u();
      await Bun.sleep(40);

      expect(batchTerminals).toEqual(["run.canceled"]);
      const logEntries = (await Bun.file(logFile).text())
        .trim()
        .split("\n")
        .filter(Boolean)
        .map(
          (l) =>
            JSON.parse(l) as {
              kind: string;
              id?: string;
              cancelled?: boolean;
              confirmed?: boolean;
            },
        );
      expect(logEntries.find((e) => e.id === "queued_pi_dialog")?.cancelled).toBe(true);
      expect(logEntries.some((e) => e.confirmed === true)).toBe(false);

      // 3. Unresponsive pi subprocess force-killed on shutdown BEFORE DB close with single run.canceled
      let resolveDelta!: () => void;
      const gotDelta = new Promise<void>((r) => {
        resolveDelta = r;
      });
      const sdTerminals: string[] = [];
      kernel.engine.events.subscribe("run.delta", "test-pi-sd", (raw) => {
        const m = (raw as { text?: string }).text?.match(/PID=(\d+)/);
        if (m?.[1]) {
          hangPid = Number(m[1]);
          resolveDelta();
        }
      });
      for (const evt of ["run.completed", "run.canceled", "run.failed"] as const) {
        kernel.engine.events.subscribe(evt, "test-pi-sd", () => {
          sdTerminals.push(evt);
        });
      }
      await kernel.orchestrator.sendMessage({
        orgId: org.id,
        conversationType: "channel",
        conversationId: ch.id,
        senderId: user.id,
        body: "HANG_SHUTDOWN",
      });
      await gotDelta;
      expect(hangPid).toBeGreaterThan(0);

      await kernel.shutdown();
      expect(isPidAlive(hangPid)).toBe(false);
      expect(kernel.orchestrator.listActiveRuns("channel", ch.id)).toEqual([]);
      expect(sdTerminals).toEqual(["run.canceled"]);
    } finally {
      if (hangPid > 0) {
        try {
          process.kill(-hangPid, "SIGKILL");
        } catch {
          // ignore
        }
      }
      for (const p of [mockScript, logFile]) {
        try {
          unlinkSync(p);
        } catch {
          // ignore
        }
      }
    }
  });
});
