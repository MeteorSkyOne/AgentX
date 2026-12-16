import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type AgentRuntimeProvider,
  type AgentSessionHandle,
  definePlugin,
  type RuntimeEvent,
  type RuntimeInput,
} from "@agentx/plugin-sdk";
import { IdPrefix, newId } from "@agentx/protocol";
import { organizations, orgMembers, users } from "../src/db/schema.ts";
import { createKernel } from "../src/kernel.ts";

interface ControlledTurn {
  prompt: string;
  steered: string[];
  resolveTurn: (outcome: "completed" | "failed" | "canceled", text?: string) => void;
  emitDelta: (text: string) => void;
  emitSteerReady: () => void;
  setSteerable: (ready: boolean) => void;
  setSteerGate: (fn: ((input: RuntimeInput, signal?: AbortSignal) => Promise<void>) | null) => void;
  setInterruptDelayMs: (ms: number) => void;
}

function createControlledRuntime(
  kind: string,
  options: { supportsSteer: boolean; initialSteerable?: boolean },
) {
  const turns: ControlledTurn[] = [];
  const startedWaiters: Array<(turn: ControlledTurn) => void> = [];

  const waitForTurn = (index: number, timeoutMs = 2_000): Promise<ControlledTurn> => {
    const existing = turns[index];
    if (existing) return Promise.resolve(existing);
    return new Promise<ControlledTurn>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`Timed out waiting for turn #${index} on ${kind}`)),
        timeoutMs,
      );
      const check = () => {
        const found = turns[index];
        if (found) {
          clearTimeout(timer);
          resolve(found);
        } else {
          startedWaiters.push(check);
        }
      };
      startedWaiters.push(check);
    });
  };

  const provider: AgentRuntimeProvider = {
    kind,
    displayName: `Controlled ${kind}`,
    async startSession() {
      const events: RuntimeEvent[] = [];
      let waiter: (() => void) | null = null;
      let done = false;
      let steerable = options.initialSteerable ?? options.supportsSteer;
      let steerGate: ((input: RuntimeInput, signal?: AbortSignal) => Promise<void>) | null = null;
      let interruptDelayMs = 0;
      let currentTurn: ControlledTurn | null = null;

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
        send(input, signal) {
          return new Promise<void>((resolve) => {
            const finish = (outcome: "completed" | "failed" | "canceled", text?: string) => {
              if (done) {
                resolve();
                return;
              }
              if (outcome === "completed") {
                push({ type: "completed", text: text ?? `done:${input.prompt}` });
              } else if (outcome === "failed") {
                push({ type: "failed", error: text ?? "simulated failure" });
              } else {
                push({ type: "canceled" });
              }
              resolve();
            };

            const turn: ControlledTurn = {
              prompt: input.prompt,
              steered: [],
              resolveTurn: finish,
              emitDelta: (text) => {
                push({ type: "delta", text });
              },
              emitSteerReady: () => {
                push({ type: "steer_ready" } as RuntimeEvent);
              },
              setSteerable: (ready) => {
                steerable = ready;
              },
              setSteerGate: (fn) => {
                steerGate = fn;
              },
              setInterruptDelayMs: (ms) => {
                interruptDelayMs = ms;
              },
            };
            currentTurn = turn;
            turns.push(turn);
            push({ type: "delta", text: `working:${input.prompt}` });
            const pending = startedWaiters.splice(0, startedWaiters.length);
            for (const w of pending) w(turn);

            signal?.addEventListener(
              "abort",
              () => {
                finish("canceled");
              },
              { once: true },
            );
          });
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
        currentSessionId: () => `${kind}-sess`,
        isAlive: () => !done,
        async close() {
          if (!done) push({ type: "canceled" });
        },
        async respondToInputRequest() {},
        async interrupt() {
          currentTurn?.resolveTurn("canceled");
          if (interruptDelayMs > 0) {
            await Bun.sleep(interruptDelayMs);
          }
        },
      };

      if (options.supportsSteer) {
        handle.canSteer = () => !done && steerable;
        handle.steer = async (input: RuntimeInput, signal?: AbortSignal) => {
          if (done || !steerable || !currentTurn) {
            throw new Error("No active turn to steer");
          }
          if (steerGate) {
            await steerGate(input, signal);
          }
          currentTurn.steered.push(input.prompt);
        };
      }

      return handle;
    },
  };

  return { provider, turns, waitForTurn };
}

