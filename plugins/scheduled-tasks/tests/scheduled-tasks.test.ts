import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  Agent,
  AuthServiceContract,
  Channel,
  ChatServiceContract,
  Message,
  OrchestratorServiceContract,
  Organization,
  Project,
  Thread,
  User,
  Workspace,
} from "@agentx/plugin-sdk";
import { createTestHost } from "@agentx/plugin-sdk/testing";
import { Hono } from "hono";
import type { ScheduledTask, ScheduledTaskRun } from "../src/schema.ts";
import { createScheduledTasksPlugin, type ScheduledTaskScheduler } from "../src/server/index.ts";

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitFor<T>(fn: () => T | Promise<T>, pred: (v: T) => boolean, timeoutMs = 4_000) {
  const deadline = Date.now() + timeoutMs;
  let last!: T;
  while (Date.now() < deadline) {
    last = await fn();
    if (pred(last)) return last;
    await Bun.sleep(25);
  }
  return last;
}

function createHarness(options: {
  workspaces: Workspace[];
  projects: Project[];
  channels: Channel[];
  agents: Agent[];
  membersByConv: Record<string, Array<{ agent: Agent; runWorkspaceId: string | null }>>;
  orgsByUser: Record<string, Organization[]>;
  activeUser: { current: User | null };
  shellEnabled?: boolean;
}) {
  const host = createTestHost();
  const wsMap = new Map(options.workspaces.map((w) => [w.id, w]));
  const prjMap = new Map(options.projects.map((p) => [p.id, p]));
  const chMap = new Map(options.channels.map((c) => [c.id, c]));
  const agMap = new Map(options.agents.map((a) => [a.id, a]));
  const threads = new Map<string, Thread>();
  const threadMembers = new Map<string, Array<{ agent: Agent; runWorkspaceId: string | null }>>();
  const sessionResets: Array<{
    agentId: string;
    conversationType: string;
    conversationId: string;
  }> = [];
  const sentMessages: Array<{
    id: string;
    conversationType: string;
    conversationId: string;
    body: string;
    metadata?: Record<string, unknown>;
    replyMetadata?: Record<string, unknown>;
    targetAgentIds?: readonly string[];
    freshContext?: boolean;
  }> = [];

  const chatStub: ChatServiceContract = {
    getWorkspace: (id) => wsMap.get(id) ?? null,
    listWorkspaces: (orgId) => options.workspaces.filter((w) => w.orgId === orgId),
    getProject: (id) => prjMap.get(id) ?? null,
    listProjects: (orgId) => options.projects.filter((p) => p.orgId === orgId),
    getChannel: (id) => chMap.get(id) ?? null,
    listChannels: (projectId) => options.channels.filter((c) => c.projectId === projectId),
    getThread: (id) => threads.get(id) ?? null,
    listThreads: (channelId) =>
      Array.from(threads.values()).filter((t) => t.channelId === channelId),
    resolveConversationOrgId: (type, id) =>
      type === "channel" ? (chMap.get(id)?.orgId ?? null) : (threads.get(id)?.orgId ?? null),
    resolveConversationProject: (type, id) => {
      const pid = type === "channel" ? chMap.get(id)?.projectId : threads.get(id)?.projectId;
      return pid ? (prjMap.get(pid) ?? null) : null;
    },
    createThread: (input) => {
      const now = Date.now();
      const thr: Thread = {
        id: `thr_test_${threads.size + 1}`,
        orgId: input.orgId,
        projectId: input.projectId,
        channelId: input.channelId,
        title: input.title,
        createdBy: input.createdBy,
        archivedAt: null,
        createdAt: now,
        updatedAt: now,
      };
      threads.set(thr.id, thr);
      return thr;
    },
    getAgent: (id) => agMap.get(id) ?? null,
    listAgents: (orgId) => options.agents.filter((a) => a.orgId === orgId),
    resolveConversationMembers: (type, id) => {
      if (type === "thread") {
        const direct = threadMembers.get(id);
        if (direct && direct.length > 0) return direct;
        const thr = threads.get(id);
        return thr ? (options.membersByConv[`channel:${thr.channelId}`] ?? []) : [];
      }
      return options.membersByConv[`${type}:${id}`] ?? [];
    },
    setConversationMembers: (type, id, members) => {
      if (type === "thread") {
        threadMembers.set(
          id,
          members
            .map((m) => {
              const agent = agMap.get(m.agentId);
              return agent ? { agent, runWorkspaceId: m.runWorkspaceId ?? null } : null;
            })
            .filter((x): x is { agent: Agent; runWorkspaceId: string | null } => x !== null),
        );
      }
    },
    upsertAgentSession: (input) => {
      if (input.providerSessionId === "") {
        sessionResets.push({
          agentId: input.agentId,
          conversationType: input.conversationType,
          conversationId: input.conversationId,
        });
      }
    },
    updateMessage: (id, patch) => {
      const found = sentMessages.find((m) => m.id === id);
      if (found && patch.metadata) {
        found.metadata = patch.metadata;
      }
      const now = Date.now();
      return {
        id,
        orgId: "org_a",
        conversationType: "channel",
        conversationId: "ch_text",
        senderType: "user",
        senderId: "usr_owner",
        kind: "text",
        body: found?.body ?? "",
        content: {},
        metadata: found?.metadata ?? {},
        attachments: [],
        replyToId: null,
        createdAt: now,
        updatedAt: now,
      };
    },
  };

  const authStub: AuthServiceContract = {
    isOrgMember: (userId, orgId) =>
      (options.orgsByUser[userId] ?? []).some((org) => org.id === orgId),
    listOrganizationsForUser: (userId) => options.orgsByUser[userId] ?? [],
  };

  const orchestratorStub: OrchestratorServiceContract = {
    sendMessage: async (input) => {
      const now = Date.now();
      const id = `msg_sched_${sentMessages.length + 1}`;
      sentMessages.push({
        id,
        conversationType: input.conversationType,
        conversationId: input.conversationId,
        body: input.body,
        metadata: input.metadata,
        replyMetadata: input.replyMetadata,
        targetAgentIds: input.targetAgentIds,
        freshContext: input.freshContext,
      });
      return {
        id,
        orgId: input.orgId,
        conversationType: input.conversationType,
        conversationId: input.conversationId,
        senderType: input.senderType ?? "user",
        senderId: input.senderId,
        kind: "text",
        body: input.body,
        content: {},
        metadata: input.metadata ?? {},
        attachments: [],
        replyToId: null,
        createdAt: now,
        updatedAt: now,
      } satisfies Message;
    },
    dispatchMessage: async (input) => {
      const message = await orchestratorStub.sendMessage(input);
      const targetAgentIds = [...(input.targetAgentIds ?? [])];
      return {
        message,
        targetAgentIds,
        completion: Promise.resolve(
          targetAgentIds.map((agentId) => ({ agentId, status: "completed" as const })),
        ),
        cancel: async () => {},
      };
    },
    waitForIdle: async () => true,
  };

  let schedulerRef: ScheduledTaskScheduler | null = null;
  const plugin = createScheduledTasksPlugin({
    shellEnabled: options.shellEnabled ?? true,
    shellKillGraceMs: 100,
    onSchedulerReady: (sched) => {
      schedulerRef = sched;
    },
  });

  host.engine.provideHostService("chat", chatStub);
  host.engine.provideHostService("auth", authStub);
  host.engine.provideHostService("orchestrator", orchestratorStub);
  host.register(plugin);

  const app = new Hono<{ Variables: { user?: User } }>();
  app.use("/api/plugins/*", async (c, next) => {
    if (options.activeUser.current) {
      c.set("user", options.activeUser.current);
    }
    await next();
  });
  app.route("/api/plugins", host.routers.createDispatcher());

  return {
    host,
    app,
    plugin,
    getScheduler: () => schedulerRef,
    sentMessages,
    sessionResets,
    threads,
  };
}

