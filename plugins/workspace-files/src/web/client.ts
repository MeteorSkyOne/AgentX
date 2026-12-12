import { hc } from "@agentx/plugin-sdk/http";
import type { WorkspaceFilesRoutes } from "../server/routes.ts";

export function createWorkspaceFilesClient(
  baseUrl = "/api/plugins/workspace-files",
  token?: string | null,
) {
  return hc<WorkspaceFilesRoutes>(baseUrl, {
    fetch: (input: string | Request | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      if (token) headers.set("authorization", `Bearer ${token}`);
      return fetch(input, { ...init, headers });
    },
  });
}
