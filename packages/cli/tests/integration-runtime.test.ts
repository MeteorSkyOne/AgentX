import { describe, expect, test } from "bun:test";
import { unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createKernel } from "@agentx/kernel";
import { createClaudeRuntimePlugin } from "@agentx/plugin-runtime-claude";
import { createFakeRuntimePlugin } from "@agentx/plugin-runtime-fake";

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
});
