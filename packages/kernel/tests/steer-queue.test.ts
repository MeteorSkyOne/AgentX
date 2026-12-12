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
  setSteerable: (ready: boolean) => void;
  setSteerGate: (fn: ((input: RuntimeInput) => Promise<void>) | null) => void;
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
      let steerGate: ((input: RuntimeInput) => Promise<void>) | null = null;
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
              setSteerable: (ready) => {
                steerable = ready;
              },
              setSteerGate: (fn) => {
                steerGate = fn;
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
        },
      };

      if (options.supportsSteer) {
        handle.canSteer = () => !done && steerable;
        handle.steer = async (input: RuntimeInput) => {
          if (done || !steerable || !currentTurn) {
            throw new Error("No active turn to steer");
          }
          if (steerGate) {
            await steerGate(input);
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
});
