import type { KernelApiRoutes } from "@agentx/kernel";
import type {
  Agent,
  AgentProviderLimits,
  ConversationType,
  Message,
  PluginConfigScopeType,
  Thread,
  UserPreferences,
} from "@agentx/protocol";
import { hc } from "hono/client";
import {
  downloadAttachment,
  fetchAttachmentBlob,
  uploadMultipartWithProgress,
} from "./attachments.ts";
import { formatHttpErrorMessage } from "./httpError.ts";
import type {
  AgentPatchBody,
  ChannelPatchBody,
  ConversationMemberInput,
  CreateThreadOptions,
  ProcessItemDetail,
  ProjectPatchBody,
  SendMessageOptions,
  SubagentStopRequest,
  ThreadPatchBody,
} from "./types.ts";

export type {
  AgentPatchBody,
  ChannelPatchBody,
  ConversationMemberInput,
  CreateThreadOptions,
  ProcessItemDetail,
  ProjectPatchBody,
  SendMessageOptions,
  SubagentStopRequest,
  ThreadPatchBody,
  UploadProgress,
} from "./types.ts";

async function unwrapJson<T>(res: {
  ok: boolean;
  status: number;
  text(): Promise<string>;
  json(): Promise<T>;
}): Promise<T> {
  if (!res.ok) {
    const errText = await res.text();
    throw new Error(formatHttpErrorMessage(res.status, errText));
  }
  return res.json();
}

async function unwrapVoid(res: {
  ok: boolean;
  status: number;
  text(): Promise<string>;
}): Promise<void> {
  if (!res.ok) {
    const errText = await res.text();
    throw new Error(formatHttpErrorMessage(res.status, errText));
  }
}

function defaultBaseUrl(): string {
  if (typeof window !== "undefined" && window.location?.origin) {
    return window.location.origin;
  }
  return "http://localhost";
}

