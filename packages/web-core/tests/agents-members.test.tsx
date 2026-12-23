import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import type { Agent, Channel, ConversationContext, Workspace } from "@agentx/protocol";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Profiler } from "react";
import { installDomTestEnvironment } from "./setup-dom.ts";

installDomTestEnvironment();

let rtl: typeof import("@testing-library/react/pure");
let userEventMod: typeof import("@testing-library/user-event");

beforeAll(async () => {
  rtl = await import("@testing-library/react/pure");
  userEventMod = await import("@testing-library/user-event");
});

const sampleWorkspaces: Workspace[] = [
  {
    id: "ws_1",
    orgId: "org_1",
    type: "local",
    name: "Main Repo",
    path: "/workspace/main",
    config: {},
    createdBy: "usr_1",
    createdAt: 1000,
    updatedAt: 1000,
  },
  {
    id: "ws_2",
    orgId: "org_1",
    type: "local",
    name: "Sandbox",
    path: "/workspace/sandbox",
    config: {},
    createdBy: "usr_1",
    createdAt: 1000,
    updatedAt: 1000,
  },
];

function makeAgent(overrides: Partial<Agent> = {}): Agent {
  return {
    id: "ag_1",
    orgId: "org_1",
    kind: "claude",
    name: "Claude Architect",
    handle: "architect",
    description: "Designs systems",
    systemPrompt: "Be concise",
    systemPromptMode: "append",
    model: "claude-sonnet-4-5",
    effort: "high",
    configWorkspaceId: "ws_1",
    defaultWorkspaceId: "ws_1",
    flags: { enabled: true, fastMode: false, yoloMode: false },
    env: { API_SECRET: "[REDACTED]", NODE_ENV: "production" },
    mcpConfig: { disabledTools: [], disabledPlugins: [] },
    runtimeConfig: {},
    createdAt: 1000,
    updatedAt: 1000,
    ...overrides,
  };
}

const sampleChannel: Channel = {
  id: "ch_1",
  orgId: "org_1",
  projectId: "prj_1",
  type: "text",
  name: "engineering",
  settings: { teamMaxBatches: 3, teamMaxRuns: 8 },
  archivedAt: null,
  createdAt: 1000,
  updatedAt: 1000,
};

function makeQc() {
  return new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 }, mutations: { gcTime: 0 } },
  });
}

