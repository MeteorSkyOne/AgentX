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
});