export function createApiClient(
  getToken: () => string | null,
  baseUrl = defaultBaseUrl(),
  customFetch?: typeof fetch,
) {
  const fetcher = customFetch ?? fetch;
  const authedFetch = (input: string | Request | URL, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    const token = getToken();
    if (token) headers.set("authorization", `Bearer ${token}`);
    return fetcher(input, { ...init, headers });
  };
  const rpc = hc<KernelApiRoutes>(baseUrl, { fetch: authedFetch });
  const core = rpc.api.core;
  const normalizedBase = baseUrl.replace(/\/+$/, "");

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
    preferences: async () => unwrapJson(await core.me.preferences.$get()),
    updatePreferences: async (patch: Partial<UserPreferences>) =>
      unwrapJson(await core.me.preferences.$put({ json: patch })),
    orgs: async () => unwrapJson(await core.orgs.$get()),
    workspaces: async (orgId: string) =>
      unwrapJson(await core.orgs[":orgId"].workspaces.$get({ param: { orgId } })),
    createWorkspace: async (orgId: string, body: { name: string; path: string; type?: string }) =>
      unwrapJson(await core.orgs[":orgId"].workspaces.$post({ param: { orgId }, json: body })),
    projects: async (orgId: string) =>
      unwrapJson(await core.orgs[":orgId"].projects.$get({ param: { orgId } })),
    createProject: async (orgId: string, body: { name: string; workspaceId: string }) =>
      unwrapJson(await core.orgs[":orgId"].projects.$post({ param: { orgId }, json: body })),
    updateProject: async (projectId: string, body: ProjectPatchBody) =>
      unwrapJson(await core.projects[":projectId"].$patch({ param: { projectId }, json: body })),
    deleteProject: async (projectId: string) =>
      unwrapVoid(await core.projects[":projectId"].$delete({ param: { projectId } })),
    projectSearch: async (projectId: string, q: string, limit = 30) =>
      unwrapJson(
        await core.projects[":projectId"].search.$get({
          param: { projectId },
          query: { q, limit },
        }),
      ),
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
    updateAgent: async (agentId: string, body: AgentPatchBody): Promise<Agent> => {
      if (body.handle !== undefined) {
        const res = await authedFetch(
          `${normalizedBase}/api/core/agents/${encodeURIComponent(agentId)}`,
          {
            method: "PATCH",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body),
          },
        );
        return unwrapJson<Agent>(res);
      }
      const { handle: _handle, ...rest } = body;
      return unwrapJson(await core.agents[":agentId"].$patch({ param: { agentId }, json: rest }));
    },
    deleteAgent: async (agentId: string) =>
      unwrapVoid(await core.agents[":agentId"].$delete({ param: { agentId } })),
    agentEnv: async (agentId: string, signal: AbortSignal): Promise<Record<string, string>> =>
      unwrapJson(
        await core.agents[":agentId"].env.$get({ param: { agentId } }, { init: { signal } }),
      ),
    agentLimits: async (
      agentId: string,
      opts?: { force?: boolean },
    ): Promise<AgentProviderLimits> => {
      if (opts?.force) {
        const res = await authedFetch(
          `${normalizedBase}/api/core/agents/${encodeURIComponent(agentId)}/limits?force=true`,
        );
        return unwrapJson<AgentProviderLimits>(res);
      }
      return unwrapJson(await core.agents[":agentId"].limits.$get({ param: { agentId } }));
    },
    agentChannels: async (agentId: string) =>
      unwrapJson(await core.agents[":agentId"].channels.$get({ param: { agentId } })),
    channels: async (projectId: string) =>
      unwrapJson(await core.projects[":projectId"].channels.$get({ param: { projectId } })),
    createChannel: async (projectId: string, body: { name: string; type: "text" | "forum" }) =>
      unwrapJson(
        await core.projects[":projectId"].channels.$post({ param: { projectId }, json: body }),
      ),
    updateChannel: async (channelId: string, body: ChannelPatchBody) =>
      unwrapJson(await core.channels[":channelId"].$patch({ param: { channelId }, json: body })),
    archiveChannel: async (channelId: string) =>
      unwrapVoid(await core.channels[":channelId"].$delete({ param: { channelId } })),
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
    createThread: async (channelId: string, titleOrOpts: string | CreateThreadOptions) => {
      const opts = typeof titleOrOpts === "string" ? { title: titleOrOpts } : titleOrOpts;
      if (opts.files && opts.files.length > 0) {
        const form = new FormData();
        form.append("title", opts.title);
        if (opts.body) form.append("body", opts.body);
        for (const f of opts.files) form.append("files", f);
        return uploadMultipartWithProgress<Thread & { thread: Thread; message?: Message }>({
          url: `${normalizedBase}/api/core/channels/${encodeURIComponent(channelId)}/threads`,
          formData: form,
          token: getToken(),
          onUploadProgress: opts.onUploadProgress,
          signal: opts.signal,
        });
      }
      return unwrapJson(
        await core.channels[":channelId"].threads.$post({
          param: { channelId },
          json: { title: opts.title, ...(opts.body ? { body: opts.body } : {}) },
        }),
      );
    },
    updateThread: async (threadId: string, body: ThreadPatchBody) =>
      unwrapJson(await core.threads[":threadId"].$patch({ param: { threadId }, json: body })),
    archiveThread: async (threadId: string) =>
      unwrapVoid(await core.threads[":threadId"].$delete({ param: { threadId } })),
    exportThreadMarkdown: async (threadId: string, includeProcess = false): Promise<string> => {
      const qs = includeProcess ? "format=markdown&process=1" : "format=markdown";
      const res = await authedFetch(
        `${normalizedBase}/api/core/threads/${encodeURIComponent(threadId)}/export?${qs}`,
      );
      if (!res.ok) {
        const errText = await res.text();
        throw new Error(formatHttpErrorMessage(res.status, errText));
      }
      return res.text();
    },
    channelMembers: async (channelId: string) =>
      unwrapJson(await core.channels[":channelId"].members.$get({ param: { channelId } })),
    setChannelMembers: async (channelId: string, members: ConversationMemberInput[]) =>
      unwrapJson(
        await core.channels[":channelId"].members.$put({
          param: { channelId },
          json: { members },
        }),
      ),
    threadMembers: async (threadId: string) =>
      unwrapJson(await core.threads[":threadId"].members.$get({ param: { threadId } })),
    setThreadMembers: async (threadId: string, members: ConversationMemberInput[]) =>
      unwrapJson(
        await core.threads[":threadId"].members.$put({
          param: { threadId },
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
    sendMessage: async (
      type: ConversationType,
      id: string,
      body: string,
      opts?: SendMessageOptions,
    ): Promise<Message> => {
      if (opts?.files && opts.files.length > 0) {
        const form = new FormData();
        form.append("body", body);
        if (opts.replyToId) form.append("replyToId", opts.replyToId);
        for (const f of opts.files) form.append("files", f);
        return uploadMultipartWithProgress<Message>({
          url: `${normalizedBase}/api/core/conversations/${encodeURIComponent(type)}/${encodeURIComponent(id)}/messages`,
          formData: form,
          token: getToken(),
          onUploadProgress: opts.onUploadProgress,
          signal: opts.signal,
        });
      }
      return unwrapJson(
        await core.conversations[":type"][":id"].messages.$post({
          param: { type, id },
          json: {
            body,
            ...(opts?.replyToId !== undefined ? { replyToId: opts.replyToId } : {}),
          },
        }),
      );
    },
    updateMessage: async (messageId: string, body: string) =>
      unwrapJson(
        await core.messages[":messageId"].$patch({ param: { messageId }, json: { body } }),
      ),
    deleteMessage: async (messageId: string) =>
      unwrapVoid(await core.messages[":messageId"].$delete({ param: { messageId } })),
    processItemDetail: async (messageId: string, index: number): Promise<ProcessItemDetail> =>
      unwrapJson(
        await core.messages[":messageId"]["process-items"][":index"].$get({
          param: { messageId, index: String(index) },
        }),
      ),
    fetchAttachmentBlob: (attachmentId: string, signal?: AbortSignal) =>
      fetchAttachmentBlob(normalizedBase, attachmentId, getToken, customFetch, signal),
    downloadAttachment: (attachment: { id: string; filename?: string }) =>
      downloadAttachment(normalizedBase, attachment, getToken, customFetch),
    retryRun: async (type: ConversationType, id: string, messageId?: string) =>
      unwrapJson(
        await core.conversations[":type"][":id"].retry.$post({
          param: { type, id },
          json: messageId ? { messageId } : {},
        }),
      ),
    conversationContext: async (type: ConversationType, id: string) =>
      unwrapJson(await core.conversations[":type"][":id"].context.$get({ param: { type, id } })),
    conversationSkills: async (type: ConversationType, id: string) =>
      unwrapJson(await core.conversations[":type"][":id"].skills.$get({ param: { type, id } })),
    stopSubagent: async (type: ConversationType, id: string, body: SubagentStopRequest) =>
      unwrapJson(
        await core.conversations[":type"][":id"].subagents.stop.$post({
          param: { type, id },
          json: body,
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
    mcpSetup: async () => unwrapJson(await core.mcp.setup.$get()),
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

export type ApiClient = ReturnType<typeof createApiClient>;
