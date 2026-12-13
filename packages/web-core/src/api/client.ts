import type { KernelApiRoutes } from "@agentx/kernel";
import type { ConversationType, PluginConfigScopeType } from "@agentx/protocol";
import { hc } from "hono/client";

async function unwrapJson<T>(res: {
  ok: boolean;
  status: number;
  text(): Promise<string>;
  json(): Promise<T>;
}): Promise<T> {
  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`HTTP ${res.status}: ${errText}`);
  }
  return res.json();
}

function defaultBaseUrl(): string {
  if (typeof window !== "undefined" && window.location?.origin) {
    return window.location.origin;
  }
  return "http://localhost";
}

/**
 * Strongly-typed Kernel API client backed directly by Hono RPC (`hc<KernelApiRoutes>`).
 * All endpoint paths, JSON request bodies, query parameters, and response types are
 * inferred end-to-end from `@agentx/kernel`'s Hono route tree with zero manual casts.
 */
export function createApiClient(
  getToken: () => string | null,
  baseUrl = defaultBaseUrl(),
  customFetch?: typeof fetch,
) {
  const fetcher = customFetch ?? fetch;
  const rpc = hc<KernelApiRoutes>(baseUrl, {
    fetch: (input: string | Request | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      const token = getToken();
      if (token) headers.set("authorization", `Bearer ${token}`);
      return fetcher(input, { ...init, headers });
    },
  });

  const core = rpc.api.core;

  return {
    rpc,
    authStatus: async () => unwrapJson(await core.auth.status.$get()),
    setupAdmin: async (body: {
      setupToken: string;
      username: string;
      displayName: string;
      password: string;
      orgName?: string;
    }) => unwrapJson(await core.auth.setup.$post({ json: body })),
    login: async (username: string, password: string) =>
      unwrapJson(await core.auth.login.$post({ json: { username, password } })),
    logout: async () => unwrapJson(await core.auth.logout.$post()),
    me: async () => unwrapJson(await core.me.$get()),
    orgs: async () => unwrapJson(await core.orgs.$get()),
    workspaces: async (orgId: string) =>
      unwrapJson(await core.orgs[":orgId"].workspaces.$get({ param: { orgId } })),
    createWorkspace: async (orgId: string, body: { name: string; path: string; type?: string }) =>
      unwrapJson(await core.orgs[":orgId"].workspaces.$post({ param: { orgId }, json: body })),
    projects: async (orgId: string) =>
      unwrapJson(await core.orgs[":orgId"].projects.$get({ param: { orgId } })),
    createProject: async (orgId: string, body: { name: string; workspaceId: string }) =>
      unwrapJson(await core.orgs[":orgId"].projects.$post({ param: { orgId }, json: body })),
    agents: async (orgId: string) =>
      unwrapJson(await core.orgs[":orgId"].agents.$get({ param: { orgId } })),
    createAgent: async (
      orgId: string,
      body: {
        kind: string;
        name: string;
        handle: string;
        configWorkspaceId: string;
        defaultWorkspaceId?: string | null;
        description?: string;
        systemPrompt?: string;
      },
    ) => unwrapJson(await core.orgs[":orgId"].agents.$post({ param: { orgId }, json: body })),
    channels: async (projectId: string) =>
      unwrapJson(await core.projects[":projectId"].channels.$get({ param: { projectId } })),
    createChannel: async (projectId: string, body: { name: string; type: "text" | "forum" }) =>
      unwrapJson(
        await core.projects[":projectId"].channels.$post({ param: { projectId }, json: body }),
      ),
    updateChannelSettings: async (
      channelId: string,
      settings: { teamMaxBatches?: number; teamMaxRuns?: number },
    ) =>
      unwrapJson(
        await core.channels[":channelId"].settings.$patch({
          param: { channelId },
          json: settings,
        }),
      ),
    threads: async (channelId: string) =>
      unwrapJson(await core.channels[":channelId"].threads.$get({ param: { channelId } })),
    createThread: async (channelId: string, title: string) =>
      unwrapJson(
        await core.channels[":channelId"].threads.$post({
          param: { channelId },
          json: { title },
        }),
      ),
    channelMembers: async (channelId: string) =>
      unwrapJson(await core.channels[":channelId"].members.$get({ param: { channelId } })),
    setChannelMembers: async (
      channelId: string,
      members: Array<{ agentId: string; runWorkspaceId?: string | null }>,
    ) =>
      unwrapJson(
        await core.channels[":channelId"].members.$put({
          param: { channelId },
          json: { members },
        }),
      ),
    messages: async (
      type: ConversationType,
      id: string,
      query?: { limit?: number; before?: string },
    ) =>
      unwrapJson(
        await core.conversations[":type"][":id"].messages.$get({
          param: { type, id },
          query: {
            ...(query?.limit !== undefined ? { limit: query.limit } : {}),
            ...(query?.before ? { before: query.before } : {}),
          },
        }),
      ),
    sendMessage: async (type: ConversationType, id: string, body: string) =>
      unwrapJson(
        await core.conversations[":type"][":id"].messages.$post({
          param: { type, id },
          json: { body },
        }),
      ),
    activeRuns: async (type: ConversationType, id: string) =>
      unwrapJson(
        await core.conversations[":type"][":id"]["active-runs"].$get({ param: { type, id } }),
      ),
    queuedPrompts: async (type: ConversationType, id: string) =>
      unwrapJson(await core.conversations[":type"][":id"].queue.$get({ param: { type, id } })),
    steerQueuedPrompt: async (type: ConversationType, id: string, queueId: string) =>
      unwrapJson(
        await core.conversations[":type"][":id"].queue[":queueId"].steer.$post({
          param: { type, id, queueId },
        }),
      ),
    deleteQueuedPrompt: async (type: ConversationType, id: string, queueId: string) =>
      unwrapJson(
        await core.conversations[":type"][":id"].queue[":queueId"].$delete({
          param: { type, id, queueId },
        }),
      ),
    pendingInputRequests: async (type: ConversationType, id: string) =>
      unwrapJson(
        await core.conversations[":type"][":id"]["input-requests"].$get({ param: { type, id } }),
      ),
    respondToQuestion: async (
      type: ConversationType,
      id: string,
      questionId: string,
      answer: string,
    ) =>
      unwrapJson(
        await core.conversations[":type"][":id"]["input-response"].$post({
          param: { type, id },
          json: { questionId, answer },
        }),
      ),
    cancelRun: async (type: ConversationType, id: string, agentId?: string) =>
      unwrapJson(
        await core.conversations[":type"][":id"].cancel.$post({
          param: { type, id },
          json: agentId ? { agentId } : {},
        }),
      ),
    backgroundTasks: async (type: ConversationType, id: string) =>
      unwrapJson(
        await core.conversations[":type"][":id"]["background-tasks"].$get({ param: { type, id } }),
      ),
    backgroundTaskOutput: async (
      type: ConversationType,
      id: string,
      agentId: string,
      taskId: string,
    ) =>
      unwrapJson(
        await core.conversations[":type"][":id"]["background-tasks"][":agentId"][
          ":taskId"
        ].output.$get({
          param: { type, id, agentId, taskId },
        }),
      ),
    stopBackgroundTask: async (
      type: ConversationType,
      id: string,
      agentId: string,
      taskId: string,
    ) =>
      unwrapJson(
        await core.conversations[":type"][":id"]["background-tasks"][":agentId"][
          ":taskId"
        ].stop.$post({
          param: { type, id, agentId, taskId },
        }),
      ),
    runtimes: async () => unwrapJson(await core.runtimes.$get()),
    commands: async () => unwrapJson(await core.commands.$get()),
    plugins: async () => unwrapJson(await core.plugins.$get()),
    enablePlugin: async (id: string) =>
      unwrapJson(await core.plugins[":id"].enable.$post({ param: { id: encodeURIComponent(id) } })),
    disablePlugin: async (id: string) =>
      unwrapJson(
        await core.plugins[":id"].disable.$post({ param: { id: encodeURIComponent(id) } }),
      ),
    reloadPlugin: async (id: string) =>
      unwrapJson(await core.plugins[":id"].reload.$post({ param: { id: encodeURIComponent(id) } })),
    pluginConfig: async (id: string, scopeType: PluginConfigScopeType, scopeId = "") =>
      unwrapJson(
        await core.plugins[":id"].config.$get({
          param: { id: encodeURIComponent(id) },
          query: { scopeType, scopeId },
        }),
      ),
    savePluginConfig: async (
      id: string,
      scopeType: PluginConfigScopeType,
      scopeId: string,
      config: Record<string, unknown>,
    ) =>
      unwrapJson(
        await core.plugins[":id"].config.$put({
          param: { id: encodeURIComponent(id) },
          json: { scopeType, scopeId, config },
        }),
      ),
  };
}
