import { hc } from "@agentx/plugin-sdk/http";
import type { NotesRoutes } from "../server/routes.ts";

export function createNotesClient(
  baseUrl = "/api/plugins/example-notes",
  token?: string,
  orgId?: string,
) {
  return hc<NotesRoutes>(baseUrl, {
    fetch: (input: string | Request | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      if (token) headers.set("authorization", `Bearer ${token}`);
      if (orgId) headers.set("x-agentx-org-id", orgId);
      return fetch(input, { ...init, headers });
    },
  });
}
