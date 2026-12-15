import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import type {
  Agent,
  Channel,
  ConversationContext,
  ConversationSkill,
  Message,
  Workspace,
} from "@agentx/protocol";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { installDomTestEnvironment } from "./setup-dom.ts";

installDomTestEnvironment();

let rtl: typeof import("@testing-library/react/pure");

beforeAll(async () => {
  rtl = await import("@testing-library/react/pure");
});

function makeAgent(overrides: Partial<Agent> = {}): Agent {
  return {
    id: "ag_1",
    orgId: "org_1",
    kind: "claude",
    name: "Claude Assistant",
    handle: "claude",
    description: "",
    systemPrompt: "",
    systemPromptMode: "append",
    model: "claude-sonnet-4-5",
    effort: "medium",
    configWorkspaceId: "ws_1",
    defaultWorkspaceId: "ws_1",
    flags: { enabled: true, fastMode: false, yoloMode: false },
    env: {},
    mcpConfig: { disabledTools: [], disabledPlugins: [] },
    runtimeConfig: {},
    createdAt: 1000,
    updatedAt: 1000,
    ...overrides,
  };
}

function makeMessage(overrides: Partial<Message> = {}): Message {
  return {
    id: "msg_1",
    orgId: "org_1",
    conversationType: "channel",
    conversationId: "ch_1",
    senderType: "user",
    senderId: "usr_1",
    kind: "text",
    body: "Hello",
    metadata: {},
    replyToId: null,
    attachments: [],
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    ...overrides,
  };
}

const sampleChannel: Channel = {
  id: "ch_1",
  orgId: "org_1",
  projectId: "prj_1",
  type: "text",
  name: "general",
  settings: { teamMaxBatches: 3, teamMaxRuns: 8 },
  archivedAt: null,
  createdAt: 1000,
  updatedAt: 1000,
};

const sampleWorkspaces: Workspace[] = [
  {
    id: "ws_1",
    orgId: "org_1",
    type: "local",
    name: "Main",
    path: "/workspace/main",
    config: {},
    createdBy: "usr_1",
    createdAt: 1000,
    updatedAt: 1000,
  },
];

function WsBridgeHarness({
  useBridge,
  token,
}: {
  useBridge: (token: string | null) => unknown;
  token: string | null;
}) {
  useBridge(token);
  return null;
}

