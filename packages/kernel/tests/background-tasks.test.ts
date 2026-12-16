import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type AgentRuntimeProvider,
  type AgentSessionHandle,
  type BackgroundTask,
  BackgroundTaskNotFoundError,
  type BackgroundTaskOutput,
  BackgroundTaskOutputAccessError,
  IdPrefix,
  newId,
  type RuntimeEvent,
} from "@agentx/protocol";
import { organizations, orgMembers, users } from "../src/db/schema.ts";
import { type AgentXKernel, createKernel } from "../src/kernel.ts";

async function createOrgBUser(kernel: AgentXKernel): Promise<{ token: string; orgId: string }> {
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
    .values({ id: orgBId, name: "Org B", createdAt: now, updatedAt: now })
    .run();
  kernel.db.db
    .insert(orgMembers)
    .values({ orgId: orgBId, userId: userBId, role: "owner", createdAt: now })
    .run();
  const { token } = await kernel.auth.login("bob", "password123");
  return { token, orgId: orgBId };
}

function makeTask(overrides: Partial<BackgroundTask> & { id: string }): BackgroundTask {
  return {
    agentId: "spoofed_agent_id",
    kind: "shell",
    description: "Run watcher",
    command: "npm run dev",
    status: "running",
    hasOutput: true,
    startedAt: 1_000,
    endedAt: null,
    ...overrides,
  };
}

function createMockTaskRuntime(
  kind: string,
  hooks?: {
    readOutput?: (
      sessionKey: string,
      taskId: string,
      signal?: AbortSignal,
    ) => Promise<BackgroundTaskOutput>;
    stopTask?: (sessionKey: string, taskId: string, signal?: AbortSignal) => Promise<void>;
    throwOnSubscribe?: boolean;
  },
) {
  let taskHandler: ((sessionKey: string, tasks: BackgroundTask[]) => void) | null = null;
  let turnHandlerActive = false;

  const provider: AgentRuntimeProvider = {
    kind,
    displayName: `MockTask-${kind}`,
    onBackgroundTurn() {
      turnHandlerActive = true;
      return () => {
        turnHandlerActive = false;
      };
    },
    onBackgroundTasks(handler) {
      if (hooks?.throwOnSubscribe) {
        throw new Error("onBackgroundTasks subscribe failed");
      }
      taskHandler = handler;
      return () => {
        if (taskHandler === handler) taskHandler = null;
      };
    },
    async readBackgroundTaskOutput(sessionKey, taskId, signal) {
      if (hooks?.readOutput) return hooks.readOutput(sessionKey, taskId, signal);
      return { output: `out:${sessionKey}:${taskId}`, truncated: false };
    },
    async stopBackgroundTask(sessionKey, taskId, signal) {
      if (hooks?.stopTask) return hooks.stopTask(sessionKey, taskId, signal);
    },
    async startSession(): Promise<AgentSessionHandle> {
      return {
        async send() {},
        async *events(): AsyncIterable<RuntimeEvent> {
          yield { type: "completed", text: "ok" };
        },
        currentSessionId: () => "sess_1",
        isAlive: () => true,
        async close() {},
        async respondToInputRequest() {},
      };
    },
  };

  return {
    provider,
    emit(sessionKey: string, tasks: BackgroundTask[]) {
      taskHandler?.(sessionKey, tasks);
    },
    isSubscribed: () => taskHandler !== null,
    isTurnSubscribed: () => turnHandlerActive,
  };
}

