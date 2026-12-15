import { describe, expect, test } from "bun:test";
import type {
  Agent,
  AuthServiceContract,
  Channel,
  ChatServiceContract,
  Message,
  OrchestratorServiceContract,
  Project,
  Thread,
  User,
  Workspace,
} from "@agentx/plugin-sdk";
import { createTestHost } from "@agentx/plugin-sdk/testing";
import { Hono } from "hono";
import type { ScheduledTask, ScheduledTaskRun } from "../src/schema.ts";
import { executeAgentOrForumTask } from "../src/server/executor.ts";
import { createScheduledTasksPlugin, type ScheduledTaskScheduler } from "../src/server/index.ts";

function makeBaseChat(): {
  project: Project;
  textChannel: Channel;
  forumChannel: Channel;
  agent: Agent;
  agent2: Agent;
  workspace: Workspace;
  chat: ChatServiceContract;
} {
  const project: Project = {
    id: "prj_1",
    orgId: "org_1",
    name: "Main",
    workspaceId: "ws_1",
    createdBy: "usr_1",
    createdAt: 1000,
    updatedAt: 1000,
  };
  const textChannel: Channel = {
    id: "ch_txt",
    orgId: "org_1",
    projectId: "prj_1",
    name: "general",
    type: "text",
    settings: { teamMaxBatches: 3, teamMaxRuns: 8 },
    archivedAt: null,
    createdAt: 1000,
    updatedAt: 1000,
  };
  const forumChannel: Channel = {
    id: "ch_frm",
    orgId: "org_1",
    projectId: "prj_1",
    name: "updates",
    type: "forum",
    settings: { teamMaxBatches: 3, teamMaxRuns: 8 },
    archivedAt: null,
    createdAt: 1000,
    updatedAt: 1000,
  };
  const agent: Agent = {
    id: "agt_1",
    orgId: "org_1",
    name: "Coder",
    handle: "coder",
    kind: "claude",
    description: "",
    model: "",
    effort: "",
    systemPrompt: "",
    systemPromptMode: "append",
    configWorkspaceId: "ws_1",
    defaultWorkspaceId: "ws_1",
    flags: { enabled: true, fastMode: false, yoloMode: false },
    env: {},
    mcpConfig: { disabledTools: [], disabledPlugins: [] },
    runtimeConfig: {},
    createdAt: 1000,
    updatedAt: 1000,
  };
  const agent2: Agent = {
    ...agent,
    id: "agt_2",
    name: "Reviewer",
    handle: "reviewer",
  };
  const workspace: Workspace = {
    id: "ws_1",
    orgId: "org_1",
    type: "local",
    name: "Repo",
    path: "/tmp/repo",
    config: {},
    createdBy: "usr_1",
    createdAt: 1000,
    updatedAt: 1000,
  };

  const chat: ChatServiceContract = {
    getWorkspace: (id) => (id === "ws_1" ? workspace : null),
    listWorkspaces: () => [workspace],
    getProject: (id) => (id === "prj_1" ? project : null),
    listProjects: () => [project],
    getChannel: (id) => (id === "ch_txt" ? textChannel : id === "ch_frm" ? forumChannel : null),
    listChannels: () => [textChannel, forumChannel],
    getThread: () => null,
    listThreads: () => [],
    resolveConversationOrgId: (_t, id) => (id === "ch_txt" || id === "ch_frm" ? "org_1" : null),
    resolveConversationProject: (_t, id) => (id === "ch_txt" || id === "ch_frm" ? project : null),
    createThread: (input): Thread => ({
      id: "thr_1",
      orgId: input.orgId,
      projectId: input.projectId,
      channelId: input.channelId,
      title: input.title,
      createdBy: input.createdBy,
      archivedAt: null,
      createdAt: 1000,
      updatedAt: 1000,
    }),
    getAgent: (id) => (id === "agt_1" ? agent : id === "agt_2" ? agent2 : null),
    listAgents: () => [agent, agent2],
    resolveConversationMembers: (_t, id) =>
      id === "ch_txt" || id === "ch_frm"
        ? [
            { agent, runWorkspaceId: "ws_1" },
            { agent: agent2, runWorkspaceId: null },
          ]
        : [],
    setConversationMembers: () => {},
  };

  return { project, textChannel, forumChannel, agent, agent2, workspace, chat };
}