describe("Slash commands frontend parity", () => {
  const origFetch = globalThis.fetch;
  const origXhr = globalThis.XMLHttpRequest;
  const queryClients: QueryClient[] = [];

  function makeQc() {
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: 0 }, mutations: { gcTime: 0 } },
    });
    queryClients.push(qc);
    return qc;
  }

  beforeEach(async () => {
    const { useAuthStore } = await import("../src/stores/authStore.ts");
    const { useNavStore } = await import("../src/stores/navStore.ts");
    const { useStreamStore } = await import("../src/stores/streamStore.ts");
    const { useChatStore } = await import("../src/stores/chatStore.ts");
    const { usePreferencesStore } = await import("../src/stores/preferencesStore.ts");

    useAuthStore.getState().clearSession();
    useNavStore.getState().reset();
    useStreamStore.getState().reset();
    useChatStore.getState().reset();
    usePreferencesStore.getState().reset();
  });

  afterEach(() => {
    rtl.cleanup();
    while (queryClients.length > 0) {
      queryClients.pop()?.clear();
    }
    globalThis.fetch = origFetch;
    globalThis.XMLHttpRequest = origXhr;
  });

  test("commandMetadata & MessagePane render context separators for camelCase, migrated snake_case, and /clear, plus multiline system command messages", async () => {
    const { getSystemCommandName, isContextSeparatorMessage, isSystemCommandMessage } =
      await import("../src/components/chat/commandMetadata.ts");
    const { MessagePane } = await import("../src/components/chat/MessagePane.tsx");

    const v2Sep = makeMessage({
      id: "m_sep_v2",
      senderType: "system",
      senderId: "system",
      body: "New context for @claude",
      metadata: {
        command: true,
        commandName: "new",
        command_name: "new",
        separator: true,
      },
      createdAt: 1000,
    });
    const migratedV1Sep = makeMessage({
      id: "m_sep_v1",
      senderType: "system",
      senderId: "system",
      body: "New context for all agents",
      metadata: {
        command: true,
        command_name: "new",
        separator: true,
      },
      createdAt: 2000,
    });
    const clearSep = makeMessage({
      id: "m_sep_clear",
      senderType: "system",
      senderId: "system",
      body: "Context cleared",
      metadata: {
        command: true,
        commandName: "clear",
        separator: true,
      },
      createdAt: 2500,
    });
    const statusMsg = makeMessage({
      id: "m_status",
      senderType: "system",
      senderId: "system",
      body: "Status for @claude (claude)\nContext: 12,000 / 200,000 tokens (6%)\nAuth: logged in\nLimits: 5h 10% used",
      metadata: {
        command: true,
        commandName: "status",
        command_name: "status",
      },
      createdAt: 3000,
    });
    const skillsMsg = makeMessage({
      id: "m_skills",
      senderType: "system",
      senderId: "system",
      body: "Skills for @claude:\n- /deploy - Deploy safely\n- /review - Local review (built-in command takes precedence)",
      metadata: {
        command: true,
        command_name: "skills",
      },
      createdAt: 4000,
    });
    const nonSepNew = makeMessage({
      id: "m_non_sep",
      senderType: "system",
      senderId: "system",
      body: "Regular system note",
      metadata: { command: true, commandName: "new" },
      createdAt: 5000,
    });

    expect(isContextSeparatorMessage(v2Sep)).toBe(true);
    expect(isContextSeparatorMessage(migratedV1Sep)).toBe(true);
    expect(isContextSeparatorMessage(clearSep)).toBe(true);
    expect(isContextSeparatorMessage(statusMsg)).toBe(false);
    expect(isContextSeparatorMessage(nonSepNew)).toBe(false);
    expect(isSystemCommandMessage(statusMsg)).toBe(true);
    expect(getSystemCommandName(statusMsg)).toBe("status");
    expect(getSystemCommandName(skillsMsg)).toBe("skills");

    const { getAllByTestId, getByText } = rtl.render(
      <MessagePane
        conversationKey="channel:ch_1"
        messages={[v2Sep, migratedV1Sep, clearSep, statusMsg, skillsMsg, nonSepNew]}
        isLoading={false}
        isLoadingOlder={false}
        hasOlderMessages={false}
        streaming={[]}
        pendingQuestions={[]}
        agents={[makeAgent()]}
        onLoadOlder={() => false}
        getToken={() => "tok"}
      />,
    );

    const separators = getAllByTestId("context-separator");
    expect(separators).toHaveLength(3);
    expect(getByText("New context for @Claude Assistant")).toBeTruthy();
    expect(getByText("New context for all agents")).toBeTruthy();
    expect(getByText("Context cleared")).toBeTruthy();

    // System command badges and preserved multiline body styling
    expect(getByText("/status")).toBeTruthy();
    expect(getByText("/skills")).toBeTruthy();
    await rtl.waitFor(() => {
      const statusNode = document.querySelector(
        '[data-message-id="m_status"] [data-testid="message-body"]',
      );
      expect(statusNode?.className).toContain("[&_p]:whitespace-pre-wrap");
      expect(statusNode?.textContent).toContain("Context: 12,000 / 200,000 tokens (6%)");
      expect(statusNode?.textContent).toContain("Limits: 5h 10% used");
    });
  });

  test("autocomplete lists all 16 builtins, filters out builtin-conflicting skills, and recognizes pasted /skill commands", async () => {
    const { builtinSlashCommands, buildSlashCommandOptions } = await import(
      "../src/components/chat/composerParsing.ts"
    );
    const { Composer } = await import("../src/components/chat/Composer.tsx");

    expect(builtinSlashCommands.map((c) => c.name)).toEqual([
      "new",
      "clear",
      "skills",
      "compact",
      "goal",
      "status",
      "plan",
      "init",
      "model",
      "effort",
      "commit",
      "push",
      "review",
      "stop",
      "cancel",
      "discuss",
    ]);

    const rawSkills: Array<
      ConversationSkill & { conflictsWithBuiltin?: boolean; conflicts_with_builtin?: boolean }
    > = [
      {
        name: "review",
        description: "Conflicting review skill",
        source: "skill",
        agentId: "ag_1",
        agentHandle: "claude",
        agentName: "Claude Assistant",
      },
      {
        name: "custom_conflict",
        description: "Flagged conflict camel",
        source: "skill",
        agentId: "ag_1",
        agentHandle: "claude",
        conflictsWithBuiltin: true,
      },
      {
        name: "legacy_conflict",
        description: "Flagged conflict snake",
        source: "skill",
        agentId: "ag_1",
        agentHandle: "claude",
        conflicts_with_builtin: true,
      },
      {
        name: "deploy-prod",
        description: "Deploy safely",
        source: "skill",
        agentId: "ag_1",
        agentHandle: "claude",
        agentName: "Claude Assistant",
      },
      {
        name: "notes",
        description: "Plugin command",
        source: "command",
      },
    ];

    const options = buildSlashCommandOptions(rawSkills, true);
    expect(options.filter((c) => c.name === "review")).toHaveLength(1);
    expect(options.find((c) => c.name === "review")?.kind).toBe("command");
    expect(options.some((c) => c.name === "custom_conflict")).toBe(false);
    expect(options.some((c) => c.name === "legacy_conflict")).toBe(false);
    expect(options.some((c) => c.name === "deploy-prod" && c.kind === "skill")).toBe(true);
    expect(options.some((c) => c.name === "notes" && c.kind === "command")).toBe(true);

    // Pasting "/deploy-prod now" with caret at end still fetches skills and marks it recognized
    const qc = makeQc();
    const { getByPlaceholderText, getByRole } = rtl.render(
      <QueryClientProvider client={qc}>
        <Composer
          conversation={{ type: "channel", id: "ch_1", label: "#general" }}
          mentionAgents={[makeAgent()]}
          fetchSkills={async () => rawSkills}
          onSend={async (body) => makeMessage({ body })}
        />
      </QueryClientProvider>,
    );

    const textarea = getByPlaceholderText(/Message/) as HTMLTextAreaElement;
    rtl.fireEvent.change(textarea, {
      target: { value: "/deploy-prod now", selectionStart: 16 },
    });
    await rtl.waitFor(() => {
      const badge = getByRole("status");
      expect(badge.getAttribute("aria-label")).toContain("Recognized slash command /deploy-prod");
    });
  });

  test("formatHttpErrorMessage extracts clean JSON error messages while preserving plain-text HTTP fallback", async () => {
    const { formatHttpErrorMessage } = await import("../src/api/httpError.ts");

    expect(
      formatHttpErrorMessage(
        400,
        JSON.stringify({ error: "slash commands cannot include attachments" }),
      ),
    ).toBe("slash commands cannot include attachments");
    expect(formatHttpErrorMessage(400, JSON.stringify({ message: "unknown command" }))).toBe(
      "unknown command",
    );
    expect(formatHttpErrorMessage(400, "plain bad request")).toBe("HTTP 400: plain bad request");
    expect(formatHttpErrorMessage(500, "", "Upload failed")).toBe("HTTP 500: Upload failed");
  });

  test("ChatView surfaces HTTP 400 slash command errors without clearing input, and refreshes agents/context after /model", async () => {
    const { ChatView } = await import("../src/components/ChatView.tsx");
    const { useAuthStore } = await import("../src/stores/authStore.ts");
    const { useNavStore } = await import("../src/stores/navStore.ts");

    useAuthStore.getState().setSession("tok_1", {
      id: "usr_1",
      username: "alice",
      displayName: "Alice",
      createdAt: 1000,
      updatedAt: 1000,
    });
    useAuthStore.getState().setOrgId("org_1");
    useNavStore.getState().selectChannel("prj_1", "ch_1");

    let agentsFetchCount = 0;
    let currentModel = "claude-sonnet-4-5";

    globalThis.fetch = (async (input: string | Request | URL, init?: RequestInit) => {
      const url = new URL(
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url,
        "http://localhost",
      );
      const method = init?.method ?? (input instanceof Request ? input.method : "GET");

      if (url.pathname.endsWith("/me/preferences")) {
        return Response.json({
          showTtft: true,
          showTps: true,
          hideAvatars: false,
          theme: "dark",
          density: "comfortable",
        });
      }
      if (url.pathname.endsWith("/agents")) {
        agentsFetchCount += 1;
        return Response.json([makeAgent({ model: currentModel })]);
      }
      if (url.pathname.endsWith("/projects")) return Response.json([]);
      if (url.pathname.endsWith("/workspaces")) return Response.json([]);
      if (url.pathname.endsWith("/messages") && method === "GET") return Response.json([]);
      if (url.pathname.endsWith("/messages") && method === "POST") {
        const payload = JSON.parse(String(init?.body ?? "{}")) as { body?: string };
        if (payload.body === "/bogus") {
          return Response.json({ error: "unknown command" }, { status: 400 });
        }
        if (payload.body === "/model claude-opus-4-6") {
          currentModel = "claude-opus-4-6";
          return Response.json(
            makeMessage({
              id: "m_model",
              senderType: "system",
              senderId: "system",
              body: "Updated @claude model to claude-opus-4-6.",
              metadata: { command: true, commandName: "model", command_name: "model" },
            }),
            { status: 201 },
          );
        }
        return Response.json(makeMessage({ id: "m_ok", body: payload.body ?? "" }), {
          status: 201,
        });
      }
      return Response.json([]);
    }) as typeof fetch;

    const qc = makeQc();
    const { getByPlaceholderText, getByRole, getByText } = rtl.render(
      <QueryClientProvider client={qc}>
        <ChatView />
      </QueryClientProvider>,
    );

    await rtl.waitFor(() => {
      expect(agentsFetchCount).toBeGreaterThanOrEqual(1);
    });

    const textarea = getByPlaceholderText(/Message/) as HTMLTextAreaElement;

    // 1. Unknown slash command returns HTTP 400 JSON -> clean alert shown and input preserved
    rtl.fireEvent.change(textarea, { target: { value: "/bogus", selectionStart: 6 } });
    rtl.fireEvent.click(getByRole("button", { name: "Send" }));

    await rtl.waitFor(() => {
      expect(getByRole("alert").textContent).toBe("unknown command");
    });
    expect(textarea.value).toBe("/bogus");

    // 2. /model succeeds -> system message renders and agents query invalidates & refetches
    const fetchesBeforeModel = agentsFetchCount;
    rtl.fireEvent.change(textarea, {
      target: { value: "/model claude-opus-4-6", selectionStart: 22 },
    });
    rtl.fireEvent.click(getByRole("button", { name: "Send" }));

    await rtl.waitFor(() => {
      expect(getByText(/Updated/)).toBeTruthy();
      expect(agentsFetchCount).toBeGreaterThan(fetchesBeforeModel);
    });
    expect(textarea.value).toBe("");
  });

  test("MembersPanel reset context surfaces JSON HTTP 400 error, clears error on retry success, and refreshes queries", async () => {
    const { MembersPanel } = await import("../src/components/agents/MembersPanel.tsx");
    const { useAuthStore } = await import("../src/stores/authStore.ts");

    useAuthStore.getState().setSession("tok_1", {
      id: "usr_1",
      username: "alice",
      displayName: "Alice",
      createdAt: 1000,
      updatedAt: 1000,
    });
    useAuthStore.getState().setOrgId("org_1");

    const ag1 = makeAgent();
    let failReset = true;
    let cleared = false;
    const sentClearBodies: string[] = [];

    globalThis.fetch = (async (input: string | Request | URL, init?: RequestInit) => {
      const path = new URL(
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url,
        "http://localhost",
      ).pathname;
      const method = init?.method ?? "GET";

      if (path.endsWith("/members") && method === "GET") {
        return Response.json([{ agent: ag1, runWorkspaceId: null }]);
      }
      if (path.endsWith("/context") && method === "GET") {
        const ctx: ConversationContext = {
          conversationType: "channel",
          conversationId: "ch_1",
          sessions: cleared
            ? []
            : [
                {
                  agentId: "ag_1",
                  agentName: "Claude Assistant",
                  kind: "claude",
                  sessionId: "sess_1",
                  model: "claude-sonnet-4-5",
                  contextTokens: 50_000,
                  contextWindow: 200_000,
                  updatedAt: Date.now(),
                },
              ],
        };
        return Response.json(ctx);
      }
      if (path.endsWith("/messages") && method === "POST") {
        const payload = JSON.parse(String(init?.body ?? "{}")) as { body?: string };
        if (payload.body) sentClearBodies.push(payload.body);
        if (failReset) {
          failReset = false;
          return Response.json({ error: "no enabled agents in conversation" }, { status: 400 });
        }
        cleared = true;
        return Response.json(
          makeMessage({
            id: "m_clear",
            senderType: "system",
            senderId: "system",
            body: "New context for all agents",
            metadata: { command: true, commandName: "new", command_name: "new", separator: true },
          }),
          { status: 201 },
        );
      }
      return Response.json([]);
    }) as typeof fetch;

    const qc = makeQc();
    const { getByRole, getByText, queryByRole } = rtl.render(
      <QueryClientProvider client={qc}>
        <MembersPanel agents={[ag1]} workspaces={sampleWorkspaces} activeChannel={sampleChannel} />
      </QueryClientProvider>,
    );

    await rtl.waitFor(() => expect(getByText("50k / 200k")).toBeTruthy());

    // First click fails with HTTP 400 JSON -> clean message displayed
    rtl.fireEvent.click(getByRole("button", { name: "Reset context (/clear)" }));
    await rtl.waitFor(() => {
      expect(getByRole("alert").textContent).toBe("no enabled agents in conversation");
    });

    // Retry succeeds -> error banner clears and context usage resets
    rtl.fireEvent.click(getByRole("button", { name: "Reset context (/clear)" }));
    await rtl.waitFor(() => {
      expect(getByText("No active context sessions")).toBeTruthy();
      expect(queryByRole("alert")).toBeNull();
    });
    expect(sentClearBodies).toEqual(["/clear", "/clear"]);
  });

  test("Composer preserves input and attachment when slash command with attachment fails with HTTP 400 JSON", async () => {
    const { Composer } = await import("../src/components/chat/Composer.tsx");
    const { createApiClient } = await import("../src/api/client.ts");

    class RejectSlashAttachmentXhr {
      upload = { onprogress: null as ((ev: ProgressEvent) => void) | null };
      status = 400;
      responseText = JSON.stringify({ error: "slash commands cannot include attachments" });
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      onabort: (() => void) | null = null;
      open() {}
      setRequestHeader() {}
      send() {
        this.onload?.();
      }
      abort() {}
    }
    globalThis.XMLHttpRequest = RejectSlashAttachmentXhr as unknown as typeof XMLHttpRequest;

    const api = createApiClient(() => "tok_1", "http://localhost:3000");
    const qc = makeQc();
    const { container, getByPlaceholderText, getByRole, getByText } = rtl.render(
      <QueryClientProvider client={qc}>
        <Composer
          conversation={{ type: "channel", id: "ch_1", label: "#general" }}
          mentionAgents={[makeAgent()]}
          onSend={(body, opts) => api.sendMessage("channel", "ch_1", body, opts)}
        />
      </QueryClientProvider>,
    );

    const fileInput = container.querySelector('input[type="file"]') as HTMLInputElement;
    const file = new File(["hello"], "spec.txt", { type: "text/plain" });
    rtl.fireEvent.change(fileInput, { target: { files: [file] } });
    expect(getByText("spec.txt")).toBeTruthy();

    const textarea = getByPlaceholderText(/Message/) as HTMLTextAreaElement;
    rtl.fireEvent.change(textarea, { target: { value: "/new", selectionStart: 4 } });
    rtl.fireEvent.click(getByRole("button", { name: "Send" }));

    await rtl.waitFor(() => {
      expect(getByRole("alert").textContent).toBe("slash commands cannot include attachments");
    });
    expect(textarea.value).toBe("/new");
    expect(getByText("spec.txt")).toBeTruthy();
  });

  test("useKernelWsBridge invalidates conversation-context, agents, and run/queue queries on system command message.created", async () => {
    const { useKernelWsBridge } = await import("../src/components/shell/useKernelWsBridge.ts");
    const { useAuthStore } = await import("../src/stores/authStore.ts");

    useAuthStore.getState().setSession("tok_ws", {
      id: "usr_1",
      username: "alice",
      displayName: "Alice",
      createdAt: 1000,
      updatedAt: 1000,
    });

    const origWs = globalThis.WebSocket;
    let lastWs: {
      onopen: (() => void) | null;
      onmessage: ((ev: { data: string }) => void) | null;
      onclose: ((ev: { code: number }) => void) | null;
      close: () => void;
    } | null = null;

    class MockWs {
      onopen: (() => void) | null = null;
      onmessage: ((ev: { data: string }) => void) | null = null;
      onclose: ((ev: { code: number }) => void) | null = null;
      constructor() {
        lastWs = this;
      }
      close() {}
    }
    globalThis.WebSocket = MockWs as unknown as typeof WebSocket;

    const qc = makeQc();
    const invalidated: unknown[][] = [];
    const origInvalidate = qc.invalidateQueries.bind(qc);
    qc.invalidateQueries = ((filters?: { queryKey?: unknown[] }) => {
      if (filters?.queryKey) invalidated.push(filters.queryKey);
      return origInvalidate(filters);
    }) as typeof qc.invalidateQueries;

    try {
      rtl.render(
        <QueryClientProvider client={qc}>
          <WsBridgeHarness useBridge={useKernelWsBridge} token="tok_ws" />
        </QueryClientProvider>,
      );

      expect(lastWs).toBeTruthy();
      rtl.act(() => {
        lastWs?.onopen?.();
        lastWs?.onmessage?.({
          data: JSON.stringify({
            type: "message.created",
            conversationType: "channel",
            conversationId: "ch_1",
            payload: {
              message: makeMessage({
                id: "m_ws_effort",
                senderType: "system",
                senderId: "system",
                body: "Updated @claude effort to high.",
                metadata: { command: true, commandName: "effort", command_name: "effort" },
              }),
            },
          }),
        });
        lastWs?.onmessage?.({
          data: JSON.stringify({
            type: "message.created",
            conversationType: "channel",
            conversationId: "ch_1",
            payload: {
              message: makeMessage({
                id: "m_ws_stop",
                senderType: "system",
                senderId: "system",
                body: "Stopped active runs for @claude.",
                metadata: { command: true, commandName: "stop", command_name: "stop" },
              }),
            },
          }),
        });
      });

      expect(invalidated).toContainEqual(["conversation-context", "usr_1", "channel", "ch_1"]);
      expect(invalidated).toContainEqual(["agents"]);
      expect(invalidated).toContainEqual(["queued-prompts", "usr_1", "channel", "ch_1"]);
      expect(invalidated).toContainEqual(["active-runs", "usr_1", "channel", "ch_1"]);
    } finally {
      globalThis.WebSocket = origWs;
    }
  });

  test("mentionTokenAt and mentionDisplayNamesToHandles support CJK prefixes, dotted names, and case-insensitive display names without matching emails", async () => {
    const { mentionDisplayNamesToHandles, mentionTokenAt } = await import(
      "../src/components/chat/composerParsing.ts"
    );
    const agents = [
      makeAgent({ id: "ag_1", name: "opus", handle: "claude" }),
      makeAgent({ id: "ag_2", name: "opus4.8", handle: "opus4_8" }),
      makeAgent({ id: "ag_3", name: "Fake Agent", handle: "fake-default" }),
    ];

    expect(mentionTokenAt("你好@opus4.8", "你好@opus4.8".length)).toEqual({
      start: 2,
      end: 10,
      query: "opus4.8",
    });
    expect(mentionTokenAt("foo@opus", "foo@opus".length)).toBeNull();
    expect(mentionDisplayNamesToHandles("你好@opus 和 @opus4.8 还有 @Opus", agents)).toBe(
      "你好@claude 和 @opus4_8 还有 @claude",
    );
    expect(mentionDisplayNamesToHandles("email foo@opus.com stays intact", agents)).toBe(
      "email foo@opus.com stays intact",
    );
  });

  test("ChatView Composer only autocompletes bound enabled channel members, never unbound org agents", async () => {
    const { ChatView } = await import("../src/components/ChatView.tsx");
    const { useAuthStore } = await import("../src/stores/authStore.ts");
    const { useNavStore } = await import("../src/stores/navStore.ts");

    useAuthStore.getState().setSession("tok_bound", {
      id: "usr_1",
      username: "alice",
      displayName: "Alice",
      createdAt: 1000,
      updatedAt: 1000,
    });
    useAuthStore.getState().setOrgId("org_1");
    useNavStore.getState().selectChannel("prj_1", "ch_1");

    const boundAgent = makeAgent({ id: "ag_bound", name: "opus", handle: "claude" });
    const unboundAgent = makeAgent({ id: "ag_unbound", name: "hydrogen", handle: "hydrogen" });
    const disabledBound = makeAgent({
      id: "ag_disabled",
      name: "disabled-bot",
      handle: "disabled_bot",
      flags: { enabled: false, fastMode: false, yoloMode: false },
    });

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const json = (data: unknown) =>
        new Response(JSON.stringify(data), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      if (url.includes("/api/core/me/preferences"))
        return json({ theme: "light", hideAvatars: false });
      if (url.includes("/api/core/orgs/org_1/agents")) {
        return json([boundAgent, unboundAgent, disabledBound]);
      }
      if (url.includes("/api/core/orgs/org_1/projects")) return json([]);
      if (url.includes("/api/core/orgs/org_1/workspaces")) return json([]);
      if (url.includes("/api/core/channels/ch_1/members")) {
        return json([
          { agent: boundAgent, runWorkspaceId: null },
          { agent: disabledBound, runWorkspaceId: null },
        ]);
      }
      if (url.includes("/messages")) return json([]);
      return json([]);
    }) as unknown as typeof fetch;

    const qc = makeQc();
    const { getByPlaceholderText, queryByText } = rtl.render(
      <QueryClientProvider client={qc}>
        <ChatView conversationLabel="#general" />
      </QueryClientProvider>,
    );

    const textarea = getByPlaceholderText(/Message #general/) as HTMLTextAreaElement;
    await rtl.waitFor(() => {
      rtl.fireEvent.change(textarea, { target: { value: "@", selectionStart: 1 } });
      expect(queryByText("@claude")).toBeTruthy();
    });
    expect(queryByText("@hydrogen")).toBeNull();
    expect(queryByText("@disabled_bot")).toBeNull();
  });
});
