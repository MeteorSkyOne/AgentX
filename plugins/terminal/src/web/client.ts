import { hc } from "@agentx/plugin-sdk/http";
import type { TerminalRoutes } from "../server/routes.ts";

export function createTerminalClient(baseUrl = "/api/plugins/terminal", token?: string | null) {
  return hc<TerminalRoutes>(baseUrl, {
    fetch: (input: string | Request | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      if (token) headers.set("authorization", `Bearer ${token}`);
      return fetch(input, { ...init, headers });
    },
  });
}