describe("Agents & Members UI (M-FE4 TDD)", () => {
  const origFetch = globalThis.fetch;
  const createdQcs: QueryClient[] = [];

  function trackQc() {
    const qc = makeQc();
    createdQcs.push(qc);
    return qc;
  }

  beforeEach(async () => {
    const { useAuthStore } = await import("../src/stores/authStore.ts");
    const { useNavStore } = await import("../src/stores/navStore.ts");
    const { useStreamStore } = await import("../src/stores/streamStore.ts");

    useAuthStore.getState().clearSession();
    useAuthStore.getState().setSession("tok_agent", {
      id: "usr_1",
      username: "alice",
      displayName: "Alice",
      createdAt: 1000,
      updatedAt: 1000,
    });
    useAuthStore.getState().setOrgId("org_1");
    useNavStore.getState().reset();
    useNavStore.getState().selectChannel("prj_1", "ch_1");
    useStreamStore.getState().reset();
  });

  afterEach(async () => {
    rtl.cleanup();
    while (createdQcs.length > 0) {
      createdQcs.pop()?.clear();
    }
    globalThis.fetch = origFetch;
    const { useAuthStore } = await import("../src/stores/authStore.ts");
    const { useNavStore } = await import("../src/stores/navStore.ts");
    const { useStreamStore } = await import("../src/stores/streamStore.ts");
    useAuthStore.getState().clearSession();
    useNavStore.getState().reset();
    useStreamStore.getState().reset();
  });

  test("agentUtils and AgentsSidebar cover kind labels, badges, running state, and actions", async () => {
    const utils = await import("../src/components/agents/agentUtils.ts");
    const { AgentsSidebar } = await import("../src/components/agents/AgentsSidebar.tsx");
    const { useStreamStore } = await import("../src/stores/streamStore.ts");

    expect(utils.agentKindLabel("claude")).toBe("Claude");
    expect(utils.agentKindLabel("claude-persistent")).toBe("Claude");
    expect(utils.agentKindLabel("codex")).toBe("Codex");
    expect(utils.agentKindLabel("codex-persistent")).toBe("Codex");
    expect(utils.agentKindLabel("pi")).toBe("Pi");
    expect(utils.agentKindLabel("agy")).toBe("Antigravity");
    expect(utils.agentKindLabel("fake")).toBe("Fake");
    expect(utils.agentKindLabel("custom")).toBe("custom");
    expect(utils.agentKindBadgeTone("pi")).toContain("290");
    expect(utils.agentKindBadgeTone("agy")).toContain("245");
    expect(utils.agentKindBadgeTone("fake")).toContain("muted-foreground");
    expect(utils.agentEffortOptions("codex")).toContain("xhigh");
    expect(utils.agentEffortOptions("pi")).toEqual(["low", "medium", "high"]);
    expect(utils.agentProviderFromKind("claude-persistent")).toBe("claude");
    expect(utils.agentProviderFromKind("codex-persistent")).toBe("codex");
    expect(utils.isProviderLimitAgent(undefined)).toBe(false);

    const agents = [
      makeAgent({ id: "ag_1", kind: "claude", name: "Claude Architect", handle: "architect" }),
      makeAgent({
        id: "ag_2",
        kind: "codex-persistent",
        name: "Codex Runner",
        handle: "codex",
        flags: { enabled: false, fastMode: false, yoloMode: false },
      }),
    ];

    useStreamStore
      .getState()
      .applyEvent(
        "run.started",
        { runId: "run_1", agentId: "ag_1" },
        { conversationType: "channel", conversationId: "ch_1" },
      );

    let inspected = "";
    let created = 0;
    let managed = 0;

    let renders = 0;
    const { getByTestId, getByText, getByRole, queryByTestId, queryByText } = rtl.render(
      <Profiler
        id="agents-sidebar"
        onRender={() => {
          renders += 1;
        }}
      >
        <AgentsSidebar
          agents={agents}
          boundAgentIds={new Set(["ag_1"])}
          onInspectAgent={(id) => {
            inspected = id;
          }}
          onCreateAgent={() => {
            created += 1;
          }}
          onManageAgents={() => {
            managed += 1;
          }}
        />
      </Profiler>,
    );

    const rendersBeforeDelta = renders;
    expect(getByText("Claude Architect")).toBeTruthy();
    expect(getByTestId("agent-running-ag_1")).toBeTruthy();
    expect(queryByText("Codex Runner")).toBeNull();

    rtl.act(() => {
      useStreamStore
        .getState()
        .applyEvent(
          "run.delta",
          { runId: "run_1", agentId: "ag_1", text: "streaming token" },
          { conversationType: "channel", conversationId: "ch_1" },
        );
    });
    expect(renders).toBe(rendersBeforeDelta);

    rtl.act(() => {
      useStreamStore
        .getState()
        .applyEvent(
          "run.completed",
          { runId: "run_1", agentId: "ag_1" },
          { conversationType: "channel", conversationId: "ch_1" },
        );
    });
    expect(renders).toBeGreaterThan(rendersBeforeDelta);
    expect(queryByTestId("agent-running-ag_1")).toBeNull();

    rtl.fireEvent.click(getByRole("button", { name: "Show disabled agents" }));
    expect(getByText("Codex Runner")).toBeTruthy();

    rtl.fireEvent.click(getByRole("button", { name: "Claude Architect" }));
    expect(inspected).toBe("ag_1");

    rtl.fireEvent.click(getByRole("button", { name: "Create agent" }));
    expect(created).toBe(1);

    rtl.fireEvent.click(getByRole("button", { name: "Manage agents" }));
    expect(managed).toBe(1);
  });

  test("AgentEnvEditor preserves [REDACTED] secrets, handles rename/discard/errors, and builds AgentEnvPatch", async () => {
    const { AgentEnvEditor, buildAgentEnvPatch } = await import(
      "../src/components/agents/AgentEnvEditor.tsx"
    );

    const original = { SECRET_A: "[REDACTED]", PLAIN_B: "hello" };

    expect(
      buildAgentEnvPatch(original, [
        {
          id: "r1",
          originalKey: "SECRET_A",
          originalValue: "[REDACTED]",
          key: "SECRET_A",
          value: "[REDACTED]",
        },
        {
          id: "r2",
          originalKey: "PLAIN_B",
          originalValue: "hello",
          key: "PLAIN_B",
          value: "hello",
        },
      ]).patch,
    ).toEqual({ set: {}, unset: [] });

    expect(
      buildAgentEnvPatch(original, [
        {
          id: "r1",
          originalKey: "SECRET_A",
          originalValue: "[REDACTED]",
          key: "SECRET_X",
          value: "[REDACTED]",
        },
      ]).error,
    ).toContain("new value");

    // Plain key rename emits unset + set
    expect(
      buildAgentEnvPatch({ PLAIN_B: "hello" }, [
        {
          id: "r2",
          originalKey: "PLAIN_B",
          originalValue: "hello",
          key: "PLAIN_C",
          value: "hello",
        },
      ]).patch,
    ).toEqual({ set: { PLAIN_C: "hello" }, unset: ["PLAIN_B"] });

    expect(buildAgentEnvPatch(original, [{ id: "r3", key: "", value: "1" }]).error).toBeTruthy();
    expect(
      buildAgentEnvPatch(original, [{ id: "r3", key: "BAD KEY", value: "1" }]).error,
    ).toBeTruthy();
    expect(
      buildAgentEnvPatch(original, [
        { id: "r3", key: "DUP", value: "1" },
        { id: "r4", key: "DUP", value: "2" },
      ]).error,
    ).toBeTruthy();

    let failSave = true;
    const savedPatches: Array<{ set: Record<string, string>; unset: string[] }> = [];
    const { getByLabelText, getByRole, getByText } = rtl.render(
      <AgentEnvEditor
        env={original}
        onSave={async (patch) => {
          if (failSave) {
            failSave = false;
            throw new Error("Env save err");
          }
          savedPatches.push(patch);
        }}
      />,
    );

    // Add invalid key -> error -> discard
    rtl.fireEvent.click(getByRole("button", { name: "Add" }));
    const keyInputs = document.querySelectorAll('input[aria-label="Variable name"]');
    expect(keyInputs).toHaveLength(Object.keys(original).length + 1);
    const lastKeyInput = keyInputs[keyInputs.length - 1] as HTMLInputElement;
    expect(lastKeyInput.value).toBe("");
    rtl.fireEvent.change(lastKeyInput, { target: { value: "BAD KEY" } });
    rtl.fireEvent.click(getByRole("button", { name: "Save env" }));
    expect(getByText(/Invalid variable name/i)).toBeTruthy();

    rtl.fireEvent.click(getByRole("button", { name: "Discard" }));
    expect(getByRole("button", { name: "Save env" }).hasAttribute("disabled")).toBe(true);

    // Add valid key, remove PLAIN_B, test error then success
    rtl.fireEvent.click(getByRole("button", { name: "Add" }));
    const keyInputs2 = document.querySelectorAll('input[aria-label="Variable name"]');
    rtl.fireEvent.change(keyInputs2[keyInputs2.length - 1] as HTMLInputElement, {
      target: { value: "NEW_TOKEN" },
    });
    rtl.fireEvent.change(getByLabelText("Value for NEW_TOKEN"), {
      target: { value: "tok_value" },
    });
    rtl.fireEvent.click(getByRole("button", { name: "Remove PLAIN_B" }));
    expect(getByText("1 variable will be removed.")).toBeTruthy();

    rtl.fireEvent.click(getByRole("button", { name: "Save env" }));
    await rtl.waitFor(() => expect(getByText("Env save err")).toBeTruthy());

    rtl.fireEvent.click(getByRole("button", { name: "Save env" }));
    await rtl.waitFor(() => expect(savedPatches).toHaveLength(1));
    expect(savedPatches[0]).toEqual({
      set: { NEW_TOKEN: "tok_value" },
      unset: ["PLAIN_B"],
    });
  });

  test("AgentProviderLimits covers loading, error, high usage bars, remainingPercent, and unavailable states", async () => {
    const { AgentProviderLimitsView, formatProviderLimitReset } = await import(
      "../src/components/agents/AgentProviderLimits.tsx"
    );

    const now = Date.UTC(2026, 0, 1, 12, 0, 0);
    expect(formatProviderLimitReset(null, now)).toBe("reset time unavailable");
    expect(formatProviderLimitReset(now - 1000, now)).toBe("reset time passed");
    expect(formatProviderLimitReset(now + 15 * 60_000, now)).toBe("resets in 15m");
    expect(formatProviderLimitReset(now + 2 * 3600_000 + 5 * 60_000, now)).toBe("resets in 2h 5m");
    expect(formatProviderLimitReset(now + 24 * 3600_000, now)).toBe("resets in 1d");
    expect(formatProviderLimitReset(now + 26 * 3600_000, now)).toBe("resets in 1d 2h");

    let refreshed = 0;
    const { getByText, getByRole, rerender } = rtl.render(
      <AgentProviderLimitsView
        limits={undefined}
        isLoading={true}
        isFetching={true}
        onRefresh={() => {
          refreshed += 1;
        }}
      />,
    );
    expect(getByText("Loading usage limits...")).toBeTruthy();

    rerender(
      <AgentProviderLimitsView
        limits={{
          agentId: "ag_1",
          kind: "claude",
          available: true,
          plan: "Max",
          windows: [
            {
              label: "5h window",
              usedPercent: 96,
              resetAt: Date.now() + 30 * 60_000,
              detail: "96/100",
            },
            { label: "7d window", remainingPercent: 15, resetAt: Date.now() + 3600_000 },
            { label: "Unknown window" },
          ],
          fetchedAt: Date.now(),
        }}
        isLoading={false}
        isFetching={false}
        onRefresh={() => {
          refreshed += 1;
        }}
      />,
    );
    expect(getByText("96%")).toBeTruthy();
    expect(getByText("85%")).toBeTruthy();
    expect(getByText("unknown")).toBeTruthy();
    rtl.fireEvent.click(getByRole("button", { name: "Refresh usage limits" }));
    expect(refreshed).toBe(1);

    rerender(
      <AgentProviderLimitsView
        error={new Error("Limits API down")}
        isLoading={false}
        isFetching={false}
        onRefresh={() => {}}
      />,
    );
    expect(getByText("Limits API down")).toBeTruthy();

    rerender(
      <AgentProviderLimitsView
        limits={{
          agentId: "ag_1",
          kind: "fake",
          available: false,
          windows: [],
          fetchedAt: Date.now(),
        }}
        isLoading={false}
        isFetching={false}
        onRefresh={() => {}}
      />,
    );
    expect(getByText("Usage limits are unavailable for this runtime.")).toBeTruthy();
  });

  test("AgentManagerModal validates, creates, edits all fields, resets avatar, and handles delete/cancel", async () => {
    const { AgentManagerModal } = await import("../src/components/agents/AgentManagerModal.tsx");
    const { getAgentAvatar, AVATAR_COLORS } = await import("../src/components/AgentAvatar.tsx");

    let failNext = false;
    const apiCalls: Array<{ method: string; path: string; body?: unknown }> = [];
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const path = new URL(
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
        "http://localhost",
      ).pathname;
      const method = init?.method ?? "GET";
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      apiCalls.push({ method, path, body });

      if (failNext) {
        failNext = false;
        return new Response("Server boom", { status: 500 });
      }
      if (path.endsWith("/agents") && method === "POST") {
        return Response.json(makeAgent({ id: "ag_new", name: body.name, handle: body.handle }), {
          status: 201,
        });
      }
      if (path.endsWith("/agents/ag_new") && method === "PATCH") {
        return Response.json(makeAgent({ id: "ag_new", ...body }));
      }
      if (path.endsWith("/agents/ag_1") && method === "PATCH") {
        return Response.json(makeAgent({ ...body }));
      }
      if (path.endsWith("/agents/ag_1") && method === "DELETE") {
        return new Response(null, { status: 204 });
      }
      return Response.json({});
    }) as typeof fetch;

    const qc = trackQc();
    let open = true;
    const { getByLabelText, queryByLabelText, getByRole, getByText, rerender } = rtl.render(
      <QueryClientProvider client={qc}>
        <AgentManagerModal
          open={open}
          mode="create"
          workspaces={sampleWorkspaces}
          runtimes={[
            { kind: "claude", displayName: "Claude" },
            { kind: "codex", displayName: "Codex" },
          ]}
          onOpenChange={(v) => {
            open = v;
          }}
        />
      </QueryClientProvider>,
    );

    // Validation errors
    rtl.fireEvent.click(getByRole("button", { name: "Create agent" }));
    expect(getByText("Agent name is required")).toBeTruthy();
    rtl.fireEvent.change(getByLabelText("Agent name"), { target: { value: "Builder" } });
    rtl.fireEvent.click(getByRole("button", { name: "Create agent" }));
    expect(getByText("Agent handle is required")).toBeTruthy();

    rtl.fireEvent.change(getByLabelText("Agent handle"), { target: { value: "builder" } });
    rtl.fireEvent.change(getByLabelText("Agent description"), { target: { value: "Builds apps" } });
    expect(queryByLabelText("Agent persistent process")).toBeNull();
    rtl.fireEvent.change(getByLabelText("Agent runtime"), { target: { value: "codex" } });
    expect(queryByLabelText("Agent persistent process")).toBeNull();
    rtl.fireEvent.change(getByLabelText("Agent model"), { target: { value: "gpt-5" } });
    rtl.fireEvent.change(getByLabelText("Agent effort"), { target: { value: "xhigh" } });
    rtl.fireEvent.change(getByLabelText("Default workspace"), { target: { value: "ws_2" } });
    rtl.fireEvent.change(getByLabelText("Agent system prompt mode"), {
      target: { value: "replace" },
    });
    rtl.fireEvent.change(getByLabelText("Agent system prompt"), {
      target: { value: "Build cleanly" },
    });
    rtl.fireEvent.click(getByLabelText("Agent enabled"));
    rtl.fireEvent.click(getByLabelText("Agent fast mode"));
    rtl.fireEvent.click(getByLabelText("Agent YOLO mode"));
    rtl.fireEvent.change(getByLabelText("Agent avatar"), { target: { value: "🦊" } });
    rtl.fireEvent.click(getByRole("button", { name: `Avatar color ${AVATAR_COLORS[1]}` }));
    rtl.fireEvent.click(getByRole("button", { name: "Create agent" }));

    await rtl.waitFor(() => expect(open).toBe(false));
    expect(
      apiCalls.find((c) => c.method === "POST" && c.path === "/api/core/orgs/org_1/agents")?.body,
    ).toMatchObject({
      name: "Builder",
      handle: "builder",
      kind: "codex",
      description: "Builds apps",
      defaultWorkspaceId: "ws_2",
      systemPrompt: "Build cleanly",
    });
    expect(
      apiCalls.find((c) => c.method === "PATCH" && c.path === "/api/core/agents/ag_new")?.body,
    ).toMatchObject({
      model: "gpt-5",
      effort: "xhigh",
      systemPromptMode: "replace",
      flags: { enabled: false, fastMode: true, yoloMode: true },
    });
    expect(getAgentAvatar("ag_new")).toEqual({ emoji: "🦊", color: AVATAR_COLORS[1] });

    // Edit, error handling, Keep/Cancel, and Delete
    open = true;
    const existing = makeAgent();
    rerender(
      <QueryClientProvider client={qc}>
        <AgentManagerModal
          open={open}
          mode="edit"
          agent={existing}
          workspaces={sampleWorkspaces}
          runtimes={[{ kind: "claude", displayName: "Claude" }]}
          onOpenChange={(v) => {
            open = v;
          }}
        />
      </QueryClientProvider>,
    );

    rtl.fireEvent.change(getByLabelText("Agent name"), { target: { value: "Claude v2" } });
    // Background query refetch returning new array references must not wipe unsaved draft edits
    rerender(
      <QueryClientProvider client={qc}>
        <AgentManagerModal
          open={open}
          mode="edit"
          agent={{ ...existing }}
          workspaces={[...sampleWorkspaces]}
          runtimes={[{ kind: "claude", displayName: "Claude" }]}
          onOpenChange={(v) => {
            open = v;
          }}
        />
      </QueryClientProvider>,
    );
    expect((getByLabelText("Agent name") as HTMLInputElement).value).toBe("Claude v2");

    failNext = true;
    rtl.fireEvent.click(getByRole("button", { name: "Save agent" }));
    await rtl.waitFor(() => expect(getByText(/Server boom/)).toBeTruthy());

    rtl.fireEvent.click(getByRole("button", { name: "Save agent" }));
    await rtl.waitFor(() => expect(open).toBe(false));

    open = true;
    rerender(
      <QueryClientProvider client={qc}>
        <AgentManagerModal
          open={true}
          mode="edit"
          agent={existing}
          workspaces={sampleWorkspaces}
          runtimes={[{ kind: "claude", displayName: "Claude" }]}
          onOpenChange={(v) => {
            open = v;
          }}
        />
      </QueryClientProvider>,
    );

    rtl.fireEvent.click(getByRole("button", { name: "Delete agent" }));
    rtl.fireEvent.click(getByRole("button", { name: "Keep" }));
    rtl.fireEvent.click(getByRole("button", { name: "Delete agent" }));
    failNext = true;
    rtl.fireEvent.click(getByRole("button", { name: "Confirm delete" }));
    await rtl.waitFor(() => expect(getByText(/Server boom/)).toBeTruthy());

    rtl.fireEvent.click(getByRole("button", { name: "Confirm delete" }));
    await rtl.waitFor(() => expect(open).toBe(false));
    expect(
      apiCalls.filter((c) => c.method === "DELETE" && c.path === "/api/core/agents/ag_1"),
    ).toHaveLength(2);

    open = true;
    rerender(
      <QueryClientProvider client={qc}>
        <AgentManagerModal
          open={true}
          mode="create"
          workspaces={sampleWorkspaces}
          onOpenChange={(v) => {
            open = v;
          }}
        />
      </QueryClientProvider>,
    );
    rtl.fireEvent.click(getByRole("button", { name: "Cancel" }));
    expect(open).toBe(false);
  });

  test("Env loads raw values only on demand for admins, retries and drops them when closed", async () => {
    const { AgentDetailsPanel } = await import("../src/components/agents/AgentDetailsPanel.tsx");
    const { useAuthStore } = await import("../src/stores/authStore.ts");
    const qc = trackQc();
    let requests = 0;
    let value = "original";
    globalThis.fetch = (async (input: string | Request | URL, init?: RequestInit) => {
      const path = new URL(input instanceof Request ? input.url : String(input), "http://localhost")
        .pathname;
      if (path.endsWith("/ag_1/env")) {
        if (++requests === 1) return new Response("Unavailable", { status: 503 });
        return Response.json({ API_SECRET: value });
      }
      if (init?.method === "PATCH") {
        value = JSON.parse(String(init.body)).envPatch.set.API_SECRET;
        return Response.json(makeAgent());
      }
      return Response.json([]);
    }) as typeof fetch;
    useAuthStore.getState().setOrgRole("admin");
    const panel = rtl.render(
      <QueryClientProvider client={qc}>
        <AgentDetailsPanel agents={[makeAgent()]} workspaces={sampleWorkspaces} />
      </QueryClientProvider>,
    );
    const user = userEventMod.default.setup({ document });
    expect(requests).toBe(0);
    await user.click(panel.getByRole("tab", { name: /Env/i }));
    await user.click(await panel.findByRole("button", { name: "Retry" }));
    const field = await panel.findByDisplayValue("original");
    rtl.fireEvent.change(field, { target: { value: "updated" } });
    await user.click(panel.getByRole("button", { name: "Save env" }));
    await panel.findByText("Saved");
    expect(value).toBe("updated");
    expect(requests).toBe(3);
    await user.click(panel.getByRole("tab", { name: /Settings/i }));
    await rtl.waitFor(() => expect(qc.getQueriesData({ queryKey: ["agent-env"] })).toEqual([]));
    rtl.act(() => useAuthStore.getState().setOrgRole("member"));
    await user.click(panel.getByRole("tab", { name: /Env/i }));
    expect(panel.getByDisplayValue("[REDACTED]")).toBeTruthy();
    expect(requests).toBe(3);
  });

  test("AgentDetailsPanel covers empty state, all basic fields, errors, delete, channels, and env", async () => {
    const { AgentDetailsPanel } = await import("../src/components/agents/AgentDetailsPanel.tsx");
    const { useNavStore } = await import("../src/stores/navStore.ts");

    const apiCalls: Array<{ method: string; path: string; body?: unknown }> = [];
    const agent = makeAgent();
    const agent2 = makeAgent({ id: "ag_2", name: "Codex Two", handle: "codex2", kind: "codex" });
    let failPatch = false;
    let failDelete = false;

    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const path = new URL(
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
        "http://localhost",
      ).pathname;
      const method = init?.method ?? "GET";
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      apiCalls.push({ method, path, body });

      if (path.endsWith("/limits")) {
        return Response.json({
          agentId: "ag_1",
          kind: "claude",
          available: true,
          plan: "Pro",
          windows: [{ label: "Session", usedPercent: 30, resetAt: Date.now() + 60_000 }],
          fetchedAt: Date.now(),
        });
      }
      if (path.endsWith("/channels")) {
        return Response.json([sampleChannel]);
      }
      if (path.includes("/agents/") && method === "PATCH") {
        if (failPatch) {
          failPatch = false;
          return new Response("Patch err", { status: 500 });
        }
        return Response.json({ ...agent, ...body });
      }
      if (path.includes("/agents/") && method === "DELETE") {
        if (failDelete) {
          failDelete = false;
          return new Response("Del err", { status: 500 });
        }
        return new Response(null, { status: 204 });
      }
      return Response.json([]);
    }) as typeof fetch;

    const qc = trackQc();
    let createOpened = 0;
    let selectedId = "";

    // Empty agents view
    const { getByLabelText, queryByLabelText, getByRole, getByText, rerender } = rtl.render(
      <QueryClientProvider client={qc}>
        <AgentDetailsPanel
          agents={[]}
          workspaces={sampleWorkspaces}
          onOpenCreateAgent={() => {
            createOpened += 1;
          }}
        />
      </QueryClientProvider>,
    );
    expect(getByText(/No agents configured/i)).toBeTruthy();
    rtl.fireEvent.click(getByRole("button", { name: "Create new agent" }));
    expect(createOpened).toBe(1);

    rerender(
      <QueryClientProvider client={qc}>
        <AgentDetailsPanel
          agents={[agent, agent2]}
          workspaces={sampleWorkspaces}
          selectedAgentId="ag_1"
          onSelectAgentId={(id) => {
            selectedId = id;
          }}
          onOpenCreateAgent={() => {
            createOpened += 1;
          }}
          onClose={() => {}}
        />
      </QueryClientProvider>,
    );

    await rtl.waitFor(() => expect(getByText("Session")).toBeTruthy());

    rtl.fireEvent.change(getByLabelText("Agent name"), { target: { value: "Architect Pro" } });
    rtl.fireEvent.change(getByLabelText("Agent description"), { target: { value: "New desc" } });
    expect(queryByLabelText("Agent persistent process")).toBeNull();
    rtl.fireEvent.change(getByLabelText("Agent runtime"), { target: { value: "codex" } });
    expect(queryByLabelText("Agent persistent process")).toBeNull();
    rtl.fireEvent.change(getByLabelText("Agent model"), { target: { value: "o3" } });
    rtl.fireEvent.change(getByLabelText("Agent effort"), { target: { value: "medium" } });
    rtl.fireEvent.click(getByLabelText("Agent enabled"));
    rtl.fireEvent.click(getByLabelText("Agent fast mode"));
    rtl.fireEvent.click(getByLabelText("Agent YOLO mode"));
    rtl.fireEvent.change(getByLabelText("Agent avatar"), { target: { value: "🤖" } });
    rtl.fireEvent.click(getByRole("button", { name: "Reset" }));
    expect(getByLabelText("Agent avatar")).toHaveProperty("value", "");
    rtl.fireEvent.change(getByLabelText("Agent system prompt mode"), {
      target: { value: "replace" },
    });
    rtl.fireEvent.change(getByLabelText("Agent system prompt"), {
      target: { value: "Custom full prompt" },
    });
    rtl.fireEvent.change(getByLabelText("Default workspace"), { target: { value: "ws_2" } });

    failPatch = true;
    rtl.fireEvent.click(getByRole("button", { name: "Save" }));
    await rtl.waitFor(() => expect(getByText(/Patch err/)).toBeTruthy());

    rtl.fireEvent.click(getByRole("button", { name: "Save" }));
    await rtl.waitFor(() => expect(getByText("Saved")).toBeTruthy());

    const edits = apiCalls.filter(
      (c) => c.method === "PATCH" && c.path === "/api/core/agents/ag_1",
    );
    expect(edits).toHaveLength(2);
    expect(edits[1]?.body).toMatchObject({
      name: "Architect Pro",
      description: "New desc",
      kind: "codex",
      model: "o3",
      effort: "medium",
      systemPrompt: "Custom full prompt",
      systemPromptMode: "replace",
      defaultWorkspaceId: "ws_2",
      flags: { enabled: false, fastMode: true, yoloMode: true },
    });

    // Switch agent dropdown
    rtl.fireEvent.change(getByLabelText("Select agent"), { target: { value: "ag_2" } });
    expect(selectedId).toBe("ag_2");

    // Start on another channel so the jump has an observable effect.
    rtl.act(() => useNavStore.getState().selectChannel("prj_1", "ch_other"));
    const user = userEventMod.default.setup({ document });
    await user.click(getByRole("tab", { name: /Channels/i }));
    await rtl.waitFor(() => expect(getByText("#engineering")).toBeTruthy());
    rtl.fireEvent.click(getByRole("button", { name: /#engineering/i }));
    expect(useNavStore.getState().channelId).toBe("ch_1");

    // Env tab
    await user.click(getByRole("tab", { name: /Env/i }));
    rtl.fireEvent.click(getByRole("button", { name: "Remove NODE_ENV" }));
    rtl.fireEvent.click(getByRole("button", { name: "Save env" }));
    await rtl.waitFor(() =>
      expect(
        apiCalls.some(
          (c) => c.method === "PATCH" && JSON.stringify(c.body).includes('"unset":["NODE_ENV"]'),
        ),
      ).toBe(true),
    );

    // Delete cancel, error, and confirm
    await user.click(getByRole("tab", { name: /Settings/i }));
    rtl.fireEvent.click(getByRole("button", { name: "Create new agent" }));
    expect(createOpened).toBe(2);

    rtl.fireEvent.click(getByRole("button", { name: "Delete agent" }));
    rtl.fireEvent.click(getByRole("button", { name: "Cancel" }));
    rtl.fireEvent.click(getByRole("button", { name: "Delete agent" }));
    failDelete = true;
    rtl.fireEvent.click(getByRole("button", { name: "Confirm delete" }));
    await rtl.waitFor(() => expect(getByText(/Del err/)).toBeTruthy());
    rtl.fireEvent.click(getByRole("button", { name: "Confirm delete" }));
    await rtl.waitFor(() =>
      expect(
        apiCalls.filter((c) => c.method === "DELETE" && c.path === "/api/core/agents/ag_2"),
      ).toHaveLength(2),
    );

    const { AgentChannelsTab } = await import("../src/components/agents/AgentChannelsTab.tsx");
    const chTab = rtl.render(
      <AgentChannelsTab
        channels={[]}
        isLoading={true}
        activeChannelId={null}
        onSelectChannel={() => {}}
      />,
    );
    expect(chTab.getByText("Loading channels...")).toBeTruthy();
    chTab.rerender(
      <AgentChannelsTab
        channels={[]}
        isLoading={false}
        activeChannelId={null}
        onSelectChannel={() => {}}
      />,
    );
    expect(chTab.getByText("No bound channels")).toBeTruthy();
  });

  test("MembersPanel handles empty channel, bind/unbind, runWorkspaceId, context usage bar, /clear, and error paths", async () => {
    const { MembersPanel } = await import("../src/components/agents/MembersPanel.tsx");

    const ag1 = makeAgent({ id: "ag_1", name: "Architect", handle: "architect" });
    const ag2 = makeAgent({ id: "ag_2", name: "Coder", handle: "coder", kind: "codex" });

    let contextCleared = false;
    let failNext = false;
    const apiCalls: Array<{ method: string; path: string; body?: unknown }> = [];

    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const path = new URL(
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
        "http://localhost",
      ).pathname;
      const method = init?.method ?? "GET";
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      apiCalls.push({ method, path, body });

      if (failNext && method !== "GET") {
        failNext = false;
        return new Response("Op failed", { status: 500 });
      }
      if (path.endsWith("/channels/ch_1/members") && method === "GET") {
        const saved = apiCalls.some((call) => call.method === "PUT" && call.path === path);
        return Response.json(
          saved
            ? [
                { agent: ag1, runWorkspaceId: "ws_2" },
                { agent: ag2, runWorkspaceId: null },
              ]
            : [{ agent: ag1, runWorkspaceId: null }],
        );
      }
      if (path.endsWith("/threads/thr_1/members") && method === "GET") {
        return Response.json([{ agent: ag1, runWorkspaceId: "ws_2", workspaceInherited: true }]);
      }
      if (path.endsWith("/members") && method === "PUT") {
        return Response.json({ ok: true });
      }
      if (path.endsWith("/context") && method === "GET") {
        const ctx: ConversationContext = {
          conversationType: path.includes("/thread/") ? "thread" : "channel",
          conversationId: path.includes("/thread/") ? "thr_1" : "ch_1",
          sessions: contextCleared
            ? []
            : [
                {
                  agentId: "ag_1",
                  agentName: "Architect",
                  kind: "claude",
                  sessionId: "sess_1",
                  model: "claude-sonnet-4-5",
                  contextTokens: 185_000,
                  contextWindow: 200_000,
                  totalCostUsd: 0.12,
                  updatedAt: Date.now(),
                },
              ],
        };
        return Response.json(ctx);
      }
      if (path.endsWith("/messages") && method === "POST") {
        if (body?.body === "/clear") contextCleared = true;
        return Response.json({
          id: "msg_clear",
          orgId: "org_1",
          conversationType: "channel",
          conversationId: "ch_1",
          senderType: "system",
          senderId: "core",
          kind: "event",
          body: "Context cleared",
          metadata: {},
          replyToId: null,
          attachments: [],
          createdAt: Date.now(),
          updatedAt: Date.now(),
        });
      }
      return Response.json([]);
    }) as typeof fetch;

    const qc = trackQc();
    const { getByLabelText, getByRole, getByText, rerender } = rtl.render(
      <QueryClientProvider client={qc}>
        <MembersPanel agents={[ag1, ag2]} workspaces={sampleWorkspaces} />
      </QueryClientProvider>,
    );
    expect(getByText(/Select a channel or post/i)).toBeTruthy();

    rerender(
      <QueryClientProvider client={qc}>
        <MembersPanel
          agents={[ag1, ag2]}
          workspaces={sampleWorkspaces}
          activeChannel={sampleChannel}
          onClose={() => {}}
        />
      </QueryClientProvider>,
    );

    await rtl.waitFor(() => expect(getByText("185k / 200k")).toBeTruthy());
    await rtl.waitFor(() => expect(getByLabelText("Architect run workspace")).toBeTruthy());
    expect(getByText("93%")).toBeTruthy();

    // /clear error then success
    failNext = true;
    rtl.fireEvent.click(getByRole("button", { name: "Reset context (/clear)" }));
    await rtl.waitFor(() => expect(getByText(/Op failed/)).toBeTruthy());

    rtl.fireEvent.click(getByRole("button", { name: "Reset context (/clear)" }));
    await rtl.waitFor(() => expect(getByText("No active context sessions")).toBeTruthy());

    // Bind ag_2, unbind ag_1, re-bind ag_1, set workspace, test save error then success
    rtl.fireEvent.click(getByLabelText("Include Coder"));
    rtl.fireEvent.click(getByLabelText("Include Architect"));
    rtl.fireEvent.click(getByLabelText("Include Architect"));
    rtl.fireEvent.change(getByLabelText("Architect run workspace"), { target: { value: "ws_2" } });

    failNext = true;
    rtl.fireEvent.click(getByRole("button", { name: "Save members" }));
    await rtl.waitFor(() => expect(getByText(/Op failed/)).toBeTruthy());

    rtl.fireEvent.click(getByRole("button", { name: "Save members" }));
    const writes = () =>
      apiCalls.filter((c) => c.method === "PUT" && c.path === "/api/core/channels/ch_1/members");
    await rtl.waitFor(() => expect(writes()).toHaveLength(2));
    expect(writes()[1]?.body).toEqual({
      members: [
        { agentId: "ag_1", runWorkspaceId: "ws_2" },
        { agentId: "ag_2", runWorkspaceId: null },
      ],
    });

    // Thread mode
    rerender(
      <QueryClientProvider client={qc}>
        <MembersPanel
          agents={[ag1, ag2, makeAgent({ id: "ag_3", name: "Unbound" })]}
          workspaces={sampleWorkspaces}
          activeChannel={{ ...sampleChannel, type: "forum" }}
          activeThread={{
            id: "thr_1",
            orgId: "org_1",
            projectId: "prj_1",
            channelId: "ch_1",
            title: "RFC Thread",
            createdBy: "usr_1",
            archivedAt: null,
            createdAt: 1000,
            updatedAt: 1000,
          }}
          onClose={() => {}}
        />
      </QueryClientProvider>,
    );

    await rtl.waitFor(() => expect(getByText("RFC Thread")).toBeTruthy());
    await rtl.waitFor(() => expect(getByText(/In this post — 1/)).toBeTruthy());
    expect(document.querySelector('[aria-label="Include Unbound"]')).toBeNull();
    expect((getByLabelText("Architect run workspace") as HTMLSelectElement).value).toBe("");
    rtl.fireEvent.click(getByLabelText("Include Coder"));
    rtl.fireEvent.click(getByRole("button", { name: "Save members" }));
    await rtl.waitFor(() =>
      expect(
        apiCalls.some((c) => c.method === "PUT" && c.path === "/api/core/threads/thr_1/members"),
      ).toBe(true),
    );
  });
});
