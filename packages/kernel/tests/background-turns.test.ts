import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { definePlugin } from "@agentx/plugin-sdk";
import type {
  AgentRuntimeProvider,
  AgentSessionHandle,
  RuntimeEvent,
  RuntimeInput,
} from "@agentx/protocol";
import { createKernel } from "../src/kernel.ts";

interface ControlledBgTurn {
  emit: (ev: RuntimeEvent) => void;
  finish: (outcome: "completed" | "failed" | "canceled", text?: string) => void;
  workspacePath: string;
}

function createBackgroundTestRuntime(kind: string) {
  let bgHandler: ((sessionKey: string) => boolean) | null = null;
  let claimed = false;
  let adoptDelayMs = 0;
  let interruptCalls = 0;
  let fgTurnCount = 0;
  let abandonBehavior: "normal" | "sync_throw" | "async_reject" = "normal";
  const abandonedKeys: string[] = [];
  const fgPrompts: string[] = [];
  const fgWorkspaces: string[] = [];
  const bgTurns: ControlledBgTurn[] = [];
  const bgWaiters: Array<() => void> = [];
  const fgTurns: Array<{
    prompt: string;
    workspacePath: string;
    finish: (outcome: "completed" | "failed" | "canceled", text?: string) => void;
  }> = [];
  const fgWaiters: Array<() => void> = [];

  const waitForBgTurn = (index: number, timeoutMs = 2_000): Promise<ControlledBgTurn> => {
    const existing = bgTurns[index];
    if (existing) return Promise.resolve(existing);
    return new Promise<ControlledBgTurn>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`Timed out waiting for bgTurn #${index} on ${kind}`)),
        timeoutMs,
      );
      const check = () => {
        const found = bgTurns[index];
        if (found) {
          clearTimeout(timer);
          resolve(found);
        } else {
          bgWaiters.push(check);
        }
      };
      bgWaiters.push(check);
    });
  };

  const waitForFgTurn = (index: number, timeoutMs = 2_000) => {
    const existing = fgTurns[index];
    if (existing) return Promise.resolve(existing);
    return new Promise<(typeof fgTurns)[number]>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`Timed out waiting for fgTurn #${index} on ${kind}`)),
        timeoutMs,
      );
      const check = () => {
        const found = fgTurns[index];
        if (found) {
          clearTimeout(timer);
          resolve(found);
        } else {
          fgWaiters.push(check);
        }
      };
      fgWaiters.push(check);
    });
  };

  const provider: AgentRuntimeProvider = {
    kind,
    displayName: `BG Test ${kind}`,
    onBackgroundTurn(handler) {
      bgHandler = handler;
      return () => {
        if (bgHandler === handler) bgHandler = null;
      };
    },
    abandonBackgroundTurn(sessionKey) {
      claimed = false;
      abandonedKeys.push(sessionKey);
      if (abandonBehavior === "sync_throw") {
        throw new Error("sync abandon failure");
      }
      if (abandonBehavior === "async_reject") {
        return Promise.reject(new Error("async abandon failure"));
      }
    },
    async startSession(req) {
      const events: RuntimeEvent[] = [];
      let waiter: (() => void) | null = null;
      let done = false;

      const push = (ev: RuntimeEvent) => {
        if (done) return;
        events.push(ev);
        if (ev.type === "completed" || ev.type === "failed" || ev.type === "canceled") {
          done = true;
        }
        const w = waiter;
        waiter = null;
        w?.();
      };

      const handle: AgentSessionHandle = {
        send(input: RuntimeInput, signal?: AbortSignal) {
          fgTurnCount += 1;
          fgPrompts.push(input.prompt);
          fgWorkspaces.push(req.workspacePath);
          return new Promise<void>((resolve) => {
            const finish = (outcome: "completed" | "failed" | "canceled", text?: string) => {
              if (done) {
                resolve();
                return;
              }
              if (outcome === "completed") {
                push({ type: "completed", text: text ?? `fg:${input.prompt}` });
              } else if (outcome === "failed") {
                push({ type: "failed", error: text ?? "fg failed" });
              } else {
                push({ type: "canceled" });
              }
              resolve();
            };
            fgTurns.push({ prompt: input.prompt, workspacePath: req.workspacePath, finish });
            push({ type: "delta", text: `fg-working:${input.prompt}` });
            for (const w of fgWaiters.splice(0, fgWaiters.length)) w();
            signal?.addEventListener("abort", () => finish("canceled"), { once: true });
          });
        },
        async adoptBackgroundTurn(signal?: AbortSignal) {
          if (adoptDelayMs > 0) {
            await Bun.sleep(adoptDelayMs);
          }
          if (signal?.aborted) {
            throw new Error("Background turn adoption aborted");
          }
          if (!claimed) {
            throw new Error("No claimed background turn to adopt");
          }
          claimed = false;
          const finish = (outcome: "completed" | "failed" | "canceled", text?: string) => {
            if (done) return;
            if (outcome === "completed") {
              push({ type: "completed", text: text ?? "bg done" });
            } else if (outcome === "failed") {
              push({ type: "failed", error: text ?? "bg failed", staleSession: true });
            } else {
              push({ type: "canceled" });
            }
          };
          const turn: ControlledBgTurn = {
            emit: push,
            finish,
            workspacePath: req.workspacePath,
          };
          bgTurns.push(turn);
          for (const w of bgWaiters.splice(0, bgWaiters.length)) w();
          signal?.addEventListener("abort", () => finish("canceled"), { once: true });
        },
        async *events() {
          while (!done || events.length > 0) {
            if (events.length === 0) {
              await new Promise<void>((r) => {
                waiter = r;
              });
            }
            while (events.length > 0) {
              const ev = events.shift();
              if (ev) yield ev;
            }
          }
        },
        async interrupt() {
          interruptCalls += 1;
        },
        currentSessionId: () => `${kind}-real-sess`,
        isAlive: () => !done,
        async close() {
          done = true;
          const w = waiter;
          waiter = null;
          w?.();
        },
        async respondToInputRequest() {},
      };
      return handle;
    },
  };

  return {
    provider,
    offer(sessionKey: string, hasClaim = true): boolean {
      claimed = hasClaim;
      return Boolean(bgHandler?.(sessionKey));
    },
    hasHandler: () => bgHandler !== null,
    setAdoptDelayMs: (ms: number) => {
      adoptDelayMs = ms;
    },
    setAbandonBehavior: (mode: "normal" | "sync_throw" | "async_reject") => {
      abandonBehavior = mode;
    },
    waitForBgTurn,
    waitForFgTurn,
    bgTurns,
    fgTurns,
    abandonedKeys,
    fgPrompts,
    fgWorkspaces,
    getFgTurnCount: () => fgTurnCount,
    getInterruptCalls: () => interruptCalls,
    resetInterruptCalls: () => {
      interruptCalls = 0;
    },
  };
}

