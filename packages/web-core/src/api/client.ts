import type {
  Agent,
  Channel,
  Message,
  Organization,
  Project,
  SlashCommandDescriptor,
  User,
} from "@agentx/protocol";

export function createApiClient(getToken: () => string | null, baseUrl = "") {
  async function request<T>(path: string, init?: RequestInit): Promise<T> {
    const headers = new Headers(init?.headers);
    const token = getToken();
    if (token) headers.set("authorization", `Bearer ${token}`);
    if (init?.body && !headers.has("content-type")) {
      headers.set("content-type", "application/json");
    }
    const res = await fetch(`${baseUrl}${path}`, { ...init, headers });
    if (!res.ok) {
      const errBody = await res.text();
      throw new Error(`HTTP ${res.status}: ${errBody}`);
    }
    return (await res.json()) as T;
  }

  return {
    authStatus: () => request<{ needsSetup: boolean }>("/api/core/auth/status"),
    setupAdmin: (body: {
      setupToken: string;
      username: string;
      displayName: string;
      password: string;
    }) =>
      request<{ user: User; token: string; org: Organization }>("/api/core/auth/setup", {
        method: "POST",
        body: JSON.stringify(body),
      }),
    login: (username: string, password: string) =>
      request<{ user: User; token: string }>("/api/core/auth/login", {
        method: "POST",
        body: JSON.stringify({ username, password }),
      }),
    orgs: () => request<Organization[]>("/api/core/orgs"),
    projects: (orgId: string) => request<Project[]>(`/api/core/orgs/${orgId}/projects`),
    agents: (orgId: string) => request<Agent[]>(`/api/core/orgs/${orgId}/agents`),
    channels: (projectId: string) => request<Channel[]>(`/api/core/projects/${projectId}/channels`),
    messages: (type: "channel" | "thread", id: string) =>
      request<Message[]>(`/api/core/conversations/${type}/${id}/messages`),
    sendMessage: (type: "channel" | "thread", id: string, body: string) =>
      request<Message>(`/api/core/conversations/${type}/${id}/messages`, {
        method: "POST",
        body: JSON.stringify({ body }),
      }),
    respondToQuestion: (
      type: "channel" | "thread",
      id: string,
      questionId: string,
      answer: string,
    ) =>
      request<{ ok: boolean }>(`/api/core/conversations/${type}/${id}/input-response`, {
        method: "POST",
        body: JSON.stringify({ questionId, answer }),
      }),
    commands: () => request<SlashCommandDescriptor[]>("/api/core/commands"),
  };
}