describe("M2 Batch 3a: Orchestrator Steer & Queue Management (TDD)", () => {
  test("lists queued prompts with live canSteer, steers active run via HTTP RPC with prompt.beforeBuild hook, and rejects non-steerable / cross-org / cross-channel requests", async () => {
    const wsDir = mkdtempSync(join(tmpdir(), "agentx-steer-ws-"));
    const kernel = createKernel({ dbPath: ":memory:", setupToken: "tok-steer" });
    const steerableRt = createControlledRuntime("steerable", { supportsSteer: true });
    const plainRt = createControlledRuntime("plain", { supportsSteer: false });

    kernel.engine.register(
      definePlugin({
        manifest: {
          id: "@agentx/test-steer-runtimes",
          name: "Test Steer Runtimes",
          version: "1.0.0",
          inject: { required: ["runtimes"], optional: [] },
          permissions: ["runtime:register", "orchestrator:intercept"],
          contributes: { runtimes: ["steerable", "plain"] },
        },
        async setup(ctx) {
          const runtimes = ctx.service("runtimes");
          await ctx.effect(() => runtimes.register(steerableRt.provider));
          await ctx.effect(() => runtimes.register(plainRt.provider));
          ctx.hooks.use("prompt.beforeBuild", (raw) => {
            const p = raw as { prompt: string };
            if (p.prompt.includes("AUGMENT_ME")) {
              return { ...p, prompt: `[HOOKED] ${p.prompt}` };
            }
            return raw;
          });
        },
      }),
    );

    try {
      await kernel.start();
      const {
        user: alice,
        org: orgA,
        token: aliceToken,
      } = await kernel.auth.setupAdmin({
        setupToken: "tok-steer",
        username: "alice",
        displayName: "Alice",
        password: "password123",
      });
      const now = Date.now();
      const userBId = newId(IdPrefix.user);
      const orgBId = newId(IdPrefix.org);
      const hashB = await Bun.password.hash("password123", { algorithm: "bcrypt", cost: 4 });
      kernel.db.db
        .insert(users)
        .values({
          id: userBId,
          username: "bob",
          displayName: "Bob",
          passwordHash: hashB,
          createdAt: now,
          updatedAt: now,
        })
        .run();
      kernel.db.db
        .insert(organizations)
        .values({ id: orgBId, name: "OrgB", createdAt: now, updatedAt: now })
        .run();
      kernel.db.db
        .insert(orgMembers)
        .values({ orgId: orgBId, userId: userBId, role: "owner", createdAt: now })
        .run();
      const bobLogin = await kernel.auth.login("bob", "password123");
      const bobToken = bobLogin.token;
      const bob = { id: userBId };

      const ws = kernel.chat.createWorkspace({
        orgId: orgA.id,
        name: "WS",
        path: wsDir,
        createdBy: alice.id,
      });
      const prj = kernel.chat.createProject({
        orgId: orgA.id,
        name: "Prj",
        workspaceId: ws.id,
        createdBy: alice.id,
      });
      const chSteer = kernel.chat.createChannel({
        orgId: orgA.id,
        projectId: prj.id,
        type: "text",
        name: "steer-ch",
      });
      const chPlain = kernel.chat.createChannel({
        orgId: orgA.id,
        projectId: prj.id,
        type: "text",
        name: "plain-ch",
      });
      const steerAgent = kernel.chat.createAgent({
        orgId: orgA.id,
        kind: "steerable",
        name: "SteerBot",
        handle: "steerbot",
        configWorkspaceId: ws.id,
      });
      const plainAgent = kernel.chat.createAgent({
        orgId: orgA.id,
        kind: "plain",
        name: "PlainBot",
        handle: "plainbot",
        configWorkspaceId: ws.id,
      });
      kernel.chat.setConversationMembers("channel", chSteer.id, [{ agentId: steerAgent.id }]);
      kernel.chat.setConversationMembers("channel", chPlain.id, [{ agentId: plainAgent.id }]);

      const queueEvents: Array<{ type: string; payload: Record<string, unknown> }> = [];
      const u1 = kernel.engine.events.subscribe("queue.added", "test-q", (p) => {
        queueEvents.push({ type: "queue.added", payload: p as Record<string, unknown> });
      });
      const u2 = kernel.engine.events.subscribe("queue.removed", "test-q", (p) => {
        queueEvents.push({ type: "queue.removed", payload: p as Record<string, unknown> });
      });

      const authHdr = (t: string) => ({
        authorization: `Bearer ${t}`,
        "content-type": "application/json",
      });

      // 1. Start active run on steerAgent and queue a second message
      await kernel.orchestrator.sendMessage({
        orgId: orgA.id,
        conversationType: "channel",
        conversationId: chSteer.id,
        senderId: alice.id,
        body: "first-turn",
      });
      const turn1 = await steerableRt.waitForTurn(0);

      await kernel.orchestrator.sendMessage({
        orgId: orgA.id,
        conversationType: "channel",
        conversationId: chSteer.id,
        senderId: alice.id,
        body: "AUGMENT_ME please",
      });

      // GET /queue returns queued item with canSteer: true
      const qRes = await kernel.httpApp.request(
        `/api/core/conversations/channel/${chSteer.id}/queue`,
        { headers: authHdr(aliceToken) },
      );
      expect(qRes.status).toBe(200);
      const qItems = (await qRes.json()) as Array<{
        queueId: string;
        body: string;
        canSteer: boolean;
      }>;
      expect(qItems).toHaveLength(1);
      expect(qItems[0]?.body).toBe("AUGMENT_ME please");
      expect(qItems[0]?.canSteer).toBe(true);
      const qId = qItems[0]?.queueId ?? "";

      // Cross-org Bob gets 403 on GET /queue, POST /steer, DELETE /queue/:id
      const bobGet = await kernel.httpApp.request(
        `/api/core/conversations/channel/${chSteer.id}/queue`,
        { headers: authHdr(bobToken) },
      );
      expect(bobGet.status).toBe(403);
      const bobSteer = await kernel.httpApp.request(
        `/api/core/conversations/channel/${chSteer.id}/queue/${qId}/steer`,
        { method: "POST", headers: authHdr(bobToken) },
      );
      expect(bobSteer.status).toBe(403);
      const bobDel = await kernel.httpApp.request(
        `/api/core/conversations/channel/${chSteer.id}/queue/${qId}`,
        { method: "DELETE", headers: authHdr(bobToken) },
      );
      expect(bobDel.status).toBe(403);
      expect(bob.id).toBeTruthy();

      // Same-org wrong conversation gets 404
      const wrongConv = await kernel.httpApp.request(
        `/api/core/conversations/channel/${chPlain.id}/queue/${qId}/steer`,
        { method: "POST", headers: authHdr(aliceToken) },
      );
      expect(wrongConv.status).toBe(404);

      // Steer succeeds via HTTP, runs prompt.beforeBuild hook, emits queue.removed(steered)
      const steerRes = await kernel.httpApp.request(
        `/api/core/conversations/channel/${chSteer.id}/queue/${qId}/steer`,
        { method: "POST", headers: authHdr(aliceToken) },
      );
      expect(steerRes.status).toBe(200);
      expect(turn1.steered).toEqual(["[HOOKED] AUGMENT_ME please"]);
      expect(kernel.orchestrator.listQueuedPrompts("channel", chSteer.id)).toHaveLength(0);
      expect(
        queueEvents.some(
          (e) =>
            e.type === "queue.removed" &&
            e.payload.queueId === qId &&
            e.payload.status === "steered",
        ),
      ).toBe(true);

      // Finish turn1 -> NO duplicate second turn should be dispatched!
      turn1.resolveTurn("completed", "steered-final");
      expect(await kernel.orchestrator.waitForIdle(2_000)).toBe(true);
      expect(steerableRt.turns).toHaveLength(1);

      // 2. Non-steerable runtime reports canSteer: false, rejects steer with 409, then dispatches normally!
      await kernel.orchestrator.sendMessage({
        orgId: orgA.id,
        conversationType: "channel",
        conversationId: chPlain.id,
        senderId: alice.id,
        body: "plain-1",
      });
      const pTurn1 = await plainRt.waitForTurn(0);
      await kernel.orchestrator.sendMessage({
        orgId: orgA.id,
        conversationType: "channel",
        conversationId: chPlain.id,
        senderId: alice.id,
        body: "plain-2",
      });
      const pQueue = kernel.orchestrator.listQueuedPrompts("channel", chPlain.id);
      expect(pQueue).toHaveLength(1);
      expect(pQueue[0]?.canSteer).toBe(false);

      const plainSteerRes = await kernel.httpApp.request(
        `/api/core/conversations/channel/${chPlain.id}/queue/${pQueue[0]?.queueId}/steer`,
        { method: "POST", headers: authHdr(aliceToken) },
      );
      expect(plainSteerRes.status).toBe(409);

      pTurn1.resolveTurn("completed", "done-plain-1");
      const pTurn2 = await plainRt.waitForTurn(1);
      expect(pTurn2.prompt).toBe("plain-2");
      pTurn2.resolveTurn("completed", "done-plain-2");
      expect(await kernel.orchestrator.waitForIdle(2_000)).toBe(true);

      u1();
      u2();
    } finally {
      await kernel.shutdown();
      rmSync(wsDir, { recursive: true, force: true });
    }
  });

  test("handles steer concurrency races (double steer, delete mid-steer, run finish mid-steer success/failure), multi-agent delete message safety, and run.failed queue clearing", async () => {
    const wsDir = mkdtempSync(join(tmpdir(), "agentx-steer-race-"));
    const kernel = createKernel({ dbPath: ":memory:", setupToken: "tok-race" });
    const rtA = createControlledRuntime("rtA", { supportsSteer: true });
    const rtB = createControlledRuntime("rtB", { supportsSteer: true });

    kernel.engine.register(
      definePlugin({
        manifest: {
          id: "@agentx/test-steer-race",
          name: "Test Steer Race",
          version: "1.0.0",
          inject: { required: ["runtimes"], optional: [] },
          permissions: ["runtime:register"],
          contributes: { runtimes: ["rtA", "rtB"] },
        },
        async setup(ctx) {
          const runtimes = ctx.service("runtimes");
          await ctx.effect(() => runtimes.register(rtA.provider));
          await ctx.effect(() => runtimes.register(rtB.provider));
        },
      }),
    );

    try {
      await kernel.start();
      const { user, org, token } = await kernel.auth.setupAdmin({
        setupToken: "tok-race",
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
      const chSingle = kernel.chat.createChannel({
        orgId: org.id,
        projectId: prj.id,
        type: "text",
        name: "single",
      });
      const chMulti = kernel.chat.createChannel({
        orgId: org.id,
        projectId: prj.id,
        type: "text",
        name: "multi",
      });
      const botA = kernel.chat.createAgent({
        orgId: org.id,
        kind: "rtA",
        name: "BotA",
        handle: "bota",
        configWorkspaceId: ws.id,
      });
      const botB = kernel.chat.createAgent({
        orgId: org.id,
        kind: "rtB",
        name: "BotB",
        handle: "botb",
        configWorkspaceId: ws.id,
      });
      kernel.chat.setConversationMembers("channel", chSingle.id, [{ agentId: botA.id }]);
      kernel.chat.setConversationMembers("channel", chMulti.id, [
        { agentId: botA.id },
        { agentId: botB.id },
      ]);

      const authHdr = { authorization: `Bearer ${token}`, "content-type": "application/json" };

      // 1. Mid-steer race: turn1 running, queue=[itemA, itemB].
      //    Start steer(itemA) which blocks -> concurrent steer(itemA) & delete(itemA) MUST fail with 409!
      //    While steer(itemA) is in flight, turn1 completes -> itemB MUST NOT jump ahead of itemA!
      //    Then steer(itemA) fails -> itemA MUST be dispatched next (not stranded!), followed by itemB!
      await kernel.orchestrator.sendMessage({
        orgId: org.id,
        conversationType: "channel",
        conversationId: chSingle.id,
        senderId: user.id,
        body: "t1",
      });
      const t1 = await rtA.waitForTurn(0);

      let rejectSteer!: (err: Error) => void;
      let steerEntered!: () => void;
      const steerEnteredP = new Promise<void>((r) => {
        steerEntered = r;
      });
      t1.setSteerGate(
        () =>
          new Promise<void>((_res, rej) => {
            rejectSteer = rej;
            steerEntered();
          }),
      );

      await kernel.orchestrator.sendMessage({
        orgId: org.id,
        conversationType: "channel",
        conversationId: chSingle.id,
        senderId: user.id,
        body: "itemA",
      });
      await kernel.orchestrator.sendMessage({
        orgId: org.id,
        conversationType: "channel",
        conversationId: chSingle.id,
        senderId: user.id,
        body: "itemB",
      });

      const queued = kernel.orchestrator.listQueuedPrompts("channel", chSingle.id);
      expect(queued.map((q) => q.body)).toEqual(["itemA", "itemB"]);
      const itemAId = queued[0]?.queueId ?? "";

      const steerPromise = kernel.orchestrator.steerQueuedPrompt("channel", chSingle.id, itemAId);
      await steerEnteredP;

      // Concurrent double-steer and delete while steering MUST fail with 409
      const dupSteer = await kernel.httpApp.request(
        `/api/core/conversations/channel/${chSingle.id}/queue/${itemAId}/steer`,
        { method: "POST", headers: authHdr },
      );
      expect(dupSteer.status).toBe(409);
      const midDelete = await kernel.httpApp.request(
        `/api/core/conversations/channel/${chSingle.id}/queue/${itemAId}`,
        { method: "DELETE", headers: authHdr },
      );
      expect(midDelete.status).toBe(409);

      // Active run finishes while itemA is mid-steer -> itemB must NOT jump ahead!
      t1.resolveTurn("completed", "t1-done");
      await Bun.sleep(30);
      expect(rtA.turns).toHaveLength(1);

      // Now steer fails -> itemA unmarks and runs next cleanly, then itemB!
      rejectSteer(new Error("turn already ended"));
      await expect(steerPromise).rejects.toThrow("turn already ended");

      const t2 = await rtA.waitForTurn(1);
      expect(t2.prompt).toBe("itemA");
      t2.resolveTurn("completed", "itemA-done");

      const t3 = await rtA.waitForTurn(2);
      expect(t3.prompt).toBe("itemB");
      t3.resolveTurn("completed", "itemB-done");
      expect(await kernel.orchestrator.waitForIdle(2_000)).toBe(true);

      // 2. Delete queued prompt: single-agent deletes orphaned user message & emits message.deleted
      const deletedMsgIds: string[] = [];
      const uDel = kernel.engine.events.subscribe("message.deleted", "test-del", (p) => {
        deletedMsgIds.push((p as { messageId: string }).messageId);
      });

      await kernel.orchestrator.sendMessage({
        orgId: org.id,
        conversationType: "channel",
        conversationId: chSingle.id,
        senderId: user.id,
        body: "t4",
      });
      const t4 = await rtA.waitForTurn(3);
      const qMsg = await kernel.orchestrator.sendMessage({
        orgId: org.id,
        conversationType: "channel",
        conversationId: chSingle.id,
        senderId: user.id,
        body: "cancel-me",
      });
      const q4 = kernel.orchestrator.listQueuedPrompts("channel", chSingle.id);
      expect(q4).toHaveLength(1);

      const delRes = await kernel.httpApp.request(
        `/api/core/conversations/channel/${chSingle.id}/queue/${q4[0]?.queueId}`,
        { method: "DELETE", headers: authHdr },
      );
      expect(delRes.status).toBe(200);
      expect(kernel.orchestrator.listQueuedPrompts("channel", chSingle.id)).toHaveLength(0);
      expect(deletedMsgIds).toContain(qMsg.id);
      expect(kernel.chat.listMessages("channel", chSingle.id).some((m) => m.id === qMsg.id)).toBe(
        false,
      );

      // 3. Active run FAILS -> clears remaining queued prompts with status="canceled" (does NOT dispatch them!)
      const removedEvents: Array<{ queueId: string; status: string }> = [];
      const uRem = kernel.engine.events.subscribe("queue.removed", "test-fail-q", (p) => {
        removedEvents.push(p as { queueId: string; status: string });
      });
      await kernel.orchestrator.sendMessage({
        orgId: org.id,
        conversationType: "channel",
        conversationId: chSingle.id,
        senderId: user.id,
        body: "should-clear-on-fail",
      });
      const qFail = kernel.orchestrator.listQueuedPrompts("channel", chSingle.id);
      expect(qFail).toHaveLength(1);
      t4.resolveTurn("failed", "boom");
      expect(await kernel.orchestrator.waitForIdle(2_000)).toBe(true);
      expect(kernel.orchestrator.listQueuedPrompts("channel", chSingle.id)).toHaveLength(0);
      expect(
        removedEvents.some((e) => e.queueId === qFail[0]?.queueId && e.status === "canceled"),
      ).toBe(true);
      expect(rtA.turns).toHaveLength(4);

      // 4. Multi-agent shared message safety: botA busy, botB busy -> send shared message -> delete botA's queue entry
      //    MUST NOT delete the shared message while botB still holds it!
      await kernel.orchestrator.sendMessage({
        orgId: org.id,
        conversationType: "channel",
        conversationId: chMulti.id,
        senderId: user.id,
        body: "multi-start",
      });
      const mA1 = await rtA.waitForTurn(4);
      const mB1 = await rtB.waitForTurn(0);

      const sharedMsg = await kernel.orchestrator.sendMessage({
        orgId: org.id,
        conversationType: "channel",
        conversationId: chMulti.id,
        senderId: user.id,
        body: "shared-queued",
      });
      const multiQueue = kernel.orchestrator.listQueuedPrompts("channel", chMulti.id);
      expect(multiQueue).toHaveLength(2);
      const botAQueueItem = multiQueue.find((q) => q.agentId === botA.id);
      expect(botAQueueItem).toBeDefined();

      await kernel.orchestrator.deleteQueuedPrompt(
        "channel",
        chMulti.id,
        botAQueueItem?.queueId ?? "",
      );
      // Shared message MUST still exist in DB because botB still has it queued!
      expect(
        kernel.chat.listMessages("channel", chMulti.id).some((m) => m.id === sharedMsg.id),
      ).toBe(true);
      expect(deletedMsgIds).not.toContain(sharedMsg.id);

      mA1.resolveTurn("completed", "mA1-done");
      mB1.resolveTurn("completed", "mB1-done");
      const mB2 = await rtB.waitForTurn(1);
      expect(mB2.prompt).toBe("shared-queued");
      mB2.resolveTurn("completed", "mB2-done");
      expect(await kernel.orchestrator.waitForIdle(2_000)).toBe(true);

      // 5. Steer SUCCEEDS right after active run finishes -> remaining itemB dispatches cleanly (NOT stranded!)
      await kernel.orchestrator.sendMessage({
        orgId: org.id,
        conversationType: "channel",
        conversationId: chSingle.id,
        senderId: user.id,
        body: "t5",
      });
      const t5 = await rtA.waitForTurn(5);
      let resolveSteerLate!: () => void;
      let lateSteerEntered!: () => void;
      const lateSteerEnteredP = new Promise<void>((r) => {
        lateSteerEntered = r;
      });
      t5.setSteerGate(
        () =>
          new Promise<void>((res) => {
            resolveSteerLate = res;
            lateSteerEntered();
          }),
      );
      await kernel.orchestrator.sendMessage({
        orgId: org.id,
        conversationType: "channel",
        conversationId: chSingle.id,
        senderId: user.id,
        body: "steered-late",
      });
      await kernel.orchestrator.sendMessage({
        orgId: org.id,
        conversationType: "channel",
        conversationId: chSingle.id,
        senderId: user.id,
        body: "after-late-steer",
      });
      const q5 = kernel.orchestrator.listQueuedPrompts("channel", chSingle.id);
      const lateSteerP = kernel.orchestrator.steerQueuedPrompt(
        "channel",
        chSingle.id,
        q5[0]?.queueId ?? "",
      );
      await lateSteerEnteredP;
      t5.resolveTurn("completed", "t5-done");
      await Bun.sleep(25);
      expect(rtA.turns).toHaveLength(6); // after-late-steer did NOT jump ahead!
      resolveSteerLate();
      await lateSteerP;
      const t6 = await rtA.waitForTurn(6);
      expect(t6.prompt).toBe("after-late-steer");
      t6.resolveTurn("completed", "t6-done");
      expect(await kernel.orchestrator.waitForIdle(2_000)).toBe(true);

      uDel();
      uRem();
    } finally {
      await kernel.shutdown();
      rmSync(wsDir, { recursive: true, force: true });
    }
  });

  test("M2 Batch 3a R1 fixes: new message cannot jump ahead of in-flight steer, single cancel only cancels existing run, steered shared message is preserved on delete, hanging steer unblocks without re-execution, and canSteer ready broadcasts", async () => {
    const wsDir = mkdtempSync(join(tmpdir(), "agentx-steer-r1-"));
    const kernel = createKernel({
      dbPath: ":memory:",
      setupToken: "tok-r1",
      steerTimeoutMs: 250,
      steerGraceAfterRunEndMs: 80,
    });
    const rtA = createControlledRuntime("rtA", { supportsSteer: true });
    const rtB = createControlledRuntime("rtB", { supportsSteer: true });
    const rtSlow = createControlledRuntime("rtSlow", {
      supportsSteer: true,
      initialSteerable: false,
    });

    kernel.engine.register(
      definePlugin({
        manifest: {
          id: "@agentx/test-steer-r1",
          name: "Test Steer R1",
          version: "1.0.0",
          inject: { required: ["runtimes"], optional: [] },
          permissions: ["runtime:register"],
          contributes: { runtimes: ["rtA", "rtB", "rtSlow"] },
        },
        async setup(ctx) {
          const runtimes = ctx.service("runtimes");
          await ctx.effect(() => runtimes.register(rtA.provider));
          await ctx.effect(() => runtimes.register(rtB.provider));
          await ctx.effect(() => runtimes.register(rtSlow.provider));
        },
      }),
    );

    try {
      await kernel.start();
      const { user, org, token } = await kernel.auth.setupAdmin({
        setupToken: "tok-r1",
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
      const chFifo = kernel.chat.createChannel({
        orgId: org.id,
        projectId: prj.id,
        type: "text",
        name: "fifo",
      });
      const chCancel = kernel.chat.createChannel({
        orgId: org.id,
        projectId: prj.id,
        type: "text",
        name: "cancel",
      });
      const chShared = kernel.chat.createChannel({
        orgId: org.id,
        projectId: prj.id,
        type: "text",
        name: "shared",
      });
      const chHang = kernel.chat.createChannel({
        orgId: org.id,
        projectId: prj.id,
        type: "text",
        name: "hang",
      });
      const chReady = kernel.chat.createChannel({
        orgId: org.id,
        projectId: prj.id,
        type: "text",
        name: "ready",
      });

      const botA = kernel.chat.createAgent({
        orgId: org.id,
        kind: "rtA",
        name: "BotA",
        handle: "bota",
        configWorkspaceId: ws.id,
      });
      const botB = kernel.chat.createAgent({
        orgId: org.id,
        kind: "rtB",
        name: "BotB",
        handle: "botb",
        configWorkspaceId: ws.id,
      });
      const botSlow = kernel.chat.createAgent({
        orgId: org.id,
        kind: "rtSlow",
        name: "BotSlow",
        handle: "botslow",
        configWorkspaceId: ws.id,
      });
      kernel.chat.setConversationMembers("channel", chFifo.id, [{ agentId: botA.id }]);
      kernel.chat.setConversationMembers("channel", chCancel.id, [{ agentId: botA.id }]);
      kernel.chat.setConversationMembers("channel", chShared.id, [
        { agentId: botA.id },
        { agentId: botB.id },
      ]);
      kernel.chat.setConversationMembers("channel", chHang.id, [{ agentId: botA.id }]);
      kernel.chat.setConversationMembers("channel", chReady.id, [{ agentId: botSlow.id }]);

      const authHdr = { authorization: `Bearer ${token}`, "content-type": "application/json" };

      // 1. P1 #1: New message C arriving while A is mid-steer after base completes MUST NOT jump ahead; waitForIdle MUST be false!
      const executedFifo: string[] = [];
      await kernel.orchestrator.sendMessage({
        orgId: org.id,
        conversationType: "channel",
        conversationId: chFifo.id,
        senderId: user.id,
        body: "base",
      });
      const baseTurn = await rtA.waitForTurn(0);
      executedFifo.push(baseTurn.prompt);

      let rejectSteerA!: (err: Error) => void;
      let steerAEntered!: () => void;
      const steerAEnteredP = new Promise<void>((r) => {
        steerAEntered = r;
      });
      baseTurn.setSteerGate(
        () =>
          new Promise<void>((_res, rej) => {
            rejectSteerA = rej;
            steerAEntered();
          }),
      );

      await kernel.orchestrator.sendMessage({
        orgId: org.id,
        conversationType: "channel",
        conversationId: chFifo.id,
        senderId: user.id,
        body: "A",
      });
      await kernel.orchestrator.sendMessage({
        orgId: org.id,
        conversationType: "channel",
        conversationId: chFifo.id,
        senderId: user.id,
        body: "B",
      });
      const fifoQ = kernel.orchestrator.listQueuedPrompts("channel", chFifo.id);
      const steerAP = kernel.orchestrator.steerQueuedPrompt(
        "channel",
        chFifo.id,
        fifoQ[0]?.queueId ?? "",
      );
      await steerAEnteredP;
      const url = `/api/core/messages/${fifoQ[0]?.messageId}`;
      const edit = await kernel.httpApp.request(url, {
        method: "PATCH",
        headers: authHdr,
        body: JSON.stringify({ body: "changed" }),
      });
      expect(edit.status).toBe(409);
      expect(
        (await kernel.httpApp.request(url, { method: "DELETE", headers: authHdr })).status,
      ).toBe(409);
      expect(kernel.chat.getMessage(fifoQ[0]?.messageId ?? "")?.body).toBe("A");

      // base completes while steer(A) is still pending
      baseTurn.resolveTurn("completed", "base-done");
      await Bun.sleep(15);

      // New message C arrives -> MUST enqueue behind [A, B], NOT start immediately!
      await kernel.orchestrator.sendMessage({
        orgId: org.id,
        conversationType: "channel",
        conversationId: chFifo.id,
        senderId: user.id,
        body: "C",
      });
      expect(await kernel.orchestrator.waitForIdle(20)).toBe(false);
      expect(rtA.turns).toHaveLength(1);

      // Now steer(A) fails explicitly -> order MUST be base -> A -> B -> C!
      rejectSteerA(new Error("turn already completed"));
      await expect(steerAP).rejects.toThrow("turn already completed");

      for (let idx = 1; idx <= 3; idx++) {
        const t = await rtA.waitForTurn(idx);
        executedFifo.push(t.prompt);
        t.resolveTurn("completed", `${t.prompt}-done`);
      }
      expect(await kernel.orchestrator.waitForIdle(2_000)).toBe(true);
      expect(executedFifo).toEqual(["base", "A", "B", "C"]);

      // 2. P1 #2: Single cancelRun() with delayed interrupt() MUST ONLY cancel base (canceled=1), leaving second & third running!
      const startIdx = rtA.turns.length;
      await kernel.orchestrator.sendMessage({
        orgId: org.id,
        conversationType: "channel",
        conversationId: chCancel.id,
        senderId: user.id,
        body: "cancel-base",
      });
      const cBase = await rtA.waitForTurn(startIdx);
      cBase.setInterruptDelayMs(120);

      await kernel.orchestrator.sendMessage({
        orgId: org.id,
        conversationType: "channel",
        conversationId: chCancel.id,
        senderId: user.id,
        body: "cancel-second",
      });
      await kernel.orchestrator.sendMessage({
        orgId: org.id,
        conversationType: "channel",
        conversationId: chCancel.id,
        senderId: user.id,
        body: "cancel-third",
      });

      const cancelRes = await kernel.httpApp.request(
        `/api/core/conversations/channel/${chCancel.id}/cancel`,
        { method: "POST", headers: authHdr, body: JSON.stringify({}) },
      );
      expect(cancelRes.status).toBe(200);
      expect((await cancelRes.json()) as { canceled: number }).toEqual({ canceled: 1 });

      const cSecond = await rtA.waitForTurn(startIdx + 1);
      expect(cSecond.prompt).toBe("cancel-second");
      cSecond.resolveTurn("completed", "second-ok");

      const cThird = await rtA.waitForTurn(startIdx + 2);
      expect(cThird.prompt).toBe("cancel-third");
      cThird.resolveTurn("completed", "third-ok");
      expect(await kernel.orchestrator.waitForIdle(2_000)).toBe(true);

      // 3. P1 #3: Multi-agent Steer(A, PIVOT) + A finishes + Remove(B, PIVOT) MUST preserve PIVOT in DB!
      const sStartA = rtA.turns.length;
      await kernel.orchestrator.sendMessage({
        orgId: org.id,
        conversationType: "channel",
        conversationId: chShared.id,
        senderId: user.id,
        body: "multi-base",
      });
      const shA = await rtA.waitForTurn(sStartA);
      const shB = await rtB.waitForTurn(0);

      const pivotMsg = await kernel.orchestrator.sendMessage({
        orgId: org.id,
        conversationType: "channel",
        conversationId: chShared.id,
        senderId: user.id,
        body: "PIVOT",
      });
      const sharedQ = kernel.orchestrator.listQueuedPrompts("channel", chShared.id);
      const qA = sharedQ.find((q) => q.agentId === botA.id);
      const qB = sharedQ.find((q) => q.agentId === botB.id);
      expect(qA).toBeDefined();
      expect(qB).toBeDefined();

      // Steer A and complete A BEFORE deleting B's queued entry!
      await kernel.orchestrator.steerQueuedPrompt("channel", chShared.id, qA?.queueId ?? "");
      expect(shA.steered).toEqual(["PIVOT"]);
      shA.resolveTurn("completed", "reply-to-pivot");
      await Bun.sleep(20);

      await kernel.orchestrator.deleteQueuedPrompt("channel", chShared.id, qB?.queueId ?? "");
      shB.resolveTurn("completed", "done:multi-base");
      expect(await kernel.orchestrator.waitForIdle(2_000)).toBe(true);

      // PIVOT MUST still exist in SQLite!
      expect(
        kernel.chat.listMessages("channel", chShared.id).some((m) => m.id === pivotMsg.id),
      ).toBe(true);

      // 4. P1 #4: Unresponsive steer RPC after run completes -> aborts after grace, NEVER re-executes NO_ACK, dispatches next-item!
      const hStart = rtA.turns.length;
      await kernel.orchestrator.sendMessage({
        orgId: org.id,
        conversationType: "channel",
        conversationId: chHang.id,
        senderId: user.id,
        body: "hang-base",
      });
      const hBase = await rtA.waitForTurn(hStart);
      let sawAbortSignal = false;
      hBase.setSteerGate(
        (_input, sig) =>
          new Promise<void>((_res, rej) => {
            sig?.addEventListener(
              "abort",
              () => {
                sawAbortSignal = true;
                rej(sig.reason instanceof Error ? sig.reason : new Error("steer aborted"));
              },
              { once: true },
            );
          }),
      );

      const noAckMsg = await kernel.orchestrator.sendMessage({
        orgId: org.id,
        conversationType: "channel",
        conversationId: chHang.id,
        senderId: user.id,
        body: "NO_ACK",
      });
      await kernel.orchestrator.sendMessage({
        orgId: org.id,
        conversationType: "channel",
        conversationId: chHang.id,
        senderId: user.id,
        body: "next-item",
      });
      const hangQ = kernel.orchestrator.listQueuedPrompts("channel", chHang.id);
      const hangSteerP = kernel.orchestrator.steerQueuedPrompt(
        "channel",
        chHang.id,
        hangQ[0]?.queueId ?? "",
      );
      await Bun.sleep(15);
      hBase.resolveTurn("completed", "hang-base-done");

      await expect(hangSteerP).rejects.toThrow();
      expect(sawAbortSignal).toBe(true);

      // Next dispatched turn MUST be "next-item" (NO_ACK must NOT be re-executed!)
      const hNext = await rtA.waitForTurn(hStart + 1);
      expect(hNext.prompt).toBe("next-item");
      hNext.resolveTurn("completed", "next-item-done");
      expect(await kernel.orchestrator.waitForIdle(2_000)).toBe(true);
      expect(kernel.orchestrator.listQueuedPrompts("channel", chHang.id)).toEqual([]);
      // NO_ACK message preserved in DB since delivery was uncertain!
      expect(kernel.chat.listMessages("channel", chHang.id).some((m) => m.id === noAckMsg.id)).toBe(
        true,
      );

      // 5. P2: Runtime starts not steerable -> queue.added(canSteer=false) -> becomes steerable on delta -> emits queue.added(canSteer=true)!
      const readyEvents: Array<{ queueId: string; canSteer: boolean }> = [];
      const uReady = kernel.engine.events.subscribe("queue.added", "test-ready", (p) => {
        const rec = p as { conversationId?: string; queueId: string; canSteer: boolean };
        if (rec.conversationId === chReady.id) {
          readyEvents.push({ queueId: rec.queueId, canSteer: rec.canSteer });
        }
      });

      await kernel.orchestrator.sendMessage({
        orgId: org.id,
        conversationType: "channel",
        conversationId: chReady.id,
        senderId: user.id,
        body: "slow-init-1",
      });
      const slowTurn = await rtSlow.waitForTurn(0);
      await kernel.orchestrator.sendMessage({
        orgId: org.id,
        conversationType: "channel",
        conversationId: chReady.id,
        senderId: user.id,
        body: "queued-during-init",
      });
      expect(readyEvents).toHaveLength(1);
      expect(readyEvents[0]?.canSteer).toBe(false);

      // Runtime becomes steerable and emits first real output delta
      slowTurn.setSteerable(true);
      slowTurn.emitDelta("now-ready");
      await Bun.sleep(20);
      expect(readyEvents.some((e) => e.canSteer === true)).toBe(true);
      slowTurn.resolveTurn("completed", "slow-1-done");
      const slowTurn2 = await rtSlow.waitForTurn(1);
      slowTurn2.resolveTurn("completed", "slow-2-done");
      expect(await kernel.orchestrator.waitForIdle(2_000)).toBe(true);
      uReady();
    } finally {
      await kernel.shutdown();
      rmSync(wsDir, { recursive: true, force: true });
    }
  });

  test("M2 Batch 3a R2 fixes: uncooperative steer runtime escapes bounded timeout, delivered sibling survives >10k deliveries, and cross-turn steer_ready re-broadcasts", async () => {
    const wsDir = mkdtempSync(join(tmpdir(), "agentx-steer-r2-ws-"));
    const rtA = createControlledRuntime("rtA", { supportsSteer: true, initialSteerable: true });
    const rtB = createControlledRuntime("rtB", { supportsSteer: true, initialSteerable: true });
    const rtSlow = createControlledRuntime("rtSlow", {
      supportsSteer: true,
      initialSteerable: false,
    });
    const kernel = createKernel({
      dbPath: ":memory:",
      setupToken: "tok-steer-r2",
      steerTimeoutMs: 100,
      steerGraceAfterRunEndMs: 60,
    });
    kernel.runtimes.register(rtA.provider);
    kernel.runtimes.register(rtB.provider);
    kernel.runtimes.register(rtSlow.provider);

    try {
      await kernel.start();
      const { user, org, token } = await kernel.auth.setupAdmin({
        setupToken: "tok-steer-r2",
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
      const botA = kernel.chat.createAgent({
        orgId: org.id,
        kind: "rtA",
        name: "BotA",
        handle: "bota",
        configWorkspaceId: ws.id,
      });
      const botB = kernel.chat.createAgent({
        orgId: org.id,
        kind: "rtB",
        name: "BotB",
        handle: "botb",
        configWorkspaceId: ws.id,
      });
      const botSlow = kernel.chat.createAgent({
        orgId: org.id,
        kind: "rtSlow",
        name: "BotSlow",
        handle: "botslow",
        configWorkspaceId: ws.id,
      });
      const authHdr = { authorization: `Bearer ${token}`, "content-type": "application/json" };

      // 1. P2 #1: Uncooperative runtime ignoring AbortSignal during steer() MUST still unblock in bounded time (HTTP 504),
      // isolate old run, preserve message without re-execution, dispatch NEXT, and ignore late resolve!
      const chUncoop = kernel.chat.createChannel({
        orgId: org.id,
        projectId: prj.id,
        type: "text",
        name: "uncoop",
      });
      kernel.chat.setConversationMembers("channel", chUncoop.id, [{ agentId: botA.id }]);

      await kernel.orchestrator.sendMessage({
        orgId: org.id,
        conversationType: "channel",
        conversationId: chUncoop.id,
        senderId: user.id,
        body: "uncoop-base",
      });
      const baseTurn = await rtA.waitForTurn(0);
      let releaseLateSteer!: () => void;
      let sawSignalAborted = false;
      baseTurn.setSteerGate(
        (_input, signal) =>
          new Promise<void>((resolve) => {
            signal?.addEventListener("abort", () => {
              sawSignalAborted = true;
            });
            // Intentionally ignore signal to simulate an uncooperative third-party runtime!
            releaseLateSteer = resolve;
          }),
      );
      const uncoopMsg = await kernel.orchestrator.sendMessage({
        orgId: org.id,
        conversationType: "channel",
        conversationId: chUncoop.id,
        senderId: user.id,
        body: "UNCOOP_STEER",
      });
      await kernel.orchestrator.sendMessage({
        orgId: org.id,
        conversationType: "channel",
        conversationId: chUncoop.id,
        senderId: user.id,
        body: "UNCOOP_NEXT",
      });
      const uq = kernel.orchestrator.listQueuedPrompts("channel", chUncoop.id);
      const t0 = Date.now();
      const resUncoop = await kernel.httpApp.request(
        `/api/core/conversations/channel/${chUncoop.id}/queue/${uq[0]?.queueId}/steer`,
        { method: "POST", headers: authHdr },
      );
      const elapsed = Date.now() - t0;
      expect(resUncoop.status).toBe(504);
      expect(sawSignalAborted).toBe(true);
      expect(elapsed).toBeLessThan(800);

      // Next dispatched turn MUST be UNCOOP_NEXT (NOT UNCOOP_STEER), even though old run died due to steer recovery!
      const nextTurn = await rtA.waitForTurn(1);
      expect(nextTurn.prompt).toBe("UNCOOP_NEXT");
      // Late resolution of old uncooperative steer promise MUST NOT corrupt anything.
      releaseLateSteer();
      await Bun.sleep(15);
      nextTurn.resolveTurn("completed", "uncoop-next-done");
      expect(await kernel.orchestrator.waitForIdle(2_000)).toBe(true);
      expect(
        kernel.chat.listMessages("channel", chUncoop.id).some((m) => m.id === uncoopMsg.id),
      ).toBe(true);

      // 2. P2 #2: Sibling delivered-message protection MUST NOT evict after >10,000 other deliveries!
      const { PromptQueueManager } = await import("../src/services/orchestrator-queue.ts");
      const qm = new PromptQueueManager(kernel.engine);
      const chEvict = kernel.chat.createChannel({
        orgId: org.id,
        projectId: prj.id,
        type: "text",
        name: "evict",
      });
      kernel.chat.setConversationMembers("channel", chEvict.id, [
        { agentId: botA.id },
        { agentId: botB.id },
      ]);
      const resolvedMembers = kernel.chat.resolveConversationMembers("channel", chEvict.id);
      const pivotMsg = kernel.chat.createMessage({
        orgId: org.id,
        conversationType: "channel",
        conversationId: chEvict.id,
        senderType: "user",
        senderId: user.id,
        body: "PIVOT_SURVIVES_10K",
      });
      const mA = resolvedMembers[0];
      const mB = resolvedMembers[1];
      if (!mA || !mB) throw new Error("missing members");
      const itemA = qm.enqueue(`channel:${chEvict.id}:${mA.agent.id}`, pivotMsg, mA, true);
      const itemB = qm.enqueue(`channel:${chEvict.id}:${mB.agent.id}`, pivotMsg, mB, true);
      qm.beginSteer("channel", chEvict.id, itemA.queueId);
      qm.recordDeliveredMessage(pivotMsg.id);
      qm.completeSteer(itemA.queueId);
      // Simulate 10,500 unrelated message deliveries while itemB is still waiting in queue!
      for (let i = 0; i < 10_500; i++) {
        qm.recordDeliveredMessage(`msg_other_${i}`);
      }
      const removedB = qm.deleteById("channel", chEvict.id, itemB.queueId);
      expect(removedB.deliveredBySibling || qm.isMessageDelivered(pivotMsg.id)).toBe(true);

      // Also verify live Kernel case where Agent A is IDLE (starts immediately) while Agent B is BUSY (queues):
      // deleting Agent B's queued item MUST preserve the shared message in SQLite!
      await kernel.orchestrator.sendMessage({
        orgId: org.id,
        conversationType: "channel",
        conversationId: chEvict.id,
        senderId: user.id,
        body: "@botb busy-b",
      });
      const bBusy = await rtB.waitForTurn(0);
      const sharedDirect = await kernel.orchestrator.sendMessage({
        orgId: org.id,
        conversationType: "channel",
        conversationId: chEvict.id,
        senderId: user.id,
        body: "SHARED_DIRECT_A_QUEUED_B",
      });
      const aDirect = await rtA.waitForTurn(2);
      aDirect.resolveTurn("completed", "a-direct-done");
      await Bun.sleep(15);
      const evictQ = kernel.orchestrator.listQueuedPrompts("channel", chEvict.id);
      expect(evictQ).toHaveLength(1);
      const delShared = await kernel.httpApp.request(
        `/api/core/conversations/channel/${chEvict.id}/queue/${evictQ[0]?.queueId}`,
        { method: "DELETE", headers: authHdr },
      );
      expect(delShared.status).toBe(200);
      expect(
        kernel.chat.listMessages("channel", chEvict.id).some((m) => m.id === sharedDirect.id),
      ).toBe(true);
      bBusy.resolveTurn("completed", "b-busy-done");
      expect(await kernel.orchestrator.waitForIdle(2_000)).toBe(true);

      // 3. P2 #3: Cross-turn canSteer re-broadcast + immediate steer_ready before any delta!
      const chCross = kernel.chat.createChannel({
        orgId: org.id,
        projectId: prj.id,
        type: "text",
        name: "cross-ready",
      });
      kernel.chat.setConversationMembers("channel", chCross.id, [{ agentId: botSlow.id }]);

      const crossEvents: Array<{ queueId: string; body: string; canSteer: boolean }> = [];
      const uCross = kernel.engine.events.subscribe("queue.added", "test-cross-ready", (p) => {
        const rec = p as {
          conversationId?: string;
          queueId: string;
          body: string;
          canSteer: boolean;
        };
        if (rec.conversationId === chCross.id) {
          crossEvents.push({ queueId: rec.queueId, body: rec.body, canSteer: rec.canSteer });
        }
      });

      await kernel.orchestrator.sendMessage({
        orgId: org.id,
        conversationType: "channel",
        conversationId: chCross.id,
        senderId: user.id,
        body: "run1",
      });
      const slow1 = await rtSlow.waitForTurn(0);
      await kernel.orchestrator.sendMessage({
        orgId: org.id,
        conversationType: "channel",
        conversationId: chCross.id,
        senderId: user.id,
        body: "second",
      });
      await kernel.orchestrator.sendMessage({
        orgId: org.id,
        conversationType: "channel",
        conversationId: chCross.id,
        senderId: user.id,
        body: "third",
      });

      // Run 1 becomes steerable via steer_ready (NO delta needed!)
      slow1.setSteerable(true);
      slow1.emitSteerReady();
      await Bun.sleep(20);
      const thirdTrueRun1 = crossEvents.filter((e) => e.body === "third" && e.canSteer).length;
      expect(thirdTrueRun1).toBe(1);

      // Cancel Run 1 -> Run 2 ("second") starts with initialSteerable = false!
      const cancelR = await kernel.orchestrator.cancelRun("channel", chCross.id);
      expect(cancelR).toBe(1);
      const slow2 = await rtSlow.waitForTurn(1);
      expect(slow2.prompt).toBe("second");
      // Snapshot during Run 2 startup sees third.canSteer === false
      const midSnap = kernel.orchestrator.listQueuedPrompts("channel", chCross.id);
      expect(midSnap).toHaveLength(1);
      expect(midSnap[0]?.body).toBe("third");
      expect(midSnap[0]?.canSteer).toBe(false);

      // Run 2 becomes steerable via steer_ready (before any delta!) -> MUST re-broadcast queue.added(canSteer: true) for third!
      slow2.setSteerable(true);
      slow2.emitSteerReady();
      await Bun.sleep(20);
      const thirdTrueAfterRun2 = crossEvents.filter((e) => e.body === "third" && e.canSteer).length;
      expect(thirdTrueAfterRun2).toBe(2);

      slow2.resolveTurn("completed", "second-done");
      const slow3 = await rtSlow.waitForTurn(2);
      slow3.resolveTurn("completed", "third-done");
      expect(await kernel.orchestrator.waitForIdle(2_000)).toBe(true);
      uCross();

      // 4. P2 (R3): Steer resolving inside post-abort grace window MUST be treated as uncertain (504 + recycle/cancel)
      // instead of succeeding with recycledForSteerRecovery=true and corrupting later ordinary run.failed!
      // Also verify control: normal steer success followed by ordinary run.failed still clears NEXT.
      const chGrace = kernel.chat.createChannel({
        orgId: org.id,
        projectId: prj.id,
        type: "text",
        name: "grace-resolve",
      });
      kernel.chat.setConversationMembers("channel", chGrace.id, [{ agentId: botA.id }]);

      const graceEvents: string[] = [];
      const uGraceF = kernel.engine.events.subscribe("run.failed", "r3-grace-f", (p) => {
        if ((p as { conversationId?: string }).conversationId === chGrace.id) {
          graceEvents.push("run.failed");
        }
      });
      const uGraceC = kernel.engine.events.subscribe("run.canceled", "r3-grace-c", (p) => {
        if ((p as { conversationId?: string }).conversationId === chGrace.id) {
          graceEvents.push("run.canceled");
        }
      });

      const rtAStart = rtA.turns.length;
      await kernel.orchestrator.sendMessage({
        orgId: org.id,
        conversationType: "channel",
        conversationId: chGrace.id,
        senderId: user.id,
        body: "grace-base",
      });
      const graceBase = await rtA.waitForTurn(rtAStart);
      graceBase.setSteerGate(
        (_input, signal) =>
          new Promise<void>((resolve) => {
            signal?.addEventListener(
              "abort",
              () => {
                // Resolves 20ms AFTER hard timeout abort (inside settleGraceMs window!)
                setTimeout(resolve, 20);
              },
              { once: true },
            );
          }),
      );
      await kernel.orchestrator.sendMessage({
        orgId: org.id,
        conversationType: "channel",
        conversationId: chGrace.id,
        senderId: user.id,
        body: "GRACE_STEER",
      });
      await kernel.orchestrator.sendMessage({
        orgId: org.id,
        conversationType: "channel",
        conversationId: chGrace.id,
        senderId: user.id,
        body: "GRACE_NEXT",
      });
      const gq = kernel.orchestrator.listQueuedPrompts("channel", chGrace.id);
      const resGrace = await kernel.httpApp.request(
        `/api/core/conversations/channel/${chGrace.id}/queue/${gq[0]?.queueId}/steer`,
        { method: "POST", headers: authHdr },
      );
      expect(resGrace.status).toBe(504);
      // Old run was canceled due to uncertain steer recovery, and GRACE_NEXT starts cleanly.
      const graceNext = await rtA.waitForTurn(rtAStart + 1);
      expect(graceNext.prompt).toBe("GRACE_NEXT");
      graceNext.resolveTurn("completed", "grace-next-done");
      expect(await kernel.orchestrator.waitForIdle(2_000)).toBe(true);
      expect(graceEvents).toEqual(["run.canceled"]);

      // Control: normal steer success (before timeout) + subsequent ordinary run.failed MUST clear NEXT!
      const ctrlStart = rtA.turns.length;
      await kernel.orchestrator.sendMessage({
        orgId: org.id,
        conversationType: "channel",
        conversationId: chGrace.id,
        senderId: user.id,
        body: "ctrl-base",
      });
      const ctrlBase = await rtA.waitForTurn(ctrlStart);
      await kernel.orchestrator.sendMessage({
        orgId: org.id,
        conversationType: "channel",
        conversationId: chGrace.id,
        senderId: user.id,
        body: "CTRL_STEER",
      });
      await kernel.orchestrator.sendMessage({
        orgId: org.id,
        conversationType: "channel",
        conversationId: chGrace.id,
        senderId: user.id,
        body: "CTRL_NEXT",
      });
      const cq = kernel.orchestrator.listQueuedPrompts("channel", chGrace.id);
      const resCtrl = await kernel.httpApp.request(
        `/api/core/conversations/channel/${chGrace.id}/queue/${cq[0]?.queueId}/steer`,
        { method: "POST", headers: authHdr },
      );
      expect(resCtrl.status).toBe(200);
      ctrlBase.resolveTurn("failed", "ordinary business failure");
      expect(await kernel.orchestrator.waitForIdle(2_000)).toBe(true);
      expect(rtA.turns).toHaveLength(ctrlStart + 1);
      expect(kernel.orchestrator.listQueuedPrompts("channel", chGrace.id)).toEqual([]);
      uGraceF();
      uGraceC();
    } finally {
      await kernel.shutdown();
      rmSync(wsDir, { recursive: true, force: true });
    }
  });
});