describe("M2 Batch 3d: Orchestrator Background Tasks, HTTP/WS Isolation, and Lifecycle (TDD)", () => {
  test("tracks running tasks, clears terminal states, enforces cross-org/cross-channel/cross-runtime isolation, and rolls back failed registration", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "agentx-bgtask-kernel-"));
    const kernel = createKernel({ dbPath: ":memory:", setupToken: "tok-bgtask" });

    const stoppedCalls: Array<{ key: string; taskId: string }> = [];
    const rtA = createMockTaskRuntime("rt_a", {
      async stopTask(sessionKey, taskId) {
        stoppedCalls.push({ key: sessionKey, taskId });
        rtA.emit(sessionKey, []);
      },
      async readOutput(sessionKey, taskId) {
        if (taskId === "t_forbidden") {
          throw new BackgroundTaskOutputAccessError("Blocked path");
        }
        return { output: `tail:${sessionKey}:${taskId}`, truncated: true };
      },
    });
    const rtB = createMockTaskRuntime("rt_b");

    const disposeRtA = kernel.runtimes.register(rtA.provider);
    kernel.runtimes.register(rtB.provider);

    try {
      await kernel.start();

      // Org A + Admin A
      const {
        user: userA,
        org: orgA,
        token: tokenA,
      } = await kernel.auth.setupAdmin({
        setupToken: "tok-bgtask",
        username: "alice",
        displayName: "Alice",
        password: "password123",
      });
      const headersA = { authorization: `Bearer ${tokenA}`, "content-type": "application/json" };

      // Org B + User B
      const { token: tokenB } = await createOrgBUser(kernel);
      const headersB = { authorization: `Bearer ${tokenB}`, "content-type": "application/json" };

      const wsA = kernel.chat.createWorkspace({
        orgId: orgA.id,
        name: "WS-A",
        path: tmpDir,
        createdBy: userA.id,
      });
      const prjA = kernel.chat.createProject({
        orgId: orgA.id,
        name: "Prj-A",
        workspaceId: wsA.id,
        createdBy: userA.id,
      });
      const ch1 = kernel.chat.createChannel({
        orgId: orgA.id,
        projectId: prjA.id,
        type: "text",
        name: "ch-1",
      });
      const ch2 = kernel.chat.createChannel({
        orgId: orgA.id,
        projectId: prjA.id,
        type: "text",
        name: "ch-2",
      });
      const agentA = kernel.chat.createAgent({
        orgId: orgA.id,
        kind: "rt_a",
        name: "AgentA",
        handle: "agenta",
        configWorkspaceId: wsA.id,
        defaultWorkspaceId: wsA.id,
      });
      const agentNonMember = kernel.chat.createAgent({
        orgId: orgA.id,
        kind: "rt_a",
        name: "Outsider",
        handle: "outsider",
        configWorkspaceId: wsA.id,
        defaultWorkspaceId: wsA.id,
      });
      kernel.chat.setConversationMembers("channel", ch1.id, [{ agentId: agentA.id }]);
      kernel.chat.setConversationMembers("channel", ch2.id, [{ agentId: agentA.id }]);

      const emitted: Array<{ conversationId: string; agentId: string; count: number }> = [];
      kernel.engine.events.subscribe("background_tasks.updated", "test-bgtasks", (raw) => {
        const ev = raw as { conversationId: string; agentId: string; tasks: BackgroundTask[] };
        emitted.push({
          conversationId: ev.conversationId,
          agentId: ev.agentId,
          count: ev.tasks.length,
        });
      });

      const key1 = `channel:${ch1.id}:${agentA.id}`;
      const key2 = `channel:${ch2.id}:${agentA.id}`;

      // 1. Reject malformed keys, non-member agents, and cross-runtime spoofing
      rtA.emit("bad-key", [makeTask({ id: "t_bad" })]);
      rtA.emit(`channel:${ch1.id}:${agentNonMember.id}`, [makeTask({ id: "t_outsider" })]);
      rtB.emit(key1, [makeTask({ id: "t_spoof_rt" })]);
      expect(kernel.orchestrator.listBackgroundTasks("channel", ch1.id)).toEqual([]);
      expect(emitted).toHaveLength(0);

      // 2. Register tasks (mixed running + completed + duplicate IDs) -> only running kept, agentId normalized, sorted oldest first!
      rtA.emit(key1, [
        makeTask({ id: "t2", startedAt: 2_000, kind: "monitor" }),
        makeTask({ id: "t1", startedAt: 1_000, kind: "shell" }),
        makeTask({ id: "t_done", startedAt: 500, status: "completed" }),
        makeTask({ id: "t_no_out", startedAt: 3_000, kind: "agent", hasOutput: false }),
        makeTask({ id: "t_forbidden", startedAt: 4_000, hasOutput: true }),
      ]);
      rtA.emit(key2, [makeTask({ id: "t_ch2", startedAt: 1_500 })]);

      // HTTP list scoped strictly to ch1 (zero leakage from ch2!)
      const listRes1 = await kernel.httpApp.request(
        `/api/core/conversations/channel/${ch1.id}/background-tasks`,
        { headers: headersA },
      );
      expect(listRes1.status).toBe(200);
      const list1 = (await listRes1.json()) as BackgroundTask[];
      expect(list1.map((t) => t.id)).toEqual(["t1", "t2", "t_no_out", "t_forbidden"]);
      // Spoofed agentId in payload was normalized to parsed sessionKey agentId
      expect(list1.every((t) => t.agentId === agentA.id)).toBe(true);

      // Cross-org user B gets 403 on list, output, and stop!
      expect(
        (
          await kernel.httpApp.request(
            `/api/core/conversations/channel/${ch1.id}/background-tasks`,
            { headers: headersB },
          )
        ).status,
      ).toBe(403);
      expect(
        (
          await kernel.httpApp.request(
            `/api/core/conversations/channel/${ch1.id}/background-tasks/${agentA.id}/t1/output`,
            { headers: headersB },
          )
        ).status,
      ).toBe(403);
      expect(
        (
          await kernel.httpApp.request(
            `/api/core/conversations/channel/${ch1.id}/background-tasks/${agentA.id}/t1/stop`,
            { method: "POST", headers: headersB },
          )
        ).status,
      ).toBe(403);

      // Cross-channel isolation: asking ch1 for ch2's task returns 404!
      expect(
        (
          await kernel.httpApp.request(
            `/api/core/conversations/channel/${ch1.id}/background-tasks/${agentA.id}/t_ch2/output`,
            { headers: headersA },
          )
        ).status,
      ).toBe(404);
      expect(
        (
          await kernel.httpApp.request(
            `/api/core/conversations/channel/${ch1.id}/background-tasks/${agentA.id}/t_ch2/stop`,
            { method: "POST", headers: headersA },
          )
        ).status,
      ).toBe(404);

      // Output read: valid -> 200, hasOutput:false -> 404, forbidden path -> 403
      const outRes = await kernel.httpApp.request(
        `/api/core/conversations/channel/${ch1.id}/background-tasks/${agentA.id}/t1/output`,
        { headers: headersA },
      );
      expect(outRes.status).toBe(200);
      expect(await outRes.json()).toEqual({ output: `tail:${key1}:t1`, truncated: true });

      expect(
        (
          await kernel.httpApp.request(
            `/api/core/conversations/channel/${ch1.id}/background-tasks/${agentA.id}/t_no_out/output`,
            { headers: headersA },
          )
        ).status,
      ).toBe(404);
      expect(
        (
          await kernel.httpApp.request(
            `/api/core/conversations/channel/${ch1.id}/background-tasks/${agentA.id}/t_forbidden/output`,
            { headers: headersA },
          )
        ).status,
      ).toBe(403);

      // 3. Stop running task via HTTP -> calls provider.stopBackgroundTask, removes task, second stop returns 404
      const stopRes = await kernel.httpApp.request(
        `/api/core/conversations/channel/${ch1.id}/background-tasks/${agentA.id}/t1/stop`,
        { method: "POST", headers: headersA },
      );
      expect(stopRes.status).toBe(200);
      expect(stoppedCalls).toEqual([{ key: key1, taskId: "t1" }]);
      expect(kernel.orchestrator.listBackgroundTasks("channel", ch1.id)).toEqual([]);

      // Redundant empty report does NOT emit duplicate broadcast
      const countBeforeDupEmpty = emitted.length;
      rtA.emit(key1, []);
      expect(emitted.length).toBe(countBeforeDupEmpty);

      // Second stop returns 404
      expect(
        (
          await kernel.httpApp.request(
            `/api/core/conversations/channel/${ch1.id}/background-tasks/${agentA.id}/t1/stop`,
            { method: "POST", headers: headersA },
          )
        ).status,
      ).toBe(404);

      // 4. Unregistering runtime provider IMMEDIATELY clears all its remaining tasks (ch2's t_ch2!) and broadcasts []
      expect(kernel.orchestrator.listBackgroundTasks("channel", ch2.id)).toHaveLength(1);
      disposeRtA();
      expect(kernel.orchestrator.listBackgroundTasks("channel", ch2.id)).toEqual([]);
      expect(emitted[emitted.length - 1]).toEqual({
        conversationId: ch2.id,
        agentId: agentA.id,
        count: 0,
      });

      // 5. Rollback when onBackgroundTasks() throws during register(): both runtimes & onBackgroundTurn unwind cleanly!
      const badRt = createMockTaskRuntime("rt_flaky", { throwOnSubscribe: true });
      expect(() => kernel.runtimes.register(badRt.provider)).toThrow(
        "onBackgroundTasks subscribe failed",
      );
      expect(kernel.runtimes.get("rt_flaky")).toBeUndefined();
      expect(badRt.isTurnSubscribed()).toBe(false);
      // Re-registering healthy replacement succeeds cleanly
      const healthyRt = createMockTaskRuntime("rt_flaky");
      kernel.runtimes.register(healthyRt.provider);
      expect(kernel.runtimes.get("rt_flaky")).toBe(healthyRt.provider);
      expect(healthyRt.isSubscribed()).toBe(true);
    } finally {
      await kernel.shutdown().catch(() => {});
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("delivers org-scoped background_tasks.updated over WebSocket and bounds hanging stop/output calls with 504", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "agentx-bgtask-ws-"));
    const kernel = createKernel({
      dbPath: ":memory:",
      setupToken: "tok-bgtask-ws",
      backgroundTaskOpTimeoutMs: 80,
    });

    const hangingRt = createMockTaskRuntime("rt_hang", {
      async readOutput(_k, _id, signal) {
        await new Promise<void>((_, reject) => {
          signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        });
        return { output: "", truncated: false };
      },
      async stopTask(_k, _id, signal) {
        if (_id === "t_not_found") throw new BackgroundTaskNotFoundError();
        await new Promise<void>((_, reject) => {
          signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        });
      },
    });
    kernel.runtimes.register(hangingRt.provider);

    let wsA: WebSocket | undefined;
    let wsB: WebSocket | undefined;
    try {
      await kernel.start();
      const server = kernel.listen(0);
      const {
        user: userA,
        org: orgA,
        token: tokenA,
      } = await kernel.auth.setupAdmin({
        setupToken: "tok-bgtask-ws",
        username: "alice",
        displayName: "Alice",
        password: "password123",
      });
      const { token: tokenB } = await createOrgBUser(kernel);

      const ws = kernel.chat.createWorkspace({
        orgId: orgA.id,
        name: "WS",
        path: tmpDir,
        createdBy: userA.id,
      });
      const prj = kernel.chat.createProject({
        orgId: orgA.id,
        name: "Prj",
        workspaceId: ws.id,
        createdBy: userA.id,
      });
      const ch = kernel.chat.createChannel({
        orgId: orgA.id,
        projectId: prj.id,
        type: "text",
        name: "ws-ch",
      });
      const agent = kernel.chat.createAgent({
        orgId: orgA.id,
        kind: "rt_hang",
        name: "HangAgent",
        handle: "hangagent",
        configWorkspaceId: ws.id,
        defaultWorkspaceId: ws.id,
      });
      kernel.chat.setConversationMembers("channel", ch.id, [{ agentId: agent.id }]);

      const openWs = (tok: string) =>
        new Promise<{ sock: WebSocket; received: Array<{ type: string; payload: unknown }> }>(
          (resolve, reject) => {
            const received: Array<{ type: string; payload: unknown }> = [];
            const sock = new WebSocket(`ws://127.0.0.1:${server.port}/api/ws?token=${tok}`);
            sock.onopen = () => resolve({ sock, received });
            sock.onerror = (e) => reject(e);
            sock.onmessage = (ev) => {
              received.push(JSON.parse(String(ev.data)) as { type: string; payload: unknown });
            };
          },
        );

      const connA = await openWs(tokenA);
      const connB = await openWs(tokenB);
      wsA = connA.sock;
      wsB = connB.sock;

      const key = `channel:${ch.id}:${agent.id}`;
      hangingRt.emit(key, [makeTask({ id: "t_ws", startedAt: 1_000, hasOutput: true })]);
      await Bun.sleep(60);

      expect(connA.received.some((e) => e.type === "background_tasks.updated")).toBe(true);
      expect(connB.received.some((e) => e.type === "background_tasks.updated")).toBe(false);

      // Uncooperative runtime stop/read timeout -> bounded 504; not-found -> 404
      const headersA = { authorization: `Bearer ${tokenA}` };
      hangingRt.emit(key, [
        makeTask({ id: "t_hang", startedAt: 1_500, hasOutput: true }),
        makeTask({ id: "t_not_found", startedAt: 2_000, hasOutput: false }),
      ]);
      expect(
        (
          await kernel.httpApp.request(
            `/api/core/conversations/channel/${ch.id}/background-tasks/${agent.id}/t_not_found/stop`,
            { method: "POST", headers: headersA },
          )
        ).status,
      ).toBe(404);
      expect(
        (
          await kernel.httpApp.request(
            `/api/core/conversations/channel/${ch.id}/background-tasks/${agent.id}/t_hang/output`,
            { headers: headersA },
          )
        ).status,
      ).toBe(504);
      expect(
        (
          await kernel.httpApp.request(
            `/api/core/conversations/channel/${ch.id}/background-tasks/${agent.id}/t_hang/stop`,
            { method: "POST", headers: headersA },
          )
        ).status,
      ).toBe(504);
    } finally {
      wsA?.close();
      wsB?.close();
      await kernel.shutdown().catch(() => {});
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("Batch 3d R1 regressions: removed/disabled member cannot register new tasks while old tasks remain clearable; registration rollback clears initial snapshot and isolates stale callbacks", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "agentx-bgtask-r1-"));
    const kernel = createKernel({ dbPath: ":memory:", setupToken: "tok-bgtask-r1" });

    const rtOld = createMockTaskRuntime("rt_r1");
    const disposeOld = kernel.runtimes.register(rtOld.provider);

    try {
      await kernel.start();
      const { user, org, token } = await kernel.auth.setupAdmin({
        setupToken: "tok-bgtask-r1",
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
        name: "r1-ch",
      });
      const thr = kernel.chat.createThread({
        orgId: org.id,
        projectId: prj.id,
        channelId: ch.id,
        title: "r1-thr",
        createdBy: user.id,
      });
      const agentA = kernel.chat.createAgent({
        orgId: org.id,
        kind: "rt_r1",
        name: "AgentA",
        handle: "agenta",
        configWorkspaceId: ws.id,
        defaultWorkspaceId: ws.id,
      });
      const agentB = kernel.chat.createAgent({
        orgId: org.id,
        kind: "rt_r1",
        name: "AgentB",
        handle: "agentb",
        configWorkspaceId: ws.id,
        defaultWorkspaceId: ws.id,
      });
      kernel.chat.setConversationMembers("channel", ch.id, [
        { agentId: agentA.id },
        { agentId: agentB.id },
      ]);
      kernel.chat.setConversationMembers("thread", thr.id, [
        { agentId: agentA.id },
        { agentId: agentB.id },
      ]);

      // --- P1 #2a: Channel member removed -> old task stays observable/clearable, new task REJECTED ---
      const chKeyA = `channel:${ch.id}:${agentA.id}`;
      rtOld.emit(chKeyA, [makeTask({ id: "old_task", startedAt: 1_000 })]);
      expect(kernel.orchestrator.listBackgroundTasks("channel", ch.id).map((t) => t.id)).toEqual([
        "old_task",
      ]);

      const rmRes = await kernel.httpApp.request(`/api/core/channels/${ch.id}/members`, {
        method: "PUT",
        headers,
        body: JSON.stringify({ members: [{ agentId: agentB.id }] }),
      });
      expect(rmRes.status).toBe(200);

      // Removed member reports [old_task, new_after_removal] -> ONLY old_task kept!
      rtOld.emit(chKeyA, [
        makeTask({ id: "old_task", startedAt: 1_000 }),
        makeTask({ id: "new_after_removal", startedAt: 2_000 }),
      ]);
      expect(kernel.orchestrator.listBackgroundTasks("channel", ch.id).map((t) => t.id)).toEqual([
        "old_task",
      ]);
      expect(
        (
          await kernel.httpApp.request(
            `/api/core/conversations/channel/${ch.id}/background-tasks/${agentA.id}/new_after_removal/output`,
            { headers },
          )
        ).status,
      ).toBe(404);
      expect(
        (
          await kernel.httpApp.request(
            `/api/core/conversations/channel/${ch.id}/background-tasks/${agentA.id}/new_after_removal/stop`,
            { method: "POST", headers },
          )
        ).status,
      ).toBe(404);

      // When old_task ends (only new_after_removal left), session clears cleanly and broadcasts []!
      const clearedEvents: BackgroundTask[][] = [];
      const unsubClear = kernel.engine.events.subscribe(
        "background_tasks.updated",
        "r1-clr",
        (raw) => {
          const ev = raw as { conversationId: string; agentId: string; tasks: BackgroundTask[] };
          if (ev.conversationId === ch.id && ev.agentId === agentA.id) {
            clearedEvents.push(ev.tasks);
          }
        },
      );
      rtOld.emit(chKeyA, [makeTask({ id: "new_after_removal", startedAt: 2_000 })]);
      expect(kernel.orchestrator.listBackgroundTasks("channel", ch.id)).toEqual([]);
      expect(clearedEvents).toEqual([[]]);
      unsubClear();

      // --- P1 #2b: Thread member removed -> same strict filter ---
      const thrKeyA = `thread:${thr.id}:${agentA.id}`;
      rtOld.emit(thrKeyA, [makeTask({ id: "unbound", startedAt: 500 })]);
      expect(kernel.orchestrator.listBackgroundTasks("thread", thr.id)).toEqual([]);
      kernel.chat.setConversationMembers("channel", ch.id, [
        { agentId: agentA.id },
        { agentId: agentB.id },
      ]);
      rtOld.emit(thrKeyA, [makeTask({ id: "thr_old", startedAt: 1_000 })]);
      await kernel.httpApp.request(`/api/core/threads/${thr.id}/members`, {
        method: "PUT",
        headers,
        body: JSON.stringify({ members: [{ agentId: agentB.id }] }),
      });
      rtOld.emit(thrKeyA, [
        makeTask({ id: "thr_old", startedAt: 1_000 }),
        makeTask({ id: "thr_new_after_removal", startedAt: 2_000 }),
      ]);
      expect(kernel.orchestrator.listBackgroundTasks("thread", thr.id).map((t) => t.id)).toEqual([
        "thr_old",
      ]);
      rtOld.emit(thrKeyA, []);

      // --- P1 #2c: Disabled agent (still a channel member) cannot register new tasks while old task remains clearable ---
      const chKeyB = `channel:${ch.id}:${agentB.id}`;
      rtOld.emit(chKeyB, [makeTask({ id: "disabled_old", startedAt: 1_000 })]);
      expect(kernel.orchestrator.listBackgroundTasks("channel", ch.id).map((t) => t.id)).toEqual([
        "disabled_old",
      ]);
      kernel.db.sqlite.run("UPDATE agents SET flags_json = ? WHERE id = ?", [
        JSON.stringify({ enabled: false }),
        agentB.id,
      ]);
      rtOld.emit(chKeyB, [
        makeTask({ id: "disabled_old", startedAt: 1_000 }),
        makeTask({ id: "disabled_new_rejected", startedAt: 2_000 }),
      ]);
      expect(kernel.orchestrator.listBackgroundTasks("channel", ch.id).map((t) => t.id)).toEqual([
        "disabled_old",
      ]);
      rtOld.emit(chKeyB, []);
      expect(kernel.orchestrator.listBackgroundTasks("channel", ch.id)).toEqual([]);
      kernel.db.sqlite.run("UPDATE agents SET flags_json = ? WHERE id = ?", [
        JSON.stringify({ enabled: true }),
        agentB.id,
      ]);

      // --- P2 #1a: Runtime emits initial snapshot inside onBackgroundTasks and THEN throws -> rolled back cleanly! ---
      const leakyKey = `channel:${ch.id}:${agentB.id}`;
      // Add an agent with kind "rt_leaky" to ch
      const agentLeaky = kernel.chat.createAgent({
        orgId: org.id,
        kind: "rt_leaky",
        name: "Leaky",
        handle: "leaky",
        configWorkspaceId: ws.id,
        defaultWorkspaceId: ws.id,
      });
      kernel.chat.setConversationMembers("channel", ch.id, [
        { agentId: agentB.id },
        { agentId: agentLeaky.id },
      ]);
      const leakyAgentKey = `channel:${ch.id}:${agentLeaky.id}`;
      const leakedRef: { fn: ((sessionKey: string, tasks: BackgroundTask[]) => void) | null } = {
        fn: null,
      };
      const leakyProvider: AgentRuntimeProvider = {
        kind: "rt_leaky",
        displayName: "Leaky",
        onBackgroundTasks(handler) {
          leakedRef.fn = handler;
          handler(leakyAgentKey, [makeTask({ id: "rollback_leak", startedAt: 1_000 })]);
          throw new Error("initialization failed");
        },
        async startSession(): Promise<AgentSessionHandle> {
          throw new Error("not used");
        },
      };
      expect(() => kernel.runtimes.register(leakyProvider)).toThrow("initialization failed");
      expect(kernel.runtimes.get("rt_leaky")).toBeUndefined();
      expect(kernel.orchestrator.listBackgroundTasks("channel", ch.id)).toEqual([]);
      // Calling the stale handler captured from failed registration must also be ignored!
      leakedRef.fn?.(leakyAgentKey, [makeTask({ id: "post_fail_leak", startedAt: 2_000 })]);
      expect(kernel.orchestrator.listBackgroundTasks("channel", ch.id)).toEqual([]);

      // --- P2 #1b: Old runtime instance late callback after reload MUST NOT overwrite/clear new instance's tasks ---
      const oldCallbackRef: {
        fn: ((sessionKey: string, tasks: BackgroundTask[]) => void) | null;
      } = { fn: null };
      const rtV1: AgentRuntimeProvider = {
        kind: "rt_reloadable",
        displayName: "V1",
        onBackgroundTasks(handler) {
          oldCallbackRef.fn = handler;
          return () => {};
        },
        async startSession(): Promise<AgentSessionHandle> {
          throw new Error("not used");
        },
      };
      const agentReload = kernel.chat.createAgent({
        orgId: org.id,
        kind: "rt_reloadable",
        name: "Reloadable",
        handle: "reloadable",
        configWorkspaceId: ws.id,
        defaultWorkspaceId: ws.id,
      });
      kernel.chat.setConversationMembers("channel", ch.id, [
        { agentId: agentB.id },
        { agentId: agentReload.id },
      ]);
      const reloadKey = `channel:${ch.id}:${agentReload.id}`;
      const disposeV1 = kernel.runtimes.register(rtV1);
      oldCallbackRef.fn?.(reloadKey, [makeTask({ id: "v1_task", startedAt: 1_000 })]);
      expect(kernel.orchestrator.listBackgroundTasks("channel", ch.id).map((t) => t.id)).toEqual([
        "v1_task",
      ]);

      // Unload V1 -> clears v1_task; register V2 -> emits v2_task
      disposeV1();
      expect(kernel.orchestrator.listBackgroundTasks("channel", ch.id)).toEqual([]);
      const rtV2 = createMockTaskRuntime("rt_reloadable");
      kernel.runtimes.register(rtV2.provider);
      rtV2.emit(reloadKey, [makeTask({ id: "v2_task", startedAt: 2_000 })]);
      expect(kernel.orchestrator.listBackgroundTasks("channel", ch.id).map((t) => t.id)).toEqual([
        "v2_task",
      ]);

      // Late callbacks from old V1 instance (empty OR stale tasks) MUST be completely ignored!
      oldCallbackRef.fn?.(reloadKey, []);
      expect(kernel.orchestrator.listBackgroundTasks("channel", ch.id).map((t) => t.id)).toEqual([
        "v2_task",
      ]);
      oldCallbackRef.fn?.(reloadKey, [makeTask({ id: "v1_zombie", startedAt: 500 })]);
      expect(kernel.orchestrator.listBackgroundTasks("channel", ch.id).map((t) => t.id)).toEqual([
        "v2_task",
      ]);

      // --- R2 P2 #1: SAME provider object throws in onBackgroundTasks/onBackgroundTurn then retries ---
      const sameObjCapturedTasks: Array<(sessionKey: string, tasks: BackgroundTask[]) => void> = [];
      const sameObjCapturedTurns: Array<(sessionKey: string) => boolean> = [];
      let shouldThrowTasks = true;
      let shouldThrowTurn = true;
      const retryableProvider: AgentRuntimeProvider = {
        kind: "rt_retry_same_obj",
        displayName: "RetrySameObj",
        onBackgroundTurn(handler) {
          sameObjCapturedTurns.push(handler);
          if (shouldThrowTurn) {
            shouldThrowTurn = false;
            throw new Error("turn subscribe boom");
          }
          return () => {};
        },
        onBackgroundTasks(handler) {
          sameObjCapturedTasks.push(handler);
          if (shouldThrowTasks) {
            shouldThrowTasks = false;
            throw new Error("tasks subscribe boom");
          }
          return () => {};
        },
        async startSession(): Promise<AgentSessionHandle> {
          throw new Error("not used");
        },
      };
      const agentRetry = kernel.chat.createAgent({
        orgId: org.id,
        kind: "rt_retry_same_obj",
        name: "RetrySame",
        handle: "retrysame",
        configWorkspaceId: ws.id,
        defaultWorkspaceId: ws.id,
      });
      kernel.chat.setConversationMembers("channel", ch.id, [
        { agentId: agentB.id },
        { agentId: agentRetry.id },
      ]);
      const retryKey = `channel:${ch.id}:${agentRetry.id}`;
      // First attempt throws in onBackgroundTurn
      expect(() => kernel.runtimes.register(retryableProvider)).toThrow("turn subscribe boom");
      // Second attempt succeeds in onBackgroundTurn, throws in onBackgroundTasks
      expect(() => kernel.runtimes.register(retryableProvider)).toThrow("tasks subscribe boom");
      // Third attempt registers SAME provider object cleanly
      kernel.runtimes.register(retryableProvider);
      expect(sameObjCapturedTasks.length).toBe(2);
      expect(sameObjCapturedTurns.length).toBe(3);

      // Register live task through the active callback
      sameObjCapturedTasks[1]?.(retryKey, [makeTask({ id: "current_task", startedAt: 1_000 })]);
      expect(
        kernel.orchestrator
          .listBackgroundTasks("channel", ch.id)
          .filter((t) => t.agentId === agentRetry.id)
          .map((t) => t.id),
      ).toEqual(["current_task"]);

      // Invoking stale callback from the failed registration attempt MUST NOT clear or overwrite!
      sameObjCapturedTasks[0]?.(retryKey, []);
      expect(
        kernel.orchestrator
          .listBackgroundTasks("channel", ch.id)
          .filter((t) => t.agentId === agentRetry.id)
          .map((t) => t.id),
      ).toEqual(["current_task"]);
      sameObjCapturedTasks[0]?.(retryKey, [
        makeTask({ id: "stale_from_failed_reg", startedAt: 500 }),
      ]);
      expect(
        kernel.orchestrator
          .listBackgroundTasks("channel", ch.id)
          .filter((t) => t.agentId === agentRetry.id)
          .map((t) => t.id),
      ).toEqual(["current_task"]);
      // Stale onBackgroundTurn callbacks from failed attempts must also return false!
      expect(sameObjCapturedTurns[0]?.(retryKey)).toBe(false);
      expect(sameObjCapturedTurns[1]?.(retryKey)).toBe(false);
      void leakyKey;
      void disposeOld;
    } finally {
      await kernel.shutdown().catch(() => {});
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
