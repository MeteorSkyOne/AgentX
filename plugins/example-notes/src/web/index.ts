import { hc } from "@agentx/plugin-sdk/http";
import type { NotesRoutes } from "../server/routes.ts";

export function createNotesClient(baseUrl = "/api/plugins/example-notes", token?: string) {
  return hc<NotesRoutes>(baseUrl, {
    fetch: (input: string | Request | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      if (token) headers.set("authorization", `Bearer ${token}`);
      return fetch(input, { ...init, headers });
    },
  });
}

export const exampleNotesWebManifest = {
  pluginId: "@agentx/plugin-example-notes",
  slot: "nav.projectViews" as const,
  viewId: "example-notes",
  label: "Notes",
  order: 50,
};