describe("M2 Batch 3c: Orchestrator Background Turns (TDD)", () => {
  test("adopts background turn as standalone reply, skips prompt.beforeBuild, rejects malformed/spoofed/duplicate keys, and leaves zero trace when lapsed", async () => {
    const wsDir = mkdtempSync(join(tmpdir(), "agentx-bg-1-"));
    const rtBg = createBackgroundTestRuntime("bg_rt");
    const rtOther = createBackgroundTestRuntime("other_rt");
    const kernel = createKernel({
      dbPath: ":memory:",
      setupToken: "tok-bg",
      backgroundTurnReserveTimeoutMs: 500,
    });
    // Register rtBg BEFORE start, rtOther AFTER start to test both registration timings
    kernel.runtimes.register(rtBg.provider);

    let promptHookCalls = 0;
    kernel.engine.register(
      definePlugin({
        manifest: {
          id: "@agentx/test-bg-hook",
          name: "BG Hook",
          version: "1.0.0",
          permissions: ["orchestrator:intercept"],
        },
        setup(ctx) {
          ctx.hooks.use("prompt.beforeBuild", (p) => {
            promptHookCalls += 1;
            return p;
          });
        },
      }),
    );

    try {
      await kernel.start();
      const disposeOther = kernel.runtimes.register(rtOther.provider);
      expect(rtBg.hasHandler()).toBe(true);
      expect(rtOther.hasHandler()).toBe(true);

      const { user, org } = await kernel.auth.setupAdmin({
        setupToken: "tok-bg",
        username: "admin",
        displayName: "Admin",
        password: "password123",
      });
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
        name: "bg-room",
      });
      const agent = kernel.chat.createAgent({
        orgId: org.id,
        kind: "bg_rt",
        name: "Worker",
        handle: "worker",
        configWorkspaceId: ws.id,
        defaultWorkspaceId: ws.id,
      });
      kernel.chat.setConversationMembers("channel", ch.id, [{ agentId: agent.id }]);

      const validKey = `channel:${ch.id}:${agent.id}`;

      // 1. Malformed session keys must be synchronously declined
      for (const badKey of [
        "",
        "agent-only",
        "channel:chn_1",
        `channel::${agent.id}`,
        `dm:${ch.id}:${agent.id}`,
        `channel:${ch.id}:${agent.id}:extra`,
        `channel:nonexistent:${agent.id}`,
      ]) {
        expect(rtBg.offer(badKey, true)).toBe(false);
      }

      // 2. Runtime kind mismatch (spoofing another runtime's agent) must be declined
      expect(rtOther.offer(validKey, true)).toBe(false);
      disposeOther();
      expect(rtOther.hasHandler()).toBe(false);

      // 3. Lapsed background turn leaves ZERO events, ZERO messages, ZERO active runs
      const observedEvents: string[] = [];
      const unsubAll = [
        kernel.engine.events.subscribe("run.started", "t-bg", () => {
          observedEvents.push("run.started");
        }),
        kernel.engine.events.subscribe("run.delta", "t-bg", () => {
          observedEvents.push("run.delta");
        }),
        kernel.engine.events.subscribe("run.completed", "t-bg", () => {
          observedEvents.push("run.completed");
        }),
        kernel.engine.events.subscribe("run.failed", "t-bg", () => {
          observedEvents.push("run.failed");
        }),
        kernel.engine.events.subscribe("run.canceled", "t-bg", () => {
          observedEvents.push("run.canceled");
        }),
        kernel.engine.events.subscribe("message.created", "t-bg", () => {
          observedEvents.push("message.created");
        }),
      ];

      expect(rtBg.offer(validKey, false)).toBe(true);
      expect(await kernel.orchestrator.waitForIdle(2_000)).toBe(true);
      expect(observedEvents).toEqual([]);
      expect(kernel.chat.listMessages("channel", ch.id)).toHaveLength(0);
      expect(kernel.orchestrator.listActiveRuns("channel", ch.id)).toHaveLength(0);

      // 4. Adopted background turn becomes its own standalone reply (replyToId: null), skipping prompt.beforeBuild
      expect(rtBg.offer(validKey, true)).toBe(true);
      // Duplicate offer for the same key while already active/pending is declined
      expect(rtBg.offer(validKey, true)).toBe(false);

      const bg0 = await rtBg.waitForBgTurn(0);
      await Bun.sleep(15);
      expect(kernel.orchestrator.listActiveRuns("channel", ch.id)).toHaveLength(1);
      bg0.emit({ type: "delta", text: "build " });
      bg0.finish("completed", "the build finished");
      expect(await kernel.orchestrator.waitForIdle(2_000)).toBe(true);

      expect(promptHookCalls).toBe(0);
      expect(observedEvents).toEqual([
        "run.started",
        "run.delta",
        "message.created",
        "run.completed",
      ]);

      const msgs = kernel.chat.listMessages("channel", ch.id);
      expect(msgs).toHaveLength(1);
      expect(msgs[0]?.senderType).toBe("agent");
      expect(msgs[0]?.senderId).toBe(agent.id);
      expect(msgs[0]?.replyToId).toBeNull();
      expect(msgs[0]?.body).toBe("the build finished");
      expect((msgs[0]?.metadata as { backgroundTurn?: boolean } | undefined)?.backgroundTurn).toBe(
        true,
      );

      // 5. Failed background turn with staleSession: true does NOT retry with fresh session
      observedEvents.length = 0;
      expect(rtBg.offer(validKey, true)).toBe(true);
      const bg1 = await rtBg.waitForBgTurn(1);
      bg1.emit({ type: "delta", text: "discard this" });
      bg1.emit({
        type: "delta",
        text: "partial result",
        clearText: true,
        thinking: "partial analysis",
      });
      bg1.finish("failed", "background crashed");
      expect(await kernel.orchestrator.waitForIdle(2_000)).toBe(true);
      expect(rtBg.bgTurns).toHaveLength(2);
      expect(observedEvents).toEqual([
        "run.started",
        "run.delta",
        "run.delta",
        "message.created",
        "run.failed",
      ]);
      const failure = kernel.chat.listMessages("channel", ch.id).at(-1);
      expect(failure).toMatchObject({
        senderType: "agent",
        senderId: agent.id,
        body: "partial result",
        replyToId: null,
        metadata: {
          backgroundTurn: true,
          error: "background crashed",
          thinking: "partial analysis",
        },
      });

      // Shutdown during a background permission prompt must release the question and save
      // the partial response, even when the disconnected provider fails its cleanup.
      const startSession = rtBg.provider.startSession;
      rtBg.provider.startSession = async (req, signal) => {
        const handle = await startSession(req, signal);
        return {
          ...handle,
          async close() {
            await handle.close();
            throw new Error("already disconnected");
          },
        };
      };
      const asked = new Promise<void>((resolve) => {
        unsubAll.push(kernel.engine.events.subscribe("run.input_request", "t-bg", () => resolve()));
      });
      expect(rtBg.offer(validKey)).toBe(true);
      const waiting = await rtBg.waitForBgTurn(2);
      waiting.emit({ type: "steer_ready" });
      waiting.emit({ type: "delta", text: "Background progress" });
      waiting.emit({
        type: "input_request",
        request: { questionId: "perm", question: "Proceed?", options: [] },
      });
      await asked;
      const [active] = kernel.orchestrator.listActiveRuns("channel", ch.id);
      expect(active?.text).toBe("Background progress");
      expect(active?.elapsedMs).toBeGreaterThanOrEqual(0);
      kernel.orchestrator.quiesce();
      expect(await kernel.orchestrator.waitForIdle(2_000)).toBe(true);
      expect(kernel.orchestrator.listPendingInputRequests("channel", ch.id)).toHaveLength(0);
      const afterShutdown = kernel.chat.listMessages("channel", ch.id);
      expect(afterShutdown).toHaveLength(3);
      expect(afterShutdown.at(-1)).toMatchObject({
        replyToId: null,
        body: "Background progress",
        metadata: { backgroundTurn: true, interrupted: true, runId: active?.runId },
      });
      expect(observedEvents.slice(-2)).toEqual(["message.created", "run.canceled"]);
      for (const u of unsubAll) u();
    } finally {
      await kernel.shutdown();
      rmSync(wsDir, { recursive: true, force: true });
    }
  });

  test("queues foreground messages behind active/reserved background turn, waits for busy foreground turn, re-resolves workspace/membership after wait, and isolates cancel", async () => {
    const wsOldDir = mkdtempSync(join(tmpdir(), "agentx-bg-old-"));
    const wsNewDir = mkdtempSync(join(tmpdir(), "agentx-bg-new-"));
    const rtA = createBackgroundTestRuntime("bg_a");
    const rtB = createBackgroundTestRuntime("bg_b");
    const kernel = createKernel({
      dbPath: ":memory:",
      setupToken: "tok-bg2",
      backgroundTurnReserveTimeoutMs: 1_500,
    });
    kernel.runtimes.register(rtA.provider);
    kernel.runtimes.register(rtB.provider);

    try {
      await kernel.start();
      const { user, org, token } = await kernel.auth.setupAdmin({
        setupToken: "tok-bg2",
        username: "admin",
        displayName: "Admin",
        password: "password123",
      });
      const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
      const wsOld = kernel.chat.createWorkspace({
        orgId: org.id,
        name: "old",
        path: wsOldDir,
        createdBy: user.id,
      });
      const wsNew = kernel.chat.createWorkspace({
        orgId: org.id,
        name: "new",
        path: wsNewDir,
        createdBy: user.id,
      });
      const prj = kernel.chat.createProject({
        orgId: org.id,
        name: "Prj",
        workspaceId: wsOld.id,
        createdBy: user.id,
      });
      const ch = kernel.chat.createChannel({
        orgId: org.id,
        projectId: prj.id,
        type: "text",
        name: "bg-coord",
      });
      const agentA = kernel.chat.createAgent({
        orgId: org.id,
        kind: "bg_a",
        name: "AgentA",
        handle: "agenta",
        configWorkspaceId: wsOld.id,
        defaultWorkspaceId: wsOld.id,
      });
      const agentB = kernel.chat.createAgent({
        orgId: org.id,
        kind: "bg_b",
        name: "AgentB",
        handle: "agentb",
        configWorkspaceId: wsOld.id,
        defaultWorkspaceId: wsOld.id,
      });
      kernel.chat.setConversationMembers("channel", ch.id, [
        { agentId: agentA.id, runWorkspaceId: wsOld.id },
        { agentId: agentB.id, runWorkspaceId: wsOld.id },
      ]);

      const keyA = `channel:${ch.id}:${agentA.id}`;
      const keyB = `channel:${ch.id}:${agentB.id}`;

      // 1. Background turn reserves slot synchronously -> foreground user message right after queues cleanly!
      rtA.setAdoptDelayMs(20);
      expect(rtA.offer(keyA, true)).toBe(true);
      const sendFgWhileAdopting = await kernel.httpApp.request(
        `/api/core/conversations/channel/${ch.id}/messages`,
        {
          method: "POST",
          headers,
          body: JSON.stringify({ body: "@agenta foreground after bg" }),
        },
      );
      expect(sendFgWhileAdopting.status).toBe(201);
      expect(kernel.orchestrator.listQueuedPrompts("channel", ch.id)).toHaveLength(1);
      expect(rtA.getFgTurnCount()).toBe(0);

      await rtA.waitForBgTurn(0);
      rtA.setAdoptDelayMs(0);

      // Start AgentB background turn concurrently and cancel ONLY AgentA -> AgentB must stay running!
      expect(rtB.offer(keyB, true)).toBe(true);
      const bgB0 = await rtB.waitForBgTurn(0);
      await Bun.sleep(15);
      expect(kernel.orchestrator.listActiveRuns("channel", ch.id)).toHaveLength(2);

      rtA.resetInterruptCalls();
      const cancelA = await kernel.httpApp.request(
        `/api/core/conversations/channel/${ch.id}/cancel`,
        {
          method: "POST",
          headers,
          body: JSON.stringify({ agentId: agentA.id }),
        },
      );
      expect(cancelA.status).toBe(200);
      expect(((await cancelA.json()) as { canceled: number }).canceled).toBe(1);
      expect(rtA.getInterruptCalls()).toBe(1);

      // Queued foreground message for AgentA now starts!
      const fgA0 = await rtA.waitForFgTurn(0);
      expect(fgA0.prompt).toBe("@agenta foreground after bg");
      // AgentB's background turn is still active & unharmed
      expect(
        kernel.orchestrator.listActiveRuns("channel", ch.id).some((r) => r.agentId === agentB.id),
      ).toBe(true);
      bgB0.finish("completed", "agentB bg completed");

      // 2. While AgentA's foreground turn is busy, offer a background turn AND rebind workspace to wsNew!
      expect(rtA.offer(keyA, true)).toBe(true);
      await Bun.sleep(20);
      const rebind = await kernel.httpApp.request(`/api/core/channels/${ch.id}/members`, {
        method: "PUT",
        headers,
        body: JSON.stringify({
          members: [
            { agentId: agentA.id, runWorkspaceId: wsNew.id },
            { agentId: agentB.id, runWorkspaceId: wsOld.id },
          ],
        }),
      });
      expect(rebind.status).toBe(200);

      fgA0.finish("completed", "fgA0 done");
      const bgA1 = await rtA.waitForBgTurn(1);
      // Adopted background turn MUST see freshly rebound wsNew!
      expect(bgA1.workspacePath).toBe(wsNewDir);
      // Even if a background turn fails, a queued foreground message behind it must STILL run!
      await kernel.httpApp.request(`/api/core/conversations/channel/${ch.id}/messages`, {
        method: "POST",
        headers,
        body: JSON.stringify({ body: "@agenta must survive bg failure" }),
      });
      bgA1.finish("failed", "transient bg error");
      const fgA1 = await rtA.waitForFgTurn(1);
      expect(fgA1.prompt).toBe("@agenta must survive bg failure");
      fgA1.finish("completed", "survived bg failure");
      expect(await kernel.orchestrator.waitForIdle(2_000)).toBe(true);

      // 3. Agent removed WHILE background turn is waiting for busy foreground turn -> dropped silently!
      await kernel.httpApp.request(`/api/core/conversations/channel/${ch.id}/messages`, {
        method: "POST",
        headers,
        body: JSON.stringify({ body: "@agenta busy before removal" }),
      });
      const fgA2 = await rtA.waitForFgTurn(2);
      expect(rtA.offer(keyA, true)).toBe(true);
      await Bun.sleep(20);
      await kernel.httpApp.request(`/api/core/channels/${ch.id}/members`, {
        method: "PUT",
        headers,
        body: JSON.stringify({
          members: [{ agentId: agentB.id, runWorkspaceId: wsOld.id }],
        }),
      });
      fgA2.finish("completed", "fgA2 done");
      expect(await kernel.orchestrator.waitForIdle(2_000)).toBe(true);
      // bgTurns count stays at 2 (bgA0, bgA1) — removed agentA NEVER adopted bgA2!
      expect(rtA.bgTurns).toHaveLength(2);
    } finally {
      await kernel.shutdown();
      rmSync(wsOldDir, { recursive: true, force: true });
      rmSync(wsNewDir, { recursive: true, force: true });
    }
  });

  test("drops background turn silently on reserve timeout and on run.beforeStart abort", async () => {
    const wsDir = mkdtempSync(join(tmpdir(), "agentx-bg-to-"));
    const rtBg = createBackgroundTestRuntime("bg_to");
    let blockRunStart = false;
    const kernel = createKernel({
      dbPath: ":memory:",
      setupToken: "tok-bg3",
      backgroundTurnReserveTimeoutMs: 60,
    });
    kernel.runtimes.register(rtBg.provider);
    kernel.engine.register(
      definePlugin({
        manifest: {
          id: "@agentx/test-bg-abort-hook",
          name: "BG Abort Hook",
          version: "1.0.0",
          permissions: ["orchestrator:intercept"],
        },
        setup(ctx) {
          ctx.hooks.use("run.beforeStart", (payload, ctrl) => {
            if (blockRunStart) ctrl.abort("blocked by policy");
            return payload;
          });
        },
      }),
    );

    try {
      await kernel.start();
      const { user, org, token } = await kernel.auth.setupAdmin({
        setupToken: "tok-bg3",
        username: "admin",
        displayName: "Admin",
        password: "password123",
      });
      const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
      const ws = kernel.chat.createWorkspace({
        orgId: org.id,
        name: "ws",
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
        name: "bg-to",
      });
      const agent = kernel.chat.createAgent({
        orgId: org.id,
        kind: "bg_to",
        name: "BGTO",
        handle: "bgto",
        configWorkspaceId: ws.id,
        defaultWorkspaceId: ws.id,
      });
      kernel.chat.setConversationMembers("channel", ch.id, [{ agentId: agent.id }]);
      const key = `channel:${ch.id}:${agent.id}`;

      // 1. Busy foreground turn outlasts backgroundTurnReserveTimeoutMs -> background offer drops silently
      await kernel.httpApp.request(`/api/core/conversations/channel/${ch.id}/messages`, {
        method: "POST",
        headers,
        body: JSON.stringify({ body: "hold slot" }),
      });
      const fg0 = await rtBg.waitForFgTurn(0);
      expect(rtBg.offer(key, true)).toBe(true);
      await Bun.sleep(110);
      fg0.finish("completed", "fg0 done");
      expect(await kernel.orchestrator.waitForIdle(2_000)).toBe(true);
      expect(rtBg.bgTurns).toHaveLength(0);
      // Kernel must notify runtime immediately on reserve timeout so claim does not linger!
      expect(rtBg.abandonedKeys).toContain(key);

      // 2. run.beforeStart aborting leaves zero trace (no run.started / no run.failed / no message)
      const eventsAfter: string[] = [];
      const u1 = kernel.engine.events.subscribe("run.started", "t-bg-abort", () => {
        eventsAfter.push("run.started");
      });
      const u2 = kernel.engine.events.subscribe("run.failed", "t-bg-abort", () => {
        eventsAfter.push("run.failed");
      });
      blockRunStart = true;
      expect(rtBg.offer(key, true)).toBe(true);
      expect(await kernel.orchestrator.waitForIdle(2_000)).toBe(true);
      expect(eventsAfter).toEqual([]);
      blockRunStart = false;
      u1();
      u2();

      // 3. P2 #1 (Batch 3c R1): failing onBackgroundTurn() rolls back RuntimeRegistry registration
      const badRuntime: AgentRuntimeProvider = {
        kind: "bad_bg_rt",
        displayName: "Bad BG Runtime",
        onBackgroundTurn() {
          throw new Error("boom subscribing background handler");
        },
        async startSession() {
          throw new Error("unused");
        },
      };
      expect(() => kernel.runtimes.register(badRuntime)).toThrow(
        "boom subscribing background handler",
      );
      expect(kernel.runtimes.get("bad_bg_rt")).toBeUndefined();
      // Fixed provider with the same kind can now register cleanly without duplicate-kind error!
      const fixedRt = createBackgroundTestRuntime("bad_bg_rt");
      const disposeFixed = kernel.runtimes.register(fixedRt.provider);
      expect(kernel.runtimes.get("bad_bg_rt")).toBe(fixedRt.provider);
      expect(fixedRt.hasHandler()).toBe(true);
      disposeFixed();

      // 4. P1 #3 (Batch 3c R1): consecutive BG2 offered during BG1's slow run.completed listener is adopted
      let completedSeen = 0;
      const unsubSlow = kernel.engine.events.subscribe("run.completed", "t-bg-slow", async () => {
        completedSeen += 1;
        if (completedSeen === 1) {
          await Bun.sleep(35);
        }
      });
      expect(rtBg.offer(key, true)).toBe(true);
      const bg1 = await rtBg.waitForBgTurn(1);
      bg1.finish("completed", "BG1_DONE");
      await Bun.sleep(10);
      // BG1's run.completed listener is still sleeping, yet BG2 must be accepted (not treated as duplicate)!
      expect(rtBg.offer(key, true)).toBe(true);
      const bg2 = await rtBg.waitForBgTurn(2);
      bg2.finish("completed", "BG2_DONE");
      expect(await kernel.orchestrator.waitForIdle(2_000)).toBe(true);
      unsubSlow();

      const chMsgs = kernel.chat.listMessages("channel", ch.id);
      const m1 = chMsgs.find((m) => m.body === "BG1_DONE");
      const m2 = chMsgs.find((m) => m.body === "BG2_DONE");
      expect(m1?.replyToId).toBeNull();
      expect(m2?.replyToId).toBeNull();
      expect((m2?.metadata as { backgroundTurn?: boolean } | undefined)?.backgroundTurn).toBe(true);

      // 5. R2 P1 #2: sync throw and async reject in abandonBackgroundTurn() must NEVER leak reservedSlots!
      for (const mode of ["sync_throw", "async_reject", "normal"] as const) {
        rtBg.setAbandonBehavior(mode);
        // Lapsed claim (hasClaim = false) triggers abandonBackgroundTurn on slot release
        expect(rtBg.offer(key, false)).toBe(true);
        expect(await kernel.orchestrator.waitForIdle(2_000)).toBe(true);

        const nextIdx = rtBg.getFgTurnCount();
        const postRes = await kernel.httpApp.request(
          `/api/core/conversations/channel/${ch.id}/messages`,
          {
            method: "POST",
            headers,
            body: JSON.stringify({ body: `AFTER_ABANDON_${mode}` }),
          },
        );
        expect(postRes.status).toBe(201);
        const fgNext = await rtBg.waitForFgTurn(nextIdx);
        expect(fgNext.prompt).toBe(`AFTER_ABANDON_${mode}`);
        fgNext.finish("completed", `DONE_${mode}`);
        expect(await kernel.orchestrator.waitForIdle(2_000)).toBe(true);
        expect(kernel.orchestrator.listQueuedPrompts("channel", ch.id)).toHaveLength(0);
      }
      rtBg.setAbandonBehavior("normal");
    } finally {
      await kernel.shutdown();
      rmSync(wsDir, { recursive: true, force: true });
    }
  });
});
