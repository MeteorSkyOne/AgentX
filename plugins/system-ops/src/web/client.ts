import { hc } from "hono/client";
import type {
  SelfUpdateOverview,
  SelfUpdateSettings,
  ServerSettings,
  ServerSettingsUpdateInput,
  ToolUpdateSettings,
  ToolUpdatesOverview,
  ToolUpdateTarget,
} from "../../schema.ts";
import type { SystemOpsRoutes } from "../server/routes.ts";

export class SystemOpsApiError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "SystemOpsApiError";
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
    if (typeof data.error === "string" && data.error.trim()) return data.error;
    if (typeof data.message === "string" && data.message.trim()) return data.message;
  } catch {
    // ignore non-JSON body
  }
  return `Request failed (${res.status})`;
}

async function parseJsonOrThrow<T>(res: JsonResponseLike): Promise<T> {
  if (!res.ok) {
    throw new SystemOpsApiError(res.status, await readErrorMessage(res));
  }
  return (await res.json()) as T;
}

export function createSystemOpsClient(
  getToken: () => string | null,
  baseUrl = "/api/plugins/system-ops",
) {
  const rpc = hc<SystemOpsRoutes>(baseUrl, {
    fetch: (input: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      const token = getToken();
      if (token) headers.set("Authorization", `Bearer ${token}`);
      return fetch(input, { ...init, headers });
    },
  });

  const jsonInit = (payload: unknown): RequestInit => ({
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });

  return {
    async getServerSettings(orgId: string): Promise<ServerSettings> {
      const res = await rpc.orgs[":orgId"]["server-settings"].$get({ param: { orgId } });
      return parseJsonOrThrow<ServerSettings>(res);
    },

    async updateServerSettings(
      orgId: string,
      input: ServerSettingsUpdateInput,
    ): Promise<ServerSettings> {
      const res = await rpc.orgs[":orgId"]["server-settings"].$put(
        { param: { orgId } },
        { init: jsonInit(input) },
      );
      return parseJsonOrThrow<ServerSettings>(res);
    },

    async restartServer(orgId: string): Promise<{ restarting: boolean }> {
      const res = await rpc.orgs[":orgId"]["server-settings"].restart.$post({
        param: { orgId },
      });
      return parseJsonOrThrow<{ restarting: boolean }>(res);
    },

    async getToolUpdates(orgId: string): Promise<ToolUpdatesOverview> {
      const res = await rpc.orgs[":orgId"]["tool-updates"].$get({ param: { orgId } });
      return parseJsonOrThrow<ToolUpdatesOverview>(res);
    },

    async updateToolUpdateSettings(
      orgId: string,
      input: ToolUpdateSettings,
    ): Promise<ToolUpdatesOverview> {
      const res = await rpc.orgs[":orgId"]["tool-updates"].settings.$put(
        { param: { orgId } },
        { init: jsonInit(input) },
      );
      return parseJsonOrThrow<ToolUpdatesOverview>(res);
    },

    async checkToolUpdates(
      orgId: string,
      tool: ToolUpdateTarget = "all",
    ): Promise<ToolUpdatesOverview> {
      const res = await rpc.orgs[":orgId"]["tool-updates"].check.$post(
        { param: { orgId } },
        { init: jsonInit({ tool }) },
      );
      return parseJsonOrThrow<ToolUpdatesOverview>(res);
    },

    async runToolUpdates(
      orgId: string,
      tool: ToolUpdateTarget = "all",
    ): Promise<ToolUpdatesOverview> {
      const res = await rpc.orgs[":orgId"]["tool-updates"].update.$post(
        { param: { orgId } },
        { init: jsonInit({ tool }) },
      );
      return parseJsonOrThrow<ToolUpdatesOverview>(res);
    },

    async getSelfUpdate(orgId: string): Promise<SelfUpdateOverview> {
      const res = await rpc.orgs[":orgId"]["self-update"].$get({ param: { orgId } });
      return parseJsonOrThrow<SelfUpdateOverview>(res);
    },

    async updateSelfUpdateSettings(
      orgId: string,
      input: SelfUpdateSettings,
    ): Promise<SelfUpdateOverview> {
      const res = await rpc.orgs[":orgId"]["self-update"].settings.$put(
        { param: { orgId } },
        { init: jsonInit(input) },
      );
      return parseJsonOrThrow<SelfUpdateOverview>(res);
    },

    async checkSelfUpdate(orgId: string): Promise<SelfUpdateOverview> {
      const res = await rpc.orgs[":orgId"]["self-update"].check.$post({ param: { orgId } });
      return parseJsonOrThrow<SelfUpdateOverview>(res);
    },

    async runSelfUpdate(orgId: string): Promise<SelfUpdateOverview> {
      const res = await rpc.orgs[":orgId"]["self-update"].update.$post({ param: { orgId } });
      return parseJsonOrThrow<SelfUpdateOverview>(res);
    },
  };
}

export type SystemOpsClient = ReturnType<typeof createSystemOpsClient>;