function makeTask(overrides: Partial<ScheduledTask> = {}): ScheduledTask {
  return {
    id: "tsk_1",
    orgId: "org_1",
    projectId: "prj_1",
    name: "Test",
    kind: "agent_prompt",
    enabled: true,
    schedule: "0 9 * * *",
    timezone: "UTC",
    conversationType: "channel",
    conversationId: "ch_txt",
    agentId: null,
    workspaceId: null,
    prompt: "Hello",
    command: "",
    postTitle: "",
    freshContext: false,
    notify: true,
    timeoutSeconds: 60,
    createdBy: "usr_1",
    lastRunId: null,
    lastRunStatus: null,
    lastRunAt: null,
    lastFinishedAt: null,
    nextRunAt: null,
    createdAt: 1000,
    updatedAt: 1000,
    ...overrides,
  };
}

function makeRun(): ScheduledTaskRun {
  return {
    id: "run_1",
    taskId: "tsk_1",
    orgId: "org_1",
    projectId: "prj_1",
    kind: "agent_prompt",
    trigger: "manual",
    scheduledFor: null,
    startedAt: 1000,
    finishedAt: null,
    status: "running",
    error: "",
    exitCode: null,
    stdout: "",
    stderr: "",
    outputTruncated: false,
    messageId: null,
    threadId: null,
  };
}