describe("@agentx/plugin-scheduled-tasks (North Star #1 TDD)", () => {
  test("enforces org isolation, Shell admin/owner RBAC, duplicate-run skip, shell timeout/truncation, reload/stop timer & child cleanup, and stale-run recovery", async () => {
    const wsDir = mkdtempSync(join(tmpdir(), "agentx-sched-ws-"));
    const now = Date.now();
    const owner: User = {
      id: "usr_owner",
      username: "alice",
      displayName: "Alice",
      createdAt: now,
      updatedAt: now,
    };
    const member: User = {
      id: "usr_member",
      username: "charlie",
      displayName: "Charlie",
      createdAt: now,
      updatedAt: now,
    };
    const outsider: User = {
      id: "usr_bob",
      username: "bob",
      displayName: "Bob",
      createdAt: now,
      updatedAt: now,
    };
    const wsA: Workspace = {
      id: "ws_a",
      orgId: "org_a",
      type: "local",
      name: "WS A",
      path: wsDir,
      config: {},
      createdBy: owner.id,
      createdAt: now,
      updatedAt: now,
    };
    const wsB: Workspace = {
      id: "ws_b",
      orgId: "org_b",
      type: "local",
      name: "WS B",
      path: wsDir,
      config: {},
      createdBy: outsider.id,
      createdAt: now,
      updatedAt: now,
    };
    const projA: Project = {
      id: "prj_a",
      orgId: "org_a",
      name: "Alpha",
      workspaceId: wsA.id,
      createdBy: owner.id,
      createdAt: now,
      updatedAt: now,
    };
    const chText: Channel = {
      id: "ch_text",
      orgId: "org_a",
      projectId: projA.id,
      type: "text",
      name: "general",
      settings: { teamMaxBatches: 4, teamMaxRuns: 10 },
      archivedAt: null,
      createdAt: now,
      updatedAt: now,
    };
    const chForum: Channel = {
      id: "ch_forum",
      orgId: "org_a",
      projectId: projA.id,
      type: "forum",
      name: "forum",
      settings: { teamMaxBatches: 4, teamMaxRuns: 10 },
      archivedAt: null,
      createdAt: now,
      updatedAt: now,
    };
    const agentA: Agent = {
      id: "agt_a",
      orgId: "org_a",
      kind: "fake",
      name: "Fake Bot",
      handle: "fakebot",
      description: "",
      systemPrompt: "",
      systemPromptMode: "replace",
      model: "",
      effort: "",
      configWorkspaceId: wsA.id,
      defaultWorkspaceId: wsA.id,
      flags: { enabled: true, fastMode: false, yoloMode: false },
      env: {},
      mcpConfig: { disabledTools: [], disabledPlugins: [] },
      runtimeConfig: {},
      createdAt: now,
      updatedAt: now,
    };

    const activeUser: { current: User | null } = { current: null };
    const { host, app, plugin, getScheduler, sentMessages, threads } = createHarness({
      workspaces: [wsA, wsB],
      projects: [projA],
      channels: [chText, chForum],
      agents: [agentA],
      membersByConv: {
        "channel:ch_text": [{ agent: agentA, runWorkspaceId: wsA.id }],
        "channel:ch_forum": [{ agent: agentA, runWorkspaceId: wsA.id }],
      },
      orgsByUser: {
        usr_owner: [{ id: "org_a", name: "Org A", role: "owner", createdAt: now, updatedAt: now }],
        usr_member: [
          { id: "org_a", name: "Org A", role: "member", createdAt: now, updatedAt: now },
        ],
        usr_bob: [{ id: "org_b", name: "Org B", role: "owner", createdAt: now, updatedAt: now }],
      },
      activeUser,
    });
    const jsonHeaders = { "content-type": "application/json" };

    try {
      await host.start();

      // 1. Unauthenticated -> 401
      expect((await app.request("/api/plugins/scheduled-tasks/projects/prj_a/tasks")).status).toBe(
        401,
      );

      // 2. Outsider (Org B) -> 403
      activeUser.current = outsider;
      expect((await app.request("/api/plugins/scheduled-tasks/projects/prj_a/tasks")).status).toBe(
        403,
      );

      // 3. Regular org member CAN create agent_prompt, CANNOT create shell_command (403 admin_role_required)
      activeUser.current = member;
      const memberShellRes = await app.request(
        "/api/plugins/scheduled-tasks/projects/prj_a/tasks",
        {
          method: "POST",
          headers: jsonHeaders,
          body: JSON.stringify({
            name: "Sneaky Shell",
            kind: "shell_command",
            schedule: "0 9 * * *",
            command: "echo nope",
          }),
        },
      );
      expect(memberShellRes.status).toBe(403);

      const memberAgentRes = await app.request(
        "/api/plugins/scheduled-tasks/projects/prj_a/tasks",
        {
          method: "POST",
          headers: jsonHeaders,
          body: JSON.stringify({
            name: "Daily Status",
            kind: "agent_prompt",
            schedule: "0 9 * * *",
            timezone: "America/New_York",
            conversationType: "channel",
            conversationId: chText.id,
            agentId: agentA.id,
            prompt: "Summarize progress",
            freshContext: true,
            notify: false,
          }),
        },
      );
      expect(memberAgentRes.status).toBe(201);
      const agentTask = ((await memberAgentRes.json()) as { task: ScheduledTask }).task;
      expect(agentTask.nextRunAt).toBeGreaterThan(Date.now());

      // Member CANNOT convert an agent_prompt task into shell_command (403)
      const memberEscalation = await app.request(
        `/api/plugins/scheduled-tasks/tasks/${agentTask.id}`,
        {
          method: "PATCH",
          headers: jsonHeaders,
          body: JSON.stringify({ kind: "shell_command", command: "id" }),
        },
      );
      expect(memberEscalation.status).toBe(403);

      // Run agent_prompt manually -> dispatches with freshContext + explicit targetAgentIds + pre-creation metadata without mutating prompt
      const runAgentRes = await app.request(
        `/api/plugins/scheduled-tasks/tasks/${agentTask.id}/run`,
        {
          method: "POST",
        },
      );
      expect(runAgentRes.status).toBe(200);
      await getScheduler()?.waitForActiveRuns();
      expect(sentMessages.length).toBe(1);
      expect(sentMessages[0]?.body).toBe("Summarize progress");
      expect(sentMessages[0]?.targetAgentIds).toEqual([agentA.id]);
      expect(sentMessages[0]?.freshContext).toBe(true);
      expect(sentMessages[0]?.metadata).toMatchObject({
        scheduled: true,
        scheduledTaskId: agentTask.id,
        scheduledFreshContext: true,
        suppressNotifications: true,
      });
      expect(sentMessages[0]?.replyMetadata).toEqual({ suppressNotifications: true });

      // Forum post task creates a new thread and records threadId + messageId
      const forumTaskRes = await app.request("/api/plugins/scheduled-tasks/projects/prj_a/tasks", {
        method: "POST",
        headers: jsonHeaders,
        body: JSON.stringify({
          name: "Weekly Forum",
          kind: "forum_post",
          schedule: "@weekly",
          timezone: "UTC",
          conversationId: chForum.id,
          agentId: agentA.id,
          // biome-ignore lint/suspicious/noTemplateCurlyInString: literal placeholder template under test
          postTitle: "${task} · ${date}",
          prompt: "Post weekly report",
        }),
      });
      expect(forumTaskRes.status).toBe(201);
      const forumTask = ((await forumTaskRes.json()) as { task: ScheduledTask }).task;
      expect(
        (
          await app.request(`/api/plugins/scheduled-tasks/tasks/${forumTask.id}/run`, {
            method: "POST",
          })
        ).status,
      ).toBe(200);
      await getScheduler()?.waitForActiveRuns();
      expect(threads.size).toBe(1);
      const forumRuns = (
        (await (
          await app.request(`/api/plugins/scheduled-tasks/tasks/${forumTask.id}/runs`)
        ).json()) as { runs: ScheduledTaskRun[] }
      ).runs;
      expect(forumRuns[0]?.status).toBe("completed");
      expect(forumRuns[0]?.threadId).toBe("thr_test_1");
      expect(forumRuns[0]?.messageId).toBe("msg_sched_2");

      // 4. Owner creates shell_command, executes in workspace dir, tests truncation & duplicate-run skip
      activeUser.current = owner;
      // Cross-org workspace MUST be rejected (403)
      const crossWsRes = await app.request("/api/plugins/scheduled-tasks/projects/prj_a/tasks", {
        method: "POST",
        headers: jsonHeaders,
        body: JSON.stringify({
          name: "Bad WS",
          kind: "shell_command",
          schedule: "@daily",
          workspaceId: wsB.id,
          command: "pwd",
        }),
      });
      expect(crossWsRes.status).toBe(403);

      const shellRes = await app.request("/api/plugins/scheduled-tasks/projects/prj_a/tasks", {
        method: "POST",
        headers: jsonHeaders,
        body: JSON.stringify({
          name: "Big Output Shell",
          kind: "shell_command",
          schedule: "*/5 * * * *",
          command: `pwd && python3 -c "print('A' * 70000)"`,
        }),
      });
      expect(shellRes.status).toBe(201);
      const shellTask = ((await shellRes.json()) as { task: ScheduledTask }).task;

      // Member CANNOT run, edit, or delete owner's shell task (403)
      activeUser.current = member;
      expect(
        (
          await app.request(`/api/plugins/scheduled-tasks/tasks/${shellTask.id}/run`, {
            method: "POST",
          })
        ).status,
      ).toBe(403);
      expect(
        (
          await app.request(`/api/plugins/scheduled-tasks/tasks/${shellTask.id}`, {
            method: "DELETE",
          })
        ).status,
      ).toBe(403);

      // Owner runs shell task -> stdout truncated to <= 64KiB with outputTruncated=true
      activeUser.current = owner;
      expect(
        (
          await app.request(`/api/plugins/scheduled-tasks/tasks/${shellTask.id}/run`, {
            method: "POST",
          })
        ).status,
      ).toBe(200);
      await getScheduler()?.waitForActiveRuns();
      const shellRuns = (
        (await (
          await app.request(`/api/plugins/scheduled-tasks/tasks/${shellTask.id}/runs`)
        ).json()) as { runs: ScheduledTaskRun[] }
      ).runs;
      expect(shellRuns[0]?.status).toBe("completed");
      expect(shellRuns[0]?.exitCode).toBe(0);
      expect(shellRuns[0]?.outputTruncated).toBe(true);
      expect(Buffer.byteLength(shellRuns[0]?.stdout ?? "", "utf8")).toBeLessThanOrEqual(65_536);

      // 5. Duplicate execution guard + timeout process-group kill (no orphan sleep!)
      const pidFile = join(wsDir, "child.pid");
      const slowRes = await app.request("/api/plugins/scheduled-tasks/projects/prj_a/tasks", {
        method: "POST",
        headers: jsonHeaders,
        body: JSON.stringify({
          name: "Slow Timeout Task",
          kind: "shell_command",
          schedule: "@hourly",
          timeoutSeconds: 1,
          command: `sleep 30 & echo $! > "${pidFile}"; wait`,
        }),
      });
      expect(slowRes.status).toBe(201);
      const slowTask = ((await slowRes.json()) as { task: ScheduledTask }).task;

      const r1 = (
        (await (
          await app.request(`/api/plugins/scheduled-tasks/tasks/${slowTask.id}/run`, {
            method: "POST",
          })
        ).json()) as { run: ScheduledTaskRun }
      ).run;
      expect(r1.status).toBe("running");

      // Second trigger while first is active MUST record "skipped" without starting a duplicate!
      const r2 = (
        (await (
          await app.request(`/api/plugins/scheduled-tasks/tasks/${slowTask.id}/run`, {
            method: "POST",
          })
        ).json()) as { run: ScheduledTaskRun }
      ).run;
      expect(r2.status).toBe("skipped");
      expect(r2.error).toBe("previous run still active");

      // Wait for timeout kill & verify child `sleep 30` PID is dead!
      const childPid = await waitFor(
        () => {
          try {
            const raw = readFileSync(pidFile, "utf8").trim();
            return raw ? Number(raw) : 0;
          } catch {
            return 0;
          }
        },
        (p) => p > 0,
        2_000,
      );
      expect(childPid).toBeGreaterThan(0);

      await getScheduler()?.waitForActiveRuns(4_000);
      expect(isPidAlive(childPid)).toBe(false);

      const slowRuns = (
        (await (
          await app.request(`/api/plugins/scheduled-tasks/tasks/${slowTask.id}/runs`)
        ).json()) as { runs: ScheduledTaskRun[] }
      ).runs;
      const finishedSlow = slowRuns.find((r) => r.id === r1.id);
      expect(finishedSlow?.status).toBe("failed");
      expect(finishedSlow?.error).toBe("command timed out");

      // 6. Reload cleans old timers + recovers stale 'running' rows; stop kills running child & unmounts routes
      const prevScheduler = getScheduler();
      expect(prevScheduler?.activeTimerCount).toBeGreaterThan(0);
      // Inject a simulated crash-leftover running row directly into p_scheduler_runs
      host.db.forPlugin("scheduled-tasks", { tablePrefix: "p_scheduler_" }).run(
        `INSERT INTO p_scheduler_runs (id, task_id, org_id, project_id, kind, trigger, started_at, status, error)
           VALUES ('trn_stale_crash', ?, 'org_a', 'prj_a', 'shell_command', 'scheduled', ?, 'running', '')`,
        shellTask.id,
        now - 60_000,
      );

      await host.engine.reloadPlugin("scheduled-tasks", plugin);
      expect(prevScheduler?.activeTimerCount).toBe(0);
      expect(getScheduler()?.activeTimerCount).toBe(4);

      const afterReloadRuns = (
        (await (
          await app.request(`/api/plugins/scheduled-tasks/tasks/${shellTask.id}/runs`)
        ).json()) as { runs: ScheduledTaskRun[] }
      ).runs;
      const recovered = afterReloadRuns.find((r) => r.id === "trn_stale_crash");
      expect(recovered?.status).toBe("failed");
      expect(recovered?.error).toContain("restart");

      // Start a long shell run, then stopPlugin -> child PID killed & route returns 404!
      const stopPidFile = join(wsDir, "stop-child.pid");
      const stopTaskRes = await app.request("/api/plugins/scheduled-tasks/projects/prj_a/tasks", {
        method: "POST",
        headers: jsonHeaders,
        body: JSON.stringify({
          name: "Kill On Stop",
          kind: "shell_command",
          schedule: "@daily",
          command: `sleep 30 & echo $! > "${stopPidFile}"; wait`,
        }),
      });
      const stopTask = ((await stopTaskRes.json()) as { task: ScheduledTask }).task;
      await app.request(`/api/plugins/scheduled-tasks/tasks/${stopTask.id}/run`, {
        method: "POST",
      });
      const stopChildPid = await waitFor(
        () => {
          try {
            const raw = readFileSync(stopPidFile, "utf8").trim();
            return raw ? Number(raw) : 0;
          } catch {
            return 0;
          }
        },
        (p) => p > 0,
        2_000,
      );
      expect(stopChildPid).toBeGreaterThan(0);

      await host.engine.stopPlugin("scheduled-tasks");
      expect(getScheduler()?.activeTimerCount).toBe(0);
      expect(isPidAlive(stopChildPid)).toBe(false);
      expect((await app.request("/api/plugins/scheduled-tasks/projects/prj_a/tasks")).status).toBe(
        404,
      );
    } finally {
      await host.close();
      rmSync(wsDir, { recursive: true, force: true });
    }
  });

  test("blocks shell tasks for everyone when shellEnabled is false", async () => {
    const wsDir = mkdtempSync(join(tmpdir(), "agentx-sched-noshell-"));
    const now = Date.now();
    const owner: User = {
      id: "usr_owner",
      username: "alice",
      displayName: "Alice",
      createdAt: now,
      updatedAt: now,
    };
    const wsA: Workspace = {
      id: "ws_a",
      orgId: "org_a",
      type: "local",
      name: "WS A",
      path: wsDir,
      config: {},
      createdBy: owner.id,
      createdAt: now,
      updatedAt: now,
    };
    const projA: Project = {
      id: "prj_a",
      orgId: "org_a",
      name: "Alpha",
      workspaceId: wsA.id,
      createdBy: owner.id,
      createdAt: now,
      updatedAt: now,
    };
    const activeUser: { current: User | null } = { current: owner };
    const { host, app } = createHarness({
      workspaces: [wsA],
      projects: [projA],
      channels: [],
      agents: [],
      membersByConv: {},
      orgsByUser: {
        usr_owner: [{ id: "org_a", name: "Org A", role: "owner", createdAt: now, updatedAt: now }],
      },
      activeUser,
      shellEnabled: false,
    });

    try {
      await host.start();
      const res = await app.request("/api/plugins/scheduled-tasks/projects/prj_a/tasks", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: "Disabled Shell",
          kind: "shell_command",
          schedule: "@daily",
          command: "echo blocked",
        }),
      });
      expect(res.status).toBe(403);
    } finally {
      await host.close();
      rmSync(wsDir, { recursive: true, force: true });
    }
  });
});
