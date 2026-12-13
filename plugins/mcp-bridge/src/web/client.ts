import { hc } from "hono/client";
import type {
  CreateDownstreamServerInput,
  DownstreamServerPublicView,
  McpBridgeOverviewResponse,
  McpPolicy,
  ToggleToolPolicyInput,
  UpdateDownstreamServerInput,
} from "../schema.ts";
import type { McpBridgeRoutes } from "../server/routes.ts";

export class McpBridgeApiError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "McpBridgeApiError";
    this.status = status;
  }
}

type JsonResponseLike = {
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
};

async function readErrorMessage(res: JsonResponseLike): Promise<string> {
  try {
    const data = (await res.json()) as { error?: string; message?: string };
    if (typeof data.message === "string" && data.message.trim()) return data.message;
    if (typeof data.error === "string" && data.error.trim()) return data.error;
  } catch {
    // ignore non-JSON body
  }
  return `Request failed (${res.status})`;
}

async function parseJsonOrThrow<T>(res: JsonResponseLike): Promise<T> {
  if (!res.ok) {
    throw new McpBridgeApiError(res.status, await readErrorMessage(res));
  }
  return (await res.json()) as T;
}

export function createMcpBridgeClient(
  getToken: () => string | null,
  baseUrl = "/api/plugins/mcp-bridge",
) {
  const rpc = hc<McpBridgeRoutes>(baseUrl, {
    fetch: (input: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      const token = getToken();
      if (token) headers.set("Authorization", `Bearer ${token}`);
      return fetch(input, { ...init, headers });
    },
  });

  return {
    async getOverview(projectId: string, signal?: AbortSignal): Promise<McpBridgeOverviewResponse> {
      const res = await rpc.projects[":projectId"].overview.$get(
        { param: { projectId } },
        { init: { signal } },
      );
      return parseJsonOrThrow<McpBridgeOverviewResponse>(res);
    },

    async updateProjectPolicy(projectId: string, policy: McpPolicy): Promise<McpPolicy> {
      const res = await rpc.projects[":projectId"].policy.$put(
        { param: { projectId } },
        {
          init: {
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(policy),
          },
        },
      );
      const data = await parseJsonOrThrow<{ policy: McpPolicy }>(res);
      return data.policy;
    },

    async toggleProjectTool(projectId: string, input: ToggleToolPolicyInput): Promise<McpPolicy> {
      const res = await rpc.projects[":projectId"].policy.tools.$patch(
        { param: { projectId } },
        {
          init: {
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(input),
          },
        },
      );
      const data = await parseJsonOrThrow<{ policy: McpPolicy }>(res);
      return data.policy;
    },

    async updateAgentPolicy(
      projectId: string,
      agentId: string,
      policy: McpPolicy,
    ): Promise<{ agentId: string; mcpConfig: McpPolicy | null }> {
      const res = await rpc.projects[":projectId"].agents[":agentId"].policy.$put(
        { param: { projectId, agentId } },
        {
          init: {
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(policy),
          },
        },
      );
      return parseJsonOrThrow<{ agentId: string; mcpConfig: McpPolicy | null }>(res);
    },

    async toggleAgentTool(
      projectId: string,
      agentId: string,
      input: ToggleToolPolicyInput,
    ): Promise<{ agentId: string; mcpConfig: McpPolicy | null }> {
      const res = await rpc.projects[":projectId"].agents[":agentId"].policy.tools.$patch(
        { param: { projectId, agentId } },
        {
          init: {
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(input),
          },
        },
      );
      return parseJsonOrThrow<{ agentId: string; mcpConfig: McpPolicy | null }>(res);
    },

    async createServer(
      projectId: string,
      input: CreateDownstreamServerInput,
    ): Promise<DownstreamServerPublicView> {
      const res = await rpc.projects[":projectId"].servers.$post(
        { param: { projectId } },
        {
          init: {
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(input),
          },
        },
      );
      const data = await parseJsonOrThrow<{ server: DownstreamServerPublicView }>(res);
      return data.server;
    },

    async updateServer(
      serverId: string,
      patch: UpdateDownstreamServerInput,
    ): Promise<DownstreamServerPublicView> {
      const res = await rpc.servers[":serverId"].$patch(
        { param: { serverId } },
        {
          init: {
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(patch),
          },
        },
      );
      const data = await parseJsonOrThrow<{ server: DownstreamServerPublicView }>(res);
      return data.server;
    },

    async restartServer(serverId: string): Promise<DownstreamServerPublicView> {
      const res = await rpc.servers[":serverId"].restart.$post({ param: { serverId } });
      const data = await parseJsonOrThrow<{ server: DownstreamServerPublicView }>(res);
      return data.server;
    },

    async deleteServer(serverId: string): Promise<void> {
      const res = await rpc.servers[":serverId"].$delete({ param: { serverId } });
      await parseJsonOrThrow<{ deleted: true }>(res);
    },
  };
}

export type McpBridgeClient = ReturnType<typeof createMcpBridgeClient>;
