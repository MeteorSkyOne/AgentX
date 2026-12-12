import { describe, expect, test } from "bun:test";
import { definePlugin } from "@agentx/plugin-sdk";
import type { AgentRuntimeProvider, RuntimeEvent, StartSessionRequest } from "@agentx/protocol";
import { createKernel } from "../src/kernel.ts";
import type { RuntimeRegistry } from "../src/services/registries.ts";

describe("Kernel Workspace Resolution, Graceful Shutdown, and InputRequest Isolation (TDD)", () => {
  test("P0 #2: resolves workspacePath in strict order runWorkspaceId -> project.workspaceId -> defaultWorkspaceId and never falls back to process.cwd()", async () => {
    const captured: StartSessionRequest[] = [];
    const kernel = createKernel({ dbPath: ":memory:", setupToken: "tok-ws" });

    kernel.engine.register(
      definePlugin({
        manifest: {
          id: "@agentx/test-ws-capture",
          name: "WS Capture",
          version: "1.0.0",
          inject: { required: ["runtimes"], optional: [] },
          permissions: ["runtime:register"],
        },
        async setup(ctx) {
          const runtimes = ctx.service("runtimes") as RuntimeRegistry;
          const provider: AgentRuntimeProvider = {
            kind: "cap",
            displayName: "Capture",
            async startSession(req) {
              captured.push(req);
              const queue: RuntimeEvent[] = [];
              let done = false;
              let waiter: (() => void) | null = null;
              return {
                async send(input) {
                  queue.push({ type: "completed", text: `ok:${input.prompt}` });
                  done = true;
                  waiter?.();
                },
                async *events() {
                  while (!done || queue.length > 0) {
                    if (queue.length === 0) {
                      await new Promise<void>((r) => {
                        waiter = r;
                      });
                    }
                    const ev = queue.shift();
                    if (ev) yield ev;
                  }
                },
                currentSessionId: () => "cap_1",
                isAlive: () => true,
                async close() {
                  done = true;
                  waiter?.();
                },
                async respondToInputRequest() {},
              };
            },
          };
          await ctx.effect(() => runtimes.register(provider));
        },
      }),
    );

    await kernel.start();
    try {
      const { org, user } = await kernel.auth.setupAdmin({
        setupToken: "tok-ws",
        username: "u1",
        displayName: "U1",
        password: "password123",
      });

      const wsConfig = kernel.chat.createWorkspace({
        orgId: org.id,
        name: "Cfg",
        path: "/tmp/ws-config",
        createdBy: user.id,
      });
      const wsDefault = kernel.chat.createWorkspace({
        orgId: org.id,
        name: "Default",
        path: "/tmp/ws-default",
        createdBy: user.id,
      });
      const wsProjA = kernel.chat.createWorkspace({
        orgId: org.id,
        name: "ProjA",
        path: "/tmp/ws-proj-a",
        createdBy: user.id,
      });
      const wsBound = kernel.chat.createWorkspace({
        orgId: org.id,
        name: "Bound",
        path: "/tmp/ws-bound",
        createdBy: user.id,
      });
      const wsProjB = kernel.chat.createWorkspace({
        orgId: org.id,
        name: "ProjB",
        path: "/tmp/ws-proj-b",
        createdBy: user.id,
      });

      const prjA = kernel.chat.createProject({
        orgId: org.id,
        name: "A",
        workspaceId: wsProjA.id,
        createdBy: user.id,
      });
      const prjB = kernel.chat.createProject({
        orgId: org.id,
        name: "B",
        workspaceId: wsProjB.id,
        createdBy: user.id,
      });
      const chA = kernel.chat.createChannel({
        orgId: org.id,
        projectId: prjA.id,
        type: "forum",
        name: "forum-a",
      });
      const thrA = kernel.chat.createThread({
        orgId: org.id,
        projectId: prjA.id,
        channelId: chA.id,
        title: "post-a",
        createdBy: user.id,
      });
      const chB = kernel.chat.createChannel({
        orgId: org.id,
        projectId: prjB.id,
        type: "text",
        name: "chat-b",
      });

      const agent = kernel.chat.createAgent({
        orgId: org.id,
        kind: "cap",
        name: "Coder",
        handle: "coder",
        configWorkspaceId: wsConfig.id,
        defaultWorkspaceId: wsDefault.id,
      });

      // Channel A binds explicit runWorkspaceId = wsBound
      kernel.chat.setConversationMembers("channel", chA.id, [
        { agentId: agent.id, runWorkspaceId: wsBound.id },
      ]);
      // Channel B leaves runWorkspaceId null -> must resolve to project B's workspace (wsProjB)
      kernel.chat.setConversationMembers("channel", chB.id, [{ agentId: agent.id }]);

      await kernel.orchestrator.sendMessage({
        orgId: org.id,
        conversationType: "channel",
        conversationId: chA.id,
        senderId: user.id,
        body: "in-chA",
      });
      await kernel.orchestrator.waitForIdle();
      expect(captured[0]?.workspacePath).toBe("/tmp/ws-bound");
      expect(captured[0]?.instructionWorkspacePath).toBe("/tmp/ws-config");

      // Thread inherits Channel A's bound runWorkspaceId
      await kernel.orchestrator.sendMessage({
        orgId: org.id,
        conversationType: "thread",
        conversationId: thrA.id,
        senderId: user.id,
        body: "in-thrA",
      });
      await kernel.orchestrator.waitForIdle();
      expect(captured[1]?.workspacePath).toBe("/tmp/ws-bound");

      // P0 #2: Thread with EXPLICIT member (runWorkspaceId: null) still inherits parent channel's bound workspace!
      kernel.chat.setConversationMembers("thread", thrA.id, [
        { agentId: agent.id, runWorkspaceId: null },
      ]);
      await kernel.orchestrator.sendMessage({
        orgId: org.id,
        conversationType: "thread",
        conversationId: thrA.id,
        senderId: user.id,
        body: "in-thrA-explicit-member",
      });
      await kernel.orchestrator.waitForIdle();
      expect(captured[2]?.workspacePath).toBe("/tmp/ws-bound");

      // Channel B uses Project B's workspace
      await kernel.orchestrator.sendMessage({
        orgId: org.id,
        conversationType: "channel",
        conversationId: chB.id,
        senderId: user.id,
        body: "in-chB",
      });
      await kernel.orchestrator.waitForIdle();
      expect(captured[3]?.workspacePath).toBe("/tmp/ws-proj-b");
      expect(captured[3]?.instructionWorkspacePath).toBe("/tmp/ws-config");

      // Missing/invalid workspace must fail explicitly and NEVER fall back to process.cwd()
      const failedErrors: string[] = [];
      kernel.engine.events.subscribe("run.failed", "test", (raw) => {
        const ev = raw as { error: string };
        failedErrors.push(ev.error);
      });
      // Create an orphan workspace with empty path to simulate unresolvable workspace path
      const emptyWs = kernel.chat.createWorkspace({
        orgId: org.id,
        name: "Empty",
        path: "   ",
        createdBy: user.id,
      });
      const prjEmpty = kernel.chat.createProject({
        orgId: org.id,
        name: "EmptyPrj",
        workspaceId: emptyWs.id,
        createdBy: user.id,
      });
      const chEmpty = kernel.chat.createChannel({
        orgId: org.id,
        projectId: prjEmpty.id,
        type: "text",
        name: "empty",
      });
      const agentNoDefault = kernel.chat.createAgent({
        orgId: org.id,
        kind: "cap",
        name: "NoDef",
        handle: "nodef",
        configWorkspaceId: wsConfig.id,
        defaultWorkspaceId: null,
      });
      kernel.chat.setConversationMembers("channel", chEmpty.id, [{ agentId: agentNoDefault.id }]);

      const beforeCount = captured.length;
      await kernel.orchestrator.sendMessage({
        orgId: org.id,
        conversationType: "channel",
        conversationId: chEmpty.id,
        senderId: user.id,
        body: "should-fail",
      });
      await kernel.orchestrator.waitForIdle();
      expect(captured.length).toBe(beforeCount);
      expect(failedErrors.length).toBe(1);
    } finally {
      await kernel.shutdown();
    }
  });

  test("P1 #5: waitForIdle strictly respects timeout AND shutdown allows answering in-flight InputRequest before closing HTTP", async () => {
    const kernel = createKernel({
      dbPath: ":memory:",
      setupToken: "tok-drain",
      shutdownDrainTimeoutMs: 250,
    });

    kernel.engine.register(
      definePlugin({
        manifest: {
          id: "@agentx/test-hang-rt",
          name: "Hang RT",
          version: "1.0.0",
          inject: { required: ["runtimes"], optional: [] },
          permissions: ["runtime:register"],
        },
        async setup(ctx) {
          const runtimes = ctx.service("runtimes") as RuntimeRegistry;
          await ctx.effect(() =>
            runtimes.register({
              kind: "interactive",
              displayName: "Interactive",
              async startSession() {
                const queue: RuntimeEvent[] = [];
                let waiter: (() => void) | null = null;
                let done = false;
                let resolveAns: ((ans: string | null) => void) | null = null;
                const push = (ev: RuntimeEvent) => {
                  if (done) return;
                  queue.push(ev);
                  if (ev.type === "completed" || ev.type === "failed" || ev.type === "canceled") {
                    done = true;
                  }
                  const w = waiter;
                  waiter = null;
                  w?.();
                };
                return {
                  async send(input, signal) {
                    if (input.prompt === "HANG_FOREVER") {
                      // Intentionally ignore abort to test waitForIdle timeout bound
                      await new Promise(() => {});
                      return;
                    }
                    push({
                      type: "input_request",
                      request: { questionId: "rt_q1", question: "Proceed?", options: [] },
                    });
                    const ans = await new Promise<string | null>((resolve) => {
                      const onAbort = () => resolve(null);
                      signal?.addEventListener("abort", onAbort, { once: true });
                      resolveAns = (v) => {
                        signal?.removeEventListener("abort", onAbort);
                        resolve(v);
                      };
                    });
                    if (ans === null) {
                      push({ type: "canceled" });
                    } else {
                      push({ type: "completed", text: `ANS:${ans}` });
                    }
                  },
                  async *events() {
                    while (!done || queue.length > 0) {
                      if (queue.length === 0) {
                        await new Promise<void>((r) => {
                          waiter = r;
                        });
                      }
                      const ev = queue.shift();
                      if (ev) yield ev;
                    }
                  },
                  currentSessionId: () => "int_1",
                  isAlive: () => !done,
                  async close() {
                    resolveAns?.(null);
                    done = true;
                    waiter?.();
                  },
                  async respondToInputRequest(_qid, answer) {
                    resolveAns?.(answer);
                  },
                };
              },
            }),
          );
        },
      }),
    );

    await kernel.start();
    const server = kernel.listen(0, "127.0.0.1");

    const { token, org, user } = await kernel.auth.setupAdmin({
      setupToken: "tok-drain",
      username: "admin",
      displayName: "Admin",
      password: "password123",
    });
    const ws = kernel.chat.createWorkspace({
      orgId: org.id,
      name: "W",
      path: "/tmp",
      createdBy: user.id,
    });
    const prj = kernel.chat.createProject({
      orgId: org.id,
      name: "P",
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
      kind: "interactive",
      name: "Bot",
      handle: "bot",
      configWorkspaceId: ws.id,
    });
    kernel.chat.setConversationMembers("channel", ch.id, [{ agentId: agent.id }]);

    let askedQuestionId = "";
    let resolveAsk!: () => void;
    const gotAsk = new Promise<void>((r) => {
      resolveAsk = r;
    });
    kernel.engine.events.subscribe("run.input_request", "test", (raw) => {
      const ev = raw as { questionId: string };
      askedQuestionId = ev.questionId;
      resolveAsk();
    });

    await kernel.orchestrator.sendMessage({
      orgId: org.id,
      conversationType: "channel",
      conversationId: ch.id,
      senderId: user.id,
      body: "ask now",
    });
    await gotAsk;

    // 1. waitForIdle(60) MUST return promptly even while the run is waiting on InputRequest!
    const t0 = Date.now();
    await kernel.orchestrator.waitForIdle(60);
    expect(Date.now() - t0).toBeLessThan(200);

    // 2. Start graceful shutdown (with 250ms drain window); HTTP must STILL accept answering the pending InputRequest
    const shutdown1 = kernel.shutdown();
    const shutdown2 = kernel.shutdown(); // idempotent

    // New messages during shutdown must be rejected
    await expect(
      kernel.orchestrator.sendMessage({
        orgId: org.id,
        conversationType: "channel",
        conversationId: ch.id,
        senderId: user.id,
        body: "rejected-during-shutdown",
      }),
    ).rejects.toThrow(/shutting down/i);

    // Existing InputRequest can STILL be answered over HTTP during drain!
    const answerRes = await fetch(
      `http://127.0.0.1:${server.port}/api/core/conversations/channel/${ch.id}/input-response`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ questionId: askedQuestionId, answer: "approved-in-drain" }),
      },
    );
    expect(answerRes.status).toBe(200);

    await Promise.all([shutdown1, shutdown2]);
  });

  test("P1 #6: assigns unique host questionIds across concurrent agents and keeps pending question retryable on write error", async () => {
    const kernel = createKernel({ dbPath: ":memory:", setupToken: "tok-q" });
    let failFirstWrite = true;

    kernel.engine.register(
      definePlugin({
        manifest: {
          id: "@agentx/test-dup-q",
          name: "Dup Q",
          version: "1.0.0",
          inject: { required: ["runtimes"], optional: [] },
          permissions: ["runtime:register"],
        },
        async setup(ctx) {
          const runtimes = ctx.service("runtimes") as RuntimeRegistry;
          await ctx.effect(() =>
            runtimes.register({
              kind: "dupq",
              displayName: "DupQ",
              async startSession(req) {
                const queue: RuntimeEvent[] = [];
                let waiter: (() => void) | null = null;
                let done = false;
                let resolveAns: ((ans: string | null) => void) | null = null;
                const push = (ev: RuntimeEvent) => {
                  if (done) return;
                  queue.push(ev);
                  if (ev.type === "completed" || ev.type === "failed" || ev.type === "canceled") {
                    done = true;
                  }
                  const w = waiter;
                  waiter = null;
                  w?.();
                };
                return {
                  async send(_input, signal) {
                    // Both agents intentionally emit the EXACT same runtime questionId!
                    push({
                      type: "input_request",
                      request: {
                        questionId: "same_id",
                        question: `From ${req.agentId}`,
                        options: [],
                      },
                    });
                    const ans = await new Promise<string | null>((resolve) => {
                      const onAbort = () => resolve(null);
                      signal?.addEventListener("abort", onAbort, { once: true });
                      resolveAns = (v) => {
                        signal?.removeEventListener("abort", onAbort);
                        resolve(v);
                      };
                    });
                    if (ans === null) {
                      push({ type: "canceled" });
                    } else {
                      push({ type: "completed", text: `${req.agentId}:${ans}` });
                    }
                  },
                  async *events() {
                    while (!done || queue.length > 0) {
                      if (queue.length === 0) {
                        await new Promise<void>((r) => {
                          waiter = r;
                        });
                      }
                      const ev = queue.shift();
                      if (ev) yield ev;
                    }
                  },
                  currentSessionId: () => `dup_${req.agentId}`,
                  isAlive: () => !done,
                  async close() {
                    resolveAns?.(null);
                    done = true;
                    waiter?.();
                  },
                  async respondToInputRequest(qid, answer) {
                    expect(qid).toBe("same_id");
                    if (failFirstWrite) {
                      failFirstWrite = false;
                      throw new Error("Transient stdin write failure");
                    }
                    resolveAns?.(answer);
                  },
                };
              },
            }),
          );
        },
      }),
    );

    await kernel.start();
    try {
      const { org, user } = await kernel.auth.setupAdmin({
        setupToken: "tok-q",
        username: "u2",
        displayName: "U2",
        password: "password123",
      });
      const ws = kernel.chat.createWorkspace({
        orgId: org.id,
        name: "W",
        path: "/tmp",
        createdBy: user.id,
      });
      const prj = kernel.chat.createProject({
        orgId: org.id,
        name: "P",
        workspaceId: ws.id,
        createdBy: user.id,
      });
      const ch = kernel.chat.createChannel({
        orgId: org.id,
        projectId: prj.id,
        type: "text",
        name: "multi",
      });
      const a1 = kernel.chat.createAgent({
        orgId: org.id,
        kind: "dupq",
        name: "A1",
        handle: "a1",
        configWorkspaceId: ws.id,
      });
      const a2 = kernel.chat.createAgent({
        orgId: org.id,
        kind: "dupq",
        name: "A2",
        handle: "a2",
        configWorkspaceId: ws.id,
      });
      kernel.chat.setConversationMembers("channel", ch.id, [
        { agentId: a1.id },
        { agentId: a2.id },
      ]);

      const asked: Array<{ questionId: string; agentId: string }> = [];
      let resolveBoth!: () => void;
      const gotBoth = new Promise<void>((r) => {
        resolveBoth = r;
      });
      kernel.engine.events.subscribe("run.input_request", "test", (raw) => {
        const ev = raw as { questionId: string; agentId: string };
        asked.push({ questionId: ev.questionId, agentId: ev.agentId });
        if (asked.length === 2) resolveBoth();
      });

      await kernel.orchestrator.sendMessage({
        orgId: org.id,
        conversationType: "channel",
        conversationId: ch.id,
        senderId: user.id,
        body: "both ask",
      });
      await gotBoth;

      // Host must assign distinct questionIds!
      expect(asked[0]?.questionId).not.toBe(asked[1]?.questionId);
      const pending = kernel.orchestrator.listPendingInputRequests("channel", ch.id);
      expect(pending).toHaveLength(2);

      // First submit fails transiently -> pending question must remain retryable!
      const q1 = asked[0]?.questionId ?? "";
      const q2 = asked[1]?.questionId ?? "";
      await expect(
        kernel.orchestrator.respondToInputRequest("channel", ch.id, q1, "ans1"),
      ).rejects.toThrow("Transient stdin write failure");

      // Retry succeeds!
      await kernel.orchestrator.respondToInputRequest("channel", ch.id, q1, "ans1");
      await kernel.orchestrator.respondToInputRequest("channel", ch.id, q2, "ans2");
      await kernel.orchestrator.waitForIdle();

      const msgs = kernel.chat.listMessages("channel", ch.id);
      expect(msgs.some((m) => m.body.endsWith(":ans1"))).toBe(true);
      expect(msgs.some((m) => m.body.endsWith(":ans2"))).toBe(true);
    } finally {
      await kernel.shutdown();
    }
  });

  test("P1 #6 (R2): kernel.shutdown() completes within bounded deadline even when a runtime interrupt() hangs", async () => {
    const kernel = createKernel({
      dbPath: ":memory:",
      setupToken: "tok-stuck-int",
      shutdownDrainTimeoutMs: 30,
    });

    let releaseStuckInterrupt: (() => void) | undefined;
    kernel.engine.register(
      definePlugin({
        manifest: {
          id: "@agentx/test-stuck-interrupt",
          name: "Stuck Interrupt",
          version: "1.0.0",
          inject: { required: ["runtimes"], optional: [] },
          permissions: ["runtime:register"],
        },
        async setup(ctx) {
          const runtimes = ctx.service("runtimes") as RuntimeRegistry;
          await ctx.effect(() =>
            runtimes.register({
              kind: "stuck",
              displayName: "Stuck",
              async startSession() {
                let done = false;
                let waiter: (() => void) | null = null;
                return {
                  async send() {
                    await new Promise<void>((r) => {
                      releaseStuckInterrupt = r;
                    });
                  },
                  async *events() {
                    while (!done) {
                      await new Promise<void>((r) => {
                        waiter = r;
                      });
                    }
                  },
                  currentSessionId: () => "stuck_1",
                  isAlive: () => !done,
                  async interrupt() {
                    // Intentionally hang until explicitly released
                    await new Promise<void>((r) => {
                      const prev = releaseStuckInterrupt;
                      releaseStuckInterrupt = () => {
                        prev?.();
                        r();
                      };
                    });
                  },
                  async close() {
                    done = true;
                    waiter?.();
                  },
                  async respondToInputRequest() {},
                };
              },
            }),
          );
        },
      }),
    );

    await kernel.start();
    const { org, user } = await kernel.auth.setupAdmin({
      setupToken: "tok-stuck-int",
      username: "admin",
      displayName: "Admin",
      password: "password123",
    });
    const ws = kernel.chat.createWorkspace({
      orgId: org.id,
      name: "W",
      path: "/tmp",
      createdBy: user.id,
    });
    const prj = kernel.chat.createProject({
      orgId: org.id,
      name: "P",
      workspaceId: ws.id,
      createdBy: user.id,
    });
    const ch = kernel.chat.createChannel({
      orgId: org.id,
      projectId: prj.id,
      type: "text",
      name: "stuck",
    });
    const agent = kernel.chat.createAgent({
      orgId: org.id,
      kind: "stuck",
      name: "StuckBot",
      handle: "stuckbot",
      configWorkspaceId: ws.id,
    });
    kernel.chat.setConversationMembers("channel", ch.id, [{ agentId: agent.id }]);

    await kernel.orchestrator.sendMessage({
      orgId: org.id,
      conversationType: "channel",
      conversationId: ch.id,
      senderId: user.id,
      body: "hang",
    });
    await Bun.sleep(20);

    const t0 = Date.now();
    await kernel.shutdown();
    const elapsed = Date.now() - t0;
    releaseStuckInterrupt?.();
    expect(elapsed).toBeLessThan(800);
  });

  test("P1 #1 (R4): runaway plugin disposer exceeding shutdownPluginTimeoutMs gets controlled storage-closed error without unhandled rejection", async () => {
    const kernel = createKernel({
      dbPath: ":memory:",
      setupToken: "tok-runaway",
      shutdownPluginTimeoutMs: 80,
    });
    let lateError: unknown;
    let resolveLateAttempt!: () => void;
    const lateAttemptDone = new Promise<void>((r) => {
      resolveLateAttempt = r;
    });

    kernel.engine.register(
      definePlugin({
        manifest: {
          id: "@agentx/test-runaway-disposer",
          name: "Runaway Disposer",
          version: "1.0.0",
          inject: { required: ["storage"], optional: [] },
          permissions: ["storage:kv"],
        },
        async setup(ctx) {
          const storage = ctx.service("storage") as typeof kernel.storage;
          await ctx.effect(() => async () => {
            await Bun.sleep(160);
            try {
              storage.setKv(ctx.pluginId, "global", "late", true);
            } catch (err) {
              lateError = err;
            } finally {
              resolveLateAttempt();
            }
          });
        },
      }),
    );

    await kernel.start();
    const t0 = Date.now();
    await kernel.shutdown();
    const elapsed = Date.now() - t0;

    // Shutdown completed bounded by shutdownPluginTimeoutMs instead of waiting forever
    expect(elapsed).toBeLessThan(400);
    expect(kernel.storage.isClosed()).toBe(true);

    // When runaway disposer wakes up later, storage explicitly rejects with controlled error (not raw SQLite crash)
    await lateAttemptDone;
    expect(lateError).toBeInstanceOf(Error);
    expect((lateError as Error).message).toContain("Plugin storage is closed");
  });

  test("P1 #1 (R5): kernel.shutdown() honors shutdownPluginTimeoutMs with hanging onQuiesce and 4 hanging disposers", async () => {
    const kernel = createKernel({
      dbPath: ":memory:",
      setupToken: "tok-deadline",
      shutdownPluginTimeoutMs: 100,
    });
    let syncDisposerRan = false;

    kernel.engine.register(
      definePlugin({
        manifest: {
          id: "@agentx/test-hanging-quiesce",
          name: "Hanging Quiesce",
          version: "1.0.0",
        },
        async setup(ctx) {
          ctx.onQuiesce(async () => {
            await new Promise<void>(() => {});
          });
          await ctx.effect(() => () => {
            syncDisposerRan = true;
          });
        },
      }),
    );

    kernel.engine.register(
      definePlugin({
        manifest: {
          id: "@agentx/test-four-hangs",
          name: "Four Hangs",
          version: "1.0.0",
        },
        async setup(ctx) {
          for (let i = 0; i < 4; i++) {
            await ctx.effect(() => async () => {
              await new Promise<void>(() => {});
            });
          }
        },
      }),
    );

    await kernel.start();
    const t0 = Date.now();
    await kernel.shutdown();
    const elapsed = Date.now() - t0;

    // Must finish within the single 100ms total budget (+ small scheduling slack), NEVER hang or wait 4x100ms
    expect(elapsed).toBeLessThan(250);
    expect(syncDisposerRan).toBe(true);
    expect(kernel.storage.isClosed()).toBe(true);
  });
});