describe("@agentx/plugin-scheduled-tasks executor & routes coverage", () => {
  test("executeAgentOrForumTask covers mention routing, error branches, sendMessage fallback, and dispatch failures", async () => {
    const { chat } = makeBaseChat();
    const abortCtrl = new AbortController();
    abortCtrl.abort();

    // 1) Pre-aborted signal
    const aborted = await executeAgentOrForumTask({
      chat,
      task: makeTask(),
      run: makeRun(),
      signal: abortCtrl.signal,
      nowMs: 1000,
    });
    expect(aborted.error).toContain("canceled");

    // 2) Missing orchestrator & missing project
    const liveSignal = new AbortController().signal;
    const noOrch = await executeAgentOrForumTask({
      chat,
      task: makeTask(),
      run: makeRun(),
      signal: liveSignal,
      nowMs: 1000,
    });
    expect(noOrch.error).toContain("Orchestrator");

    const sendOnlyOrch: OrchestratorServiceContract = {
      waitForIdle: async () => true,
      sendMessage: async () =>
        ({
          id: "msg_fallback",
          orgId: "org_1",
          conversationType: "channel",
          conversationId: "ch_txt",
          senderType: "user",
          senderId: "usr_1",
          body: "Hello",
          createdAt: 1000,
        }) as unknown as Message,
    };

    const noProj = await executeAgentOrForumTask({
      chat,
      orchestrator: sendOnlyOrch,
      task: makeTask({ projectId: "missing" }),
      run: makeRun(),
      signal: liveSignal,
      nowMs: 1000,
    });
    expect(noProj.error).toContain("Target project");

    // 3) sendMessage fallback when dispatchMessage is absent + @mention resolution
    const fallbackOk = await executeAgentOrForumTask({
      chat,
      orchestrator: sendOnlyOrch,
      task: makeTask({ prompt: "Hi @reviewer check this" }),
      run: makeRun(),
      signal: liveSignal,
      nowMs: 1000,
    });
    expect(fallbackOk).toEqual({
      status: "completed",
      messageId: "msg_fallback",
      threadId: null,
      error: "",
    });

    // 4) Forum validation errors & explicit agent missing
    const missingForumId = await executeAgentOrForumTask({
      chat,
      orchestrator: sendOnlyOrch,
      task: makeTask({ kind: "forum_post", conversationId: null }),
      run: makeRun(),
      signal: liveSignal,
      nowMs: 1000,
    });
    expect(missingForumId.error).toContain("Target forum channel is missing");

    const wrongChannel = await executeAgentOrForumTask({
      chat,
      orchestrator: sendOnlyOrch,
      task: makeTask({ kind: "forum_post", conversationId: "ch_txt" }),
      run: makeRun(),
      signal: liveSignal,
      nowMs: 1000,
    });
    expect(wrongChannel.error).toContain("unavailable");

    const archivedForumChat: ChatServiceContract = {
      ...chat,
      getChannel: (id) =>
        id === "ch_frm"
          ? { ...makeBaseChat().forumChannel, archivedAt: 12345 }
          : chat.getChannel(id),
    };
    const archivedForum = await executeAgentOrForumTask({
      chat: archivedForumChat,
      orchestrator: sendOnlyOrch,
      task: makeTask({ kind: "forum_post", conversationId: "ch_frm" }),
      run: makeRun(),
      signal: liveSignal,
      nowMs: 1000,
    });
    expect(archivedForum.status).toBe("failed");
    expect(archivedForum.error).toContain("archived");

    const missingAgent = await executeAgentOrForumTask({
      chat,
      orchestrator: sendOnlyOrch,
      task: makeTask({ kind: "forum_post", conversationId: "ch_frm", agentId: "agt_none" }),
      run: makeRun(),
      signal: liveSignal,
      nowMs: 1000,
    });
    expect(missingAgent.error).toContain("no longer bound");

    const emptyMembersChat: ChatServiceContract = {
      ...chat,
      resolveConversationMembers: () => [],
      createThread: undefined,
    };
    const noAgentsForum = await executeAgentOrForumTask({
      chat: emptyMembersChat,
      orchestrator: sendOnlyOrch,
      task: makeTask({ kind: "forum_post", conversationId: "ch_frm" }),
      run: makeRun(),
      signal: liveSignal,
      nowMs: 1000,
    });
    expect(noAgentsForum.error).toContain("no enabled agents");

    const missingConv = await executeAgentOrForumTask({
      chat,
      orchestrator: sendOnlyOrch,
      task: makeTask({ conversationId: null }),
      run: makeRun(),
      signal: liveSignal,
      nowMs: 1000,
    });
    expect(missingConv.error).toContain("Target conversation is missing");

    const badConv = await executeAgentOrForumTask({
      chat,
      orchestrator: sendOnlyOrch,
      task: makeTask({ conversationId: "ch_missing" }),
      run: makeRun(),
      signal: liveSignal,
      nowMs: 1000,
    });
    expect(badConv.error).toContain("unavailable");

    const noMembersConv = await executeAgentOrForumTask({
      chat: emptyMembersChat,
      orchestrator: sendOnlyOrch,
      task: makeTask({ conversationId: "ch_txt" }),
      run: makeRun(),
      signal: liveSignal,
      nowMs: 1000,
    });
    expect(noMembersConv.error).toContain("no enabled agents");

    // 5) Forum explicit scope + dispatchMessage failure & empty results & abort mid-run
    let setMembersCalled = false;
    const forumChat: ChatServiceContract = {
      ...chat,
      setConversationMembers: () => {
        setMembersCalled = true;
      },
    };
    const failingDispatchOrch: OrchestratorServiceContract = {
      waitForIdle: async () => true,
      sendMessage: sendOnlyOrch.sendMessage,
      dispatchMessage: async (input) => {
        input.onMessageCreated?.({ id: "msg_disp" } as unknown as Message);
        return {
          message: { id: "msg_disp" } as unknown as Message,
          targetAgentIds: ["agt_1", "agt_2"],
          cancel: async () => {},
          completion: Promise.resolve([
            { agentId: "agt_1", status: "failed", error: "boom" },
            { agentId: "agt_2", status: "canceled" },
          ]),
        };
      },
    };
    const failedDispatch = await executeAgentOrForumTask({
      chat: forumChat,
      orchestrator: failingDispatchOrch,
      task: makeTask({
        kind: "forum_post",
        conversationId: "ch_frm",
        agentId: "agt_1",
        freshContext: true,
        notify: false,
      }),
      run: makeRun(),
      signal: liveSignal,
      nowMs: 1000,
    });
    expect(setMembersCalled).toBe(true);
    expect(failedDispatch.status).toBe("failed");
    expect(failedDispatch.error).toContain("agt_1: boom");
    expect(failedDispatch.error).toContain("agt_2: agent run canceled");

    const emptyDispatchOrch: OrchestratorServiceContract = {
      waitForIdle: async () => true,
      sendMessage: sendOnlyOrch.sendMessage,
      dispatchMessage: async () => ({
        message: { id: "msg_empty" } as unknown as Message,
        targetAgentIds: [],
        cancel: async () => {},
        completion: Promise.resolve([]),
      }),
    };
    const emptyDispatch = await executeAgentOrForumTask({
      chat,
      orchestrator: emptyDispatchOrch,
      task: makeTask(),
      run: makeRun(),
      signal: liveSignal,
      nowMs: 1000,
    });
    expect(emptyDispatch.error).toBe("no target agents executed");

    const cancelCtrl = new AbortController();
    const cancelOrch: OrchestratorServiceContract = {
      waitForIdle: async () => true,
      sendMessage: sendOnlyOrch.sendMessage,
      dispatchMessage: async () => {
        cancelCtrl.abort();
        return {
          message: { id: "msg_c" } as unknown as Message,
          targetAgentIds: ["agt_1"],
          cancel: async () => {},
          completion: Promise.resolve([{ agentId: "agt_1", status: "completed" }]),
        };
      },
    };
    const canceledRun = await executeAgentOrForumTask({
      chat,
      orchestrator: cancelOrch,
      task: makeTask(),
      run: makeRun(),
      signal: cancelCtrl.signal,
      nowMs: 1000,
    });
    expect(canceledRun.error).toContain("canceled");
  });

  test("routes cover targets, PATCH, DELETE, query validation, 404s, and removeTask timerGenerations cleanup", async () => {
    const host = createTestHost();
    const { chat } = makeBaseChat();
    const memberUser: User = {
      id: "usr_member",
      username: "member",
      displayName: "Member",
      createdAt: 1000,
      updatedAt: 1000,
    };
    const ownerUser: User = {
      id: "usr_owner",
      username: "owner",
      displayName: "Owner",
      createdAt: 1000,
      updatedAt: 1000,
    };
    let activeUser: User | null = ownerUser;

    const auth: AuthServiceContract = {
      isOrgMember: () => true,
      listOrganizationsForUser: (uid) => [
        {
          id: "org_1",
          name: "Org",
          createdAt: 1000,
          updatedAt: 1000,
          role: uid === "usr_owner" ? "owner" : "member",
        },
      ],
    };

    let schedulerRef: ScheduledTaskScheduler | null = null;
    const plugin = createScheduledTasksPlugin({
      shellEnabled: true,
      onSchedulerReady: (s) => {
        schedulerRef = s;
      },
    });
    host.engine.provideHostService("auth", auth);
    host.engine.provideHostService("chat", chat);
    host.engine.provideHostService("orchestrator", {
      waitForIdle: async () => true,
      sendMessage: async () => ({ id: "msg_1" }) as unknown as Message,
    });
    host.register(plugin);
    await host.start();

    const app = new Hono<{ Variables: { user?: User } }>();
    app.use("/api/plugins/*", async (c, next) => {
      if (activeUser) {
        c.set("user", activeUser);
      }
      await next();
    });
    app.route("/api/plugins", host.routers.createDispatcher());

    const targetsRes = await app.request("/api/plugins/scheduled-tasks/projects/prj_1/targets");
    expect(targetsRes.status).toBe(200);
    const targetsJson = (await targetsRes.json()) as {
      canManageShellTasks: boolean;
      agents: unknown[];
    };
    expect(targetsJson.canManageShellTasks).toBe(true);
    expect(targetsJson.agents.length).toBe(2);

    const missingProj = await app.request("/api/plugins/scheduled-tasks/projects/missing/tasks");
    expect(missingProj.status).toBe(404);

    const badCreate = await app.request("/api/plugins/scheduled-tasks/projects/prj_1/tasks", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "" }),
    });
    expect(badCreate.status).toBe(400);

    const createShell = await app.request("/api/plugins/scheduled-tasks/projects/prj_1/tasks", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: "Shell",
        kind: "shell_command",
        schedule: "0 9 * * *",
        command: "echo ok",
      }),
    });
    expect(createShell.status).toBe(201);
    const createdId = ((await createShell.json()) as { task: ScheduledTask }).task.id;

    // PATCH validation 400 + valid PATCH + 404
    const badPatch = await app.request(`/api/plugins/scheduled-tasks/tasks/${createdId}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "" }),
    });
    expect(badPatch.status).toBe(400);

    const okPatch = await app.request(`/api/plugins/scheduled-tasks/tasks/${createdId}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: "Shell v2",
        schedule: "0 * * * *",
        timezone: "UTC",
        freshContext: true,
        notify: false,
      }),
    });
    expect(okPatch.status).toBe(200);

    const missingPatch = await app.request("/api/plugins/scheduled-tasks/tasks/missing", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "x" }),
    });
    expect(missingPatch.status).toBe(404);

    // Invalid runs query limit
    const badLimit = await app.request(
      `/api/plugins/scheduled-tasks/tasks/${createdId}/runs?limit=0`,
    );
    expect(badLimit.status).toBe(400);

    // Non-admin 403 on shell PATCH & DELETE
    activeUser = memberUser;
    const memberPatch = await app.request(`/api/plugins/scheduled-tasks/tasks/${createdId}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ enabled: false }),
    });
    expect(memberPatch.status).toBe(403);

    const memberDelete = await app.request(`/api/plugins/scheduled-tasks/tasks/${createdId}`, {
      method: "DELETE",
    });
    expect(memberDelete.status).toBe(403);

    // Owner DELETE succeeds & unauth 401 & removeTask cleans timerGenerations
    activeUser = ownerUser;
    const ownerDelete = await app.request(`/api/plugins/scheduled-tasks/tasks/${createdId}`, {
      method: "DELETE",
    });
    expect(ownerDelete.status).toBe(200);
    const schedInternal = schedulerRef as unknown as {
      timerGenerations: Map<string, number>;
    } | null;
    expect(schedInternal?.timerGenerations.has(createdId)).toBe(false);

    activeUser = null;
    const unauth = await app.request("/api/plugins/scheduled-tasks/projects/prj_1/tasks");
    expect(unauth.status).toBe(401);

    await host.close();
  });
});
