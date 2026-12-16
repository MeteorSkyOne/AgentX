import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { Agent, Channel, Message, Project, Thread, Workspace } from "@agentx/protocol";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { installDomTestEnvironment } from "./setup-dom.ts";

installDomTestEnvironment();

let rtl: typeof import("@testing-library/react/pure");
let webCore: typeof import("../src/index.ts");
let origConfirm: typeof window.confirm;
let origWebSocket: typeof globalThis.WebSocket;

beforeAll(async () => {
  rtl = await import("@testing-library/react/pure");
  webCore = await import("../src/index.ts");
  origConfirm = window.confirm;
  origWebSocket = globalThis.WebSocket;
});

const USER = {
  id: "usr_1",
  username: "alice",
  displayName: "Alice",
  avatarUrl: null,
  isAdmin: true,
  createdAt: 1,
  updatedAt: 1,
};

const BASE_AGENT: Agent = {
  id: "ag_1",
  orgId: "org_1",
  kind: "claude",
  name: "Coder",
  handle: "coder",
  description: "",
  systemPrompt: "",
  systemPromptMode: "append",
  model: "",
  effort: "",
  configWorkspaceId: "ws_cfg",
  defaultWorkspaceId: null,
  flags: {
    enabled: true,
    allowTools: true,
    allowMcp: true,
    allowNetwork: true,
    allowFileWrite: true,
    allowShell: true,
  },
  env: {},
  mcpConfig: { disabledTools: [], disabledPlugins: [] },
  runtimeConfig: {},
  createdAt: 1,
  updatedAt: 1,
};

const BASE_CHANNEL: Channel = {
  id: "ch_1",
  orgId: "org_1",
  projectId: "prj_1",
  name: "general",
  type: "text",
  description: "",
  topic: "",
  teamMode: false,
  teamMaxBatches: 1,
  teamMaxRuns: 1,
  archivedAt: null,
  createdAt: 1,
  updatedAt: 1,
};

const BASE_THREAD: Thread = {
  id: "thr_1",
  orgId: "org_1",
  projectId: "prj_1",
  channelId: "ch_forum",
  title: "Release Plan",
  createdBy: "usr_1",
  archivedAt: null,
  createdAt: 1,
  updatedAt: 1,
};

function jsonRes(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function ShellQueriesProbe({
  useAppShellQueriesHook,
  api,
}: {
  useAppShellQueriesHook: typeof import("../src/components/shell/useAppShellQueries.ts").useAppShellQueries;
  api: ReturnType<typeof webCore.createApiClient>;
}) {
  const orgId = webCore.useAuthStore((s) => s.orgId);
  const setOrgId = webCore.useAuthStore((s) => s.setOrgId);
  const projectId = webCore.useNavStore((s) => s.projectId);
  const channelId = webCore.useNavStore((s) => s.channelId);
  const threadId = webCore.useNavStore((s) => s.threadId);
  const selectProject = webCore.useNavStore((s) => s.selectProject);
  const selectChannel = webCore.useNavStore((s) => s.selectChannel);
  const selectThread = webCore.useNavStore((s) => s.selectThread);
  const q = useAppShellQueriesHook({
    api,
    token: "tok_1",
    userId: USER.id,
    orgId,
    projectId,
    channelId,
    threadId,
    setOrgId,
    selectProject,
    selectChannel,
    selectThread,
  });
  return <div data-testid="probe">{q.activeChannel?.id ?? "none"}</div>;
}

function WsBridgeProbe({
  useKernelWsBridgeHook,
  token,
}: {
  useKernelWsBridgeHook: typeof import("../src/components/shell/useKernelWsBridge.ts").useKernelWsBridge;
  token: string;
}) {
  useKernelWsBridgeHook(token);
  return null;
}

function UnreadBadgeHost({
  useKernelWsBridgeHook,
  SidebarPanelsComp,
  ChatViewComp,
  token,
}: {
  useKernelWsBridgeHook: typeof import("../src/components/shell/useKernelWsBridge.ts").useKernelWsBridge;
  SidebarPanelsComp: typeof import("../src/components/shell/SidebarPanels.tsx").SidebarPanels;
  ChatViewComp: typeof import("../src/components/ChatView.tsx").ChatView;
  token: string;
}) {
  useKernelWsBridgeHook(token);
  return (
    <div>
      <SidebarPanelsComp />
      <ChatViewComp />
    </div>
  );
}

describe("M5 parity regressions (D-43..D-49)", () => {
  const origFetch = globalThis.fetch;
  const origObjUrl = URL.createObjectURL;
  const origRevUrl = URL.revokeObjectURL;

  afterEach(() => {
    rtl.cleanup();
    globalThis.fetch = origFetch;
    if (origWebSocket) globalThis.WebSocket = origWebSocket;
    if (typeof window !== "undefined" && origConfirm) {
      window.confirm = origConfirm;
    }
    URL.createObjectURL = origObjUrl;
    URL.revokeObjectURL = origRevUrl;
    localStorage.clear();
    webCore.useNavStore.getState().reset();
    webCore.useAuthStore.getState().clearSession();
    webCore.useChatStore.getState().reset();
    webCore.useLayoutStore.getState().reset();
    webCore.useSlotStore.getState().clear();
    webCore.useStreamStore.getState().reset();
    webCore.usePreferencesStore.getState().reset();
  });

  test("D-43: navStore persists agentx:last-selection and reads legacy keys", async () => {
    const { NAV_SELECTION_STORAGE_KEY, readStoredNavSelection, useNavStore } = await import(
      "../src/index.ts"
    );

    useNavStore.getState().selectChannel("prj_1", "ch_forum");
    useNavStore.getState().selectThread("thr_42");
    const saved = JSON.parse(localStorage.getItem(NAV_SELECTION_STORAGE_KEY) ?? "{}") as Record<
      string,
      unknown
    >;
    expect(saved.projectId).toBe("prj_1");
    expect(saved.channelId).toBe("ch_forum");
    expect(saved.threadId).toBe("thr_42");

    useNavStore.getState().reset();
    expect(localStorage.getItem(NAV_SELECTION_STORAGE_KEY)).toBeNull();

    localStorage.setItem(
      NAV_SELECTION_STORAGE_KEY,
      JSON.stringify({
        organizationID: "org_legacy",
        projectID: "prj_legacy",
        conversationType: "thread",
        conversationID: "thr_legacy",
      }),
    );
    expect(readStoredNavSelection()).toEqual({
      orgId: "org_legacy",
      projectId: "prj_legacy",
      channelId: null,
      threadId: "thr_legacy",
    });
  });

  test("D-43: useAppShellQueries clears stale channelId and auto-selects first visible channel", async () => {
    const { createApiClient, NAV_SELECTION_STORAGE_KEY, useAuthStore, useNavStore } = await import(
      "../src/index.ts"
    );
    const { useAppShellQueries } = await import("../src/components/shell/useAppShellQueries.ts");

    localStorage.setItem(
      NAV_SELECTION_STORAGE_KEY,
      JSON.stringify({ orgId: "org_1", projectId: "prj_1", channelId: "ch_stale", threadId: null }),
    );
    useNavStore.setState({
      orgId: "org_1",
      projectId: "prj_1",
      channelId: "ch_stale",
      threadId: null,
    });
    useAuthStore.getState().setSession("tok_1", USER);

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = new URL(
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url,
        "http://localhost",
      );
      if (url.pathname === "/api/core/orgs") {
        return jsonRes([{ id: "org_1", name: "Org", slug: "org", role: "owner", createdAt: 1 }]);
      }
      if (url.pathname === "/api/core/orgs/org_1/projects") {
        const prj: Project = {
          id: "prj_1",
          orgId: "org_1",
          name: "Repo",
          description: "",
          workspaceId: null,
          createdAt: 1,
          updatedAt: 1,
        };
        return jsonRes([prj]);
      }
      if (url.pathname === "/api/core/projects/prj_1/channels") {
        return jsonRes([BASE_CHANNEL]);
      }
      if (url.pathname === "/api/core/orgs/org_1/agents") return jsonRes([]);
      if (url.pathname === "/api/core/orgs/org_1/workspaces") return jsonRes([]);
      if (url.pathname === "/api/core/runtimes") return jsonRes([]);
      if (url.pathname.endsWith("/members")) return jsonRes([]);
      return jsonRes([]);
    }) as typeof fetch;

    const api = createApiClient(() => useAuthStore.getState().token);

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const view = rtl.render(
      <QueryClientProvider client={qc}>
        <ShellQueriesProbe useAppShellQueriesHook={useAppShellQueries} api={api} />
      </QueryClientProvider>,
    );

    await rtl.waitFor(() => expect(view.getByTestId("probe").textContent).toBe("ch_1"));
    expect(useNavStore.getState().channelId).toBe("ch_1");
    expect(useAuthStore.getState().orgRole).toBe("owner");
    view.unmount();
  });

  test("D-44: compact density sets document.documentElement.dataset.density and theme.css includes compact rules", async () => {
    const { usePreferencesStore } = await import("../src/index.ts");
    usePreferencesStore.getState().setPreferences({
      density: "compact",
      showTtft: true,
      showTps: true,
      hideAvatars: false,
      theme: "dark",
    });
    expect(document.documentElement.dataset.density).toBe("compact");

    const css = readFileSync(resolve(import.meta.dir, "../src/styles/theme.css"), "utf8");
    expect(css).toContain('[data-density="compact"]');
  });

  test("D-45: AuthGate masks setupToken as password and shows statusQuery.isError banner", async () => {
    const { AuthGate } = await import("../src/components/AuthGate.tsx");

    let mode: "setup" | "error" = "setup";
    globalThis.fetch = (async () => {
      if (mode === "error") {
        return new Response("Server unavailable", { status: 503 });
      }
      return jsonRes({ needsSetup: true, allowRegistration: true });
    }) as typeof fetch;

    const qc1 = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const setupView = rtl.render(
      <QueryClientProvider client={qc1}>
        <AuthGate>
          <div>Inside</div>
        </AuthGate>
      </QueryClientProvider>,
    );
    await rtl.waitFor(() => {
      const setupInput = setupView.container.querySelector(
        'input[name="setupToken"]',
      ) as HTMLInputElement | null;
      expect(setupInput).not.toBeNull();
      expect(setupInput?.type).toBe("password");
    });
    setupView.unmount();

    mode = "error";
    const qc2 = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const errView = rtl.render(
      <QueryClientProvider client={qc2}>
        <AuthGate>
          <div>Inside</div>
        </AuthGate>
      </QueryClientProvider>,
    );
    await rtl.waitFor(() => {
      const alert = errView.container.querySelector('[role="alert"]');
      expect(alert?.textContent).toBeTruthy();
    });
    errView.unmount();
  });

  test("D-46: ProjectRail preserves aria-label with Search messages title, and MobileHeader supports Edit/Archive post", async () => {
    const { ProjectRail } = await import("../src/components/shell/ProjectRail.tsx");
    const { MobileHeader } = await import("../src/components/shell/MobileHeader.tsx");
    const { TooltipProvider } = await import("../src/ui/tooltip.tsx");

    const rail = rtl.render(
      <TooltipProvider>
        <ProjectRail
          orgs={[]}
          projects={[]}
          activeProjectId={null}
          onSelectOrg={() => {}}
          onSelectProject={() => {}}
          onCreateProject={async () => {
            throw new Error("unused");
          }}
          onOpenSearch={() => {}}
        />
      </TooltipProvider>,
    );
    const searchBtn = rail.getByRole("button", { name: "Search projects" });
    expect(searchBtn.getAttribute("title")).toBe("Search messages");
    rail.unmount();

    const updates: Array<{ id: string; patch: { title?: string; archived?: boolean } }> = [];
    const archives: string[] = [];
    const header = rtl.render(
      <MobileHeader
        activeChannel={{ ...BASE_CHANNEL, id: "ch_forum", name: "forum", type: "forum" }}
        activeThread={BASE_THREAD}
        boundAgents={[]}
        wsStatus="connected"
        onOpenNav={() => {}}
        onUpdateThread={async (id, patch) => {
          updates.push({ id, patch });
          return { ...BASE_THREAD, ...patch };
        }}
        onArchiveThread={async (id) => {
          archives.push(id);
        }}
      />,
    );

    rtl.fireEvent.click(header.getByRole("button", { name: "Edit post" }));
    const titleInput = await rtl.waitFor(() => header.getByDisplayValue("Release Plan"));
    rtl.fireEvent.change(titleInput, { target: { value: "Updated Plan" } });
    rtl.fireEvent.click(header.getByRole("button", { name: "Save post" }));
    await rtl.waitFor(() => expect(updates).toHaveLength(1));
    expect(updates[0]).toEqual({ id: "thr_1", patch: { title: "Updated Plan" } });

    rtl.fireEvent.click(header.getByRole("button", { name: "Archive post" }));
    await rtl.waitFor(() => expect(archives).toEqual(["thr_1"]));
    header.unmount();
  });

  test("D-47: background message.created updates unread badge, replyTo preview renders, failed runs show banner, and MarkdownRenderer uses workspaceFileFetcher", async () => {
    const { registerWorkspaceFileFetcher, useAuthStore, useChatStore, useNavStore } = await import(
      "../src/index.ts"
    );
    const { useKernelWsBridge } = await import("../src/components/shell/useKernelWsBridge.ts");
    const { MessageItem } = await import("../src/components/chat/MessageItems.tsx");
    const { StreamingItem } = await import("../src/components/chat/ProcessTimeline.tsx");
    const { createInitialStreamDataState, reduceStreamEvent } = await import(
      "../src/stores/streamStoreReducers.ts"
    );
    const { MarkdownRenderer } = await import("../src/components/chat/MarkdownRenderer.tsx");

    // (a) Background channel unread count on message.created
    useAuthStore.getState().setSession("tok_1", USER);
    useNavStore.getState().selectChannel("prj_1", "ch_active");
    let latestSocket: {
      onopen: (() => void) | null;
      onmessage: ((ev: { data: string }) => void) | null;
    } | null = null;
    class MockWs {
      onopen: (() => void) | null = null;
      onmessage: ((ev: { data: string }) => void) | null = null;
      onclose: ((ev: { code: number }) => void) | null = null;
      onerror: (() => void) | null = null;
      constructor() {
        latestSocket = this;
      }
      close() {}
      send() {}
    }
    globalThis.WebSocket = MockWs as unknown as typeof WebSocket;

    const qc = new QueryClient();
    const bridgeView = rtl.render(
      <QueryClientProvider client={qc}>
        <WsBridgeProbe useKernelWsBridgeHook={useKernelWsBridge} token="tok_1" />
      </QueryClientProvider>,
    );
    expect(latestSocket).not.toBeNull();
    rtl.act(() => {
      latestSocket?.onopen?.();
      latestSocket?.onmessage?.({
        data: JSON.stringify({
          type: "message.created",
          conversationType: "channel",
          conversationId: "ch_bg",
          payload: {
            message: {
              id: "msg_bg",
              orgId: "org_1",
              projectId: "prj_1",
              conversationType: "channel",
              conversationId: "ch_bg",
              senderId: "usr_other",
              senderType: "user",
              body: "ping",
              replyToId: null,
              seq: 1,
              createdAt: 10,
              updatedAt: 10,
              editedAt: null,
              deletedAt: null,
              metadata: {},
            },
          },
        }),
      });
    });
    expect(useChatStore.getState().unreadCountByChannel.ch_bg).toBe(1);
    bridgeView.unmount();

    // (b) Server-embedded replyTo preview + deleted reply preview
    const msgWithReply: Message = {
      id: "msg_child",
      orgId: "org_1",
      projectId: "prj_1",
      conversationType: "channel",
      conversationId: "ch_1",
      senderId: "usr_1",
      senderType: "user",
      body: "Replying now",
      attachments: [],
      replyToId: "msg_parent",
      replyTo: {
        id: "msg_parent",
        senderId: "ag_1",
        senderType: "agent",
        senderName: "Coder",
        body: "Earlier summary text",
        deleted: false,
      },
      seq: 2,
      createdAt: 20,
      updatedAt: 20,
      editedAt: null,
      deletedAt: null,
      metadata: {},
    };
    const msgView = rtl.render(
      <MessageItem
        message={msgWithReply}
        agentByID={new Map([[BASE_AGENT.id, BASE_AGENT]])}
        messagesByID={new Map()}
        getToken={() => "tok_1"}
      />,
    );
    expect(msgView.getByText(/Earlier summary text/)).toBeDefined();
    msgView.unmount();

    const deletedReplyView = rtl.render(
      <MessageItem
        message={{
          ...msgWithReply,
          replyTo: {
            id: "msg_parent",
            senderId: null,
            senderType: null,
            senderName: null,
            body: "",
            deleted: true,
          },
        }}
        agentByID={new Map()}
        messagesByID={new Map()}
        getToken={() => "tok_1"}
      />,
    );
    expect(deletedReplyView.getByText("Referenced message deleted")).toBeDefined();
    deletedReplyView.unmount();

    // (c) Unpersisted vs persisted run.failed + StreamingItem failed banner
    const scope = { conversationType: "channel" as const, conversationId: "ch_1" };
    let streamState = createInitialStreamDataState();
    streamState = {
      ...streamState,
      ...reduceStreamEvent(
        streamState,
        "run.started",
        { runId: "run_err", agentId: "ag_1" },
        scope,
      ),
    };
    streamState = {
      ...streamState,
      ...reduceStreamEvent(
        streamState,
        "run.failed",
        { runId: "run_err", agentId: "ag_1", error: "Provider quota exceeded", persisted: false },
        scope,
      ),
    };
    const failedRun = streamState.runs.run_err;
    if (!failedRun) throw new Error("expected failed run");
    expect(failedRun.error).toBe("Provider quota exceeded");

    const streamView = rtl.render(<StreamingItem item={failedRun} agentName="Coder" />);
    expect(streamView.getByText("Failed")).toBeDefined();
    expect(streamView.getByText("Provider quota exceeded")).toBeDefined();
    streamView.unmount();

    const clearedState = {
      ...streamState,
      ...reduceStreamEvent(
        streamState,
        "run.failed",
        { runId: "run_err", agentId: "ag_1", error: "Persisted failure", persisted: true },
        scope,
      ),
    };
    expect(clearedState.runs.run_err).toBeUndefined();

    // (d) Workspace image seam via registerWorkspaceFileFetcher
    URL.createObjectURL = () => "blob:ws-seam-img";
    URL.revokeObjectURL = () => {};
    const fetched: Array<{ wsId: string; path: string }> = [];
    const disposeFetcher = registerWorkspaceFileFetcher(async (wsId, path) => {
      fetched.push({ wsId, path });
      return new Blob(["img"], { type: "image/png" });
    });
    const mdView = rtl.render(
      <MarkdownRenderer
        text="![Architecture](./arch.png)"
        workspaceId="ws_1"
        relativeLinkBasePath="docs/README.md"
      />,
    );
    await rtl.waitFor(() => {
      expect(fetched).toEqual([{ wsId: "ws_1", path: "docs/arch.png" }]);
      expect(mdView.container.querySelector("img")?.getAttribute("src")).toBe("blob:ws-seam-img");
    });
    mdView.unmount();
    disposeFetcher();
  });

  test("D-48: ThreadForum uses Archive confirmation copy and supports Reopen post", async () => {
    const { ThreadForum } = await import("../src/components/shell/ThreadForum.tsx");
    const confirmMessages: string[] = [];
    window.confirm = ((msg?: string) => {
      confirmMessages.push(msg ?? "");
      return true;
    }) as typeof window.confirm;

    const reopened: Array<{ id: string; patch: { title?: string; archived?: boolean } }> = [];
    const archivedIds: string[] = [];
    const forumQc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const forum = rtl.render(
      <QueryClientProvider client={forumQc}>
        <ThreadForum
          channelId="ch_forum"
          threads={[
            BASE_THREAD,
            { ...BASE_THREAD, id: "thr_arch", title: "Old Thread", archivedAt: 12345 },
          ]}
          onSelectThread={() => {}}
          onCreateThread={async () => BASE_THREAD}
          onUpdateThread={async (id, patch) => {
            reopened.push({ id, patch });
            return BASE_THREAD;
          }}
          onArchiveThread={async (thr) => {
            archivedIds.push(thr.id);
          }}
        />
      </QueryClientProvider>,
    );

    rtl.fireEvent.click(forum.getByRole("button", { name: "Archive post" }));
    await rtl.waitFor(() => expect(archivedIds).toEqual(["thr_1"]));
    expect(confirmMessages[0]).toContain('Archive "Release Plan"?');

    rtl.fireEvent.click(forum.getByLabelText("Show archived posts"));
    rtl.fireEvent.click(
      await rtl.waitFor(() => forum.getByRole("button", { name: "Reopen post" })),
    );
    await rtl.waitFor(() =>
      expect(reopened).toEqual([{ id: "thr_arch", patch: { archived: false } }]),
    );
    forum.unmount();
  });

  test("D-49: AgentDetailsPanel supports editable handle, Files tab via registerWorkspaceBrowser, and ?force=true limits refresh", async () => {
    const { registerWorkspaceBrowser, useAuthStore } = await import("../src/index.ts");
    const { AgentDetailsPanel } = await import("../src/components/agents/AgentDetailsPanel.tsx");

    useAuthStore.getState().setSession("tok_1", USER);
    const seenUrls: string[] = [];
    let patchBody: Record<string, unknown> | null = null;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const urlStr =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      seenUrls.push(urlStr);
      const url = new URL(urlStr, "http://localhost");
      if (url.pathname.endsWith("/limits")) {
        return jsonRes({
          available: true,
          provider: "claude",
          fetchedAt: 1,
          stale: false,
          source: "live",
          windows: [],
        });
      }
      if (
        url.pathname === "/api/core/agents/ag_1" &&
        (init?.method ?? "GET").toUpperCase() === "PATCH"
      ) {
        patchBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        return jsonRes({ ...BASE_AGENT, ...patchBody });
      }
      if (url.pathname.endsWith("/channels")) return jsonRes([]);
      return jsonRes({});
    }) as typeof fetch;

    const browserCalls: Array<{ workspaceId: string; initialPath?: string; compact: boolean }> = [];
    const disposeBrowser = registerWorkspaceBrowser(
      ({ workspaceId, initialPath, compact = false }) => {
        browserCalls.push({ workspaceId, initialPath, compact });
        return (
          <div data-testid="mock-agent-workspace-browser">
            {workspaceId}:{initialPath}
          </div>
        );
      },
    );

    const workspaces: Workspace[] = [
      {
        id: "ws_cfg",
        orgId: "org_1",
        name: "Agent Config",
        path: "/cfg",
        type: "config",
        createdAt: 1,
        updatedAt: 1,
      },
    ];
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const panel = rtl.render(
      <QueryClientProvider client={qc}>
        <AgentDetailsPanel agents={[BASE_AGENT]} workspaces={workspaces} selectedAgentId="ag_1" />
      </QueryClientProvider>,
    );

    // Editable handle
    const handleInput = panel.getByLabelText("Handle") as HTMLInputElement;
    expect(handleInput.disabled).toBe(false);
    rtl.fireEvent.change(handleInput, { target: { value: "coder_v2" } });
    rtl.fireEvent.click(panel.getByRole("button", { name: "Save" }));
    await rtl.waitFor(() => expect(patchBody).toMatchObject({ handle: "coder_v2" }));

    // Provider limits refresh with ?force=true
    const refreshBtn = await rtl.waitFor(() =>
      panel.getByRole("button", { name: "Refresh usage limits" }),
    );
    rtl.fireEvent.click(refreshBtn);
    await rtl.waitFor(() =>
      expect(seenUrls.some((u) => u.includes("/limits?force=true"))).toBe(true),
    );

    // Files tab renders registered workspaceBrowser with configWorkspaceId & CLAUDE.md
    const filesTab = panel.getByRole("tab", { name: /Files/i });
    rtl.fireEvent.pointerDown(filesTab, { button: 0, pointerType: "mouse" });
    rtl.fireEvent.mouseDown(filesTab, { button: 0 });
    rtl.fireEvent.click(filesTab);
    await rtl.waitFor(() =>
      expect(panel.getByTestId("mock-agent-workspace-browser").textContent).toBe(
        "ws_cfg:CLAUDE.md",
      ),
    );
    expect(browserCalls).toEqual([
      { workspaceId: "ws_cfg", initialPath: "CLAUDE.md", compact: false },
    ]);

    panel.unmount();
    disposeBrowser();
    qc.clear();
  });

  test("D-43 regression: multi-org reload preserves saved orgId in localStorage until orgsQuery resolves", async () => {
    const { createApiClient, NAV_SELECTION_STORAGE_KEY, useAuthStore, useNavStore } = await import(
      "../src/index.ts"
    );
    const { useAppShellQueries } = await import("../src/components/shell/useAppShellQueries.ts");

    localStorage.setItem(
      NAV_SELECTION_STORAGE_KEY,
      JSON.stringify({
        orgId: "org_2",
        projectId: "prj_2",
        channelId: "ch_2",
        threadId: "thr_2",
      }),
    );
    useNavStore.setState({
      projectId: "prj_2",
      channelId: "ch_2",
      threadId: "thr_2",
    });
    useAuthStore.getState().setSession("tok_1", USER, null);

    let resolveOrgs!: (res: Response) => void;
    globalThis.fetch = ((input: RequestInfo | URL) => {
      const url = new URL(
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url,
        "http://localhost",
      );
      if (url.pathname === "/api/core/orgs") {
        return new Promise<Response>((r) => {
          resolveOrgs = r;
        });
      }
      if (url.pathname === "/api/core/orgs/org_1/projects") {
        return Promise.resolve(
          jsonRes([
            {
              id: "prj_1",
              orgId: "org_1",
              name: "P1",
              description: "",
              workspaceId: null,
              createdAt: 1,
              updatedAt: 1,
            },
          ]),
        );
      }
      if (url.pathname === "/api/core/orgs/org_2/projects") {
        return Promise.resolve(
          jsonRes([
            {
              id: "prj_2",
              orgId: "org_2",
              name: "P2",
              description: "",
              workspaceId: null,
              createdAt: 1,
              updatedAt: 1,
            },
          ]),
        );
      }
      if (url.pathname === "/api/core/projects/prj_2/channels") {
        return Promise.resolve(
          jsonRes([
            { ...BASE_CHANNEL, id: "ch_2", orgId: "org_2", projectId: "prj_2", type: "forum" },
          ]),
        );
      }
      if (url.pathname === "/api/core/channels/ch_2/threads") {
        return Promise.resolve(
          jsonRes([
            { ...BASE_THREAD, id: "thr_2", orgId: "org_2", projectId: "prj_2", channelId: "ch_2" },
          ]),
        );
      }
      return Promise.resolve(jsonRes([]));
    }) as typeof fetch;

    const api = createApiClient(() => useAuthStore.getState().token);
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const view = rtl.render(
      <QueryClientProvider client={qc}>
        <ShellQueriesProbe useAppShellQueriesHook={useAppShellQueries} api={api} />
      </QueryClientProvider>,
    );

    await rtl.waitFor(() => expect(typeof resolveOrgs).toBe("function"));
    resolveOrgs(
      jsonRes([
        { id: "org_1", name: "Org 1", slug: "org1", role: "owner", createdAt: 1 },
        { id: "org_2", name: "Org 2", slug: "org2", role: "owner", createdAt: 2 },
      ]),
    );

    await rtl.waitFor(() => expect(useAuthStore.getState().orgId).not.toBeNull());
    expect(useAuthStore.getState().orgId).toBe("org_2");
    expect(useNavStore.getState().projectId).toBe("prj_2");
    expect(useNavStore.getState().channelId).toBe("ch_2");
    expect(useNavStore.getState().threadId).toBe("thr_2");
    view.unmount();
    qc.clear();
  });

  test("D-47(c) regression: AgentsSidebar does not show running indicator for unpersisted run.failed", async () => {
    const { useStreamStore } = await import("../src/index.ts");
    const { AgentsSidebar } = await import("../src/components/agents/AgentsSidebar.tsx");

    useStreamStore
      .getState()
      .applyEvent(
        "run.started",
        { runId: "run_fail", agentId: BASE_AGENT.id },
        { conversationType: "channel", conversationId: "ch_1" },
      );
    useStreamStore
      .getState()
      .applyEvent(
        "run.failed",
        { runId: "run_fail", agentId: BASE_AGENT.id, error: "Quota exceeded", persisted: false },
        { conversationType: "channel", conversationId: "ch_1" },
      );

    const view = rtl.render(
      <AgentsSidebar
        agents={[BASE_AGENT]}
        boundAgentIds={new Set([BASE_AGENT.id])}
        onInspectAgent={() => {}}
        onCreateAgent={() => {}}
        onManageAgents={() => {}}
      />,
    );

    expect(
      view.queryByTestId(`agent-running-${BASE_AGENT.id}`)?.getAttribute("data-testid") ?? null,
    ).toBeNull();
    view.unmount();
  });

  test("D-47(a) regression: unread badge clears on switching to channel and does not resurrect on switching away", async () => {
    const { useAuthStore, useNavStore } = await import("../src/index.ts");
    const { useKernelWsBridge } = await import("../src/components/shell/useKernelWsBridge.ts");
    const { ChatView } = await import("../src/components/ChatView.tsx");
    const { SidebarPanels } = await import("../src/components/shell/SidebarPanels.tsx");

    useAuthStore.getState().setSession("tok_1", USER, "org_1");
    useNavStore.getState().selectChannel("prj_1", "ch_active");

    let latestWs: {
      onopen: (() => void) | null;
      onmessage: ((e: { data: string }) => void) | null;
    } | null = null;
    class MockWs {
      onopen: (() => void) | null = null;
      onmessage: ((e: { data: string }) => void) | null = null;
      onclose: ((e: { code: number }) => void) | null = null;
      onerror: (() => void) | null = null;
      constructor() {
        latestWs = this;
      }
      close() {}
      send() {}
    }
    globalThis.WebSocket = MockWs as unknown as typeof WebSocket;

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = new URL(
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url,
        "http://localhost",
      );
      if (url.pathname === "/api/core/projects/prj_1/channels") {
        return jsonRes([
          { ...BASE_CHANNEL, id: "ch_active", name: "active" },
          { ...BASE_CHANNEL, id: "ch_bg", name: "bg" },
        ]);
      }
      return jsonRes([]);
    }) as typeof fetch;

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const view = rtl.render(
      <QueryClientProvider client={qc}>
        <UnreadBadgeHost
          useKernelWsBridgeHook={useKernelWsBridge}
          SidebarPanelsComp={SidebarPanels}
          ChatViewComp={ChatView}
          token="tok_1"
        />
      </QueryClientProvider>,
    );

    await rtl.waitFor(() => expect(view.getByText("bg")).toBeDefined());

    rtl.act(() => {
      latestWs?.onopen?.();
      latestWs?.onmessage?.({
        data: JSON.stringify({
          type: "message.created",
          conversationType: "channel",
          conversationId: "ch_bg",
          payload: {
            message: {
              id: "msg_bg_1",
              orgId: "org_1",
              projectId: "prj_1",
              conversationType: "channel",
              conversationId: "ch_bg",
              senderId: "usr_other",
              senderType: "user",
              body: "hello",
              replyToId: null,
              attachments: [],
              createdAt: 10,
              updatedAt: 10,
              metadata: {},
            },
          },
        }),
      });
    });

    await rtl.waitFor(() =>
      expect(view.getByRole("button", { name: /^# bg/ }).textContent).toBe("bg1"),
    );

    rtl.act(() => {
      useNavStore.getState().selectChannel("prj_1", "ch_bg");
    });
    await rtl.waitFor(() =>
      expect(view.getByRole("button", { name: /^# bg/ }).textContent).toBe("bg"),
    );

    rtl.act(() => {
      useNavStore.getState().selectChannel("prj_1", "ch_active");
    });
    await Bun.sleep(20);
    expect(view.getByRole("button", { name: /^# bg/ }).textContent).toBe("bg");

    view.unmount();
    qc.clear();
  });

  test("D-43 regression: empty projects/channels clears stale projectId/channelId", async () => {
    const { createApiClient, useAuthStore, useNavStore } = await import("../src/index.ts");
    const { useAppShellQueries } = await import("../src/components/shell/useAppShellQueries.ts");

    useAuthStore.getState().setSession("tok_1", USER, "org_1");
    useNavStore.setState({ projectId: "prj_stale", channelId: "ch_stale", threadId: "thr_stale" });

    let channelsMode: "empty" | "ok" = "ok";
    let projectsMode: "empty" | "ok" = "ok";
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = new URL(
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url,
        "http://localhost",
      );
      if (url.pathname === "/api/core/orgs") {
        return jsonRes([{ id: "org_1", name: "Org", slug: "org", role: "owner", createdAt: 1 }]);
      }
      if (url.pathname === "/api/core/orgs/org_1/projects") {
        return jsonRes(
          projectsMode === "empty"
            ? []
            : [
                {
                  id: "prj_stale",
                  orgId: "org_1",
                  name: "Repo",
                  description: "",
                  workspaceId: null,
                  createdAt: 1,
                  updatedAt: 1,
                },
              ],
        );
      }
      if (url.pathname === "/api/core/projects/prj_stale/channels") {
        return jsonRes(channelsMode === "empty" ? [] : [BASE_CHANNEL]);
      }
      return jsonRes([]);
    }) as typeof fetch;

    channelsMode = "empty";
    const api = createApiClient(() => useAuthStore.getState().token);
    const qc1 = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const view1 = rtl.render(
      <QueryClientProvider client={qc1}>
        <ShellQueriesProbe useAppShellQueriesHook={useAppShellQueries} api={api} />
      </QueryClientProvider>,
    );
    await rtl.waitFor(() => expect(useNavStore.getState().channelId).toBeNull());
    expect(useNavStore.getState().threadId).toBeNull();
    expect(useNavStore.getState().projectId).toBe("prj_stale");
    view1.unmount();
    qc1.clear();

    projectsMode = "empty";
    const qc2 = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const view2 = rtl.render(
      <QueryClientProvider client={qc2}>
        <ShellQueriesProbe useAppShellQueriesHook={useAppShellQueries} api={api} />
      </QueryClientProvider>,
    );
    await rtl.waitFor(() => expect(useNavStore.getState().projectId).toBeNull());
    view2.unmount();
    qc2.clear();
  });

  test("D-47 regression: MarkdownRenderer preserves file:line hrefs while blocking dangerous schemes", async () => {
    const { MarkdownRenderer } = await import("../src/components/chat/MarkdownRenderer.tsx");
    const opened: Array<{ path: string; lineNumber?: number }> = [];
    const view = rtl.render(
      <MarkdownRenderer
        text={"[README](README.md:12)\n\n[Bad](javascript:alert(1))"}
        workspacePath="/repo"
        onOpenWorkspacePath={(t) => opened.push({ path: t.path, lineNumber: t.lineNumber })}
      />,
    );
    const btn = view.getByRole("button", { name: "Open README.md:12:1" });
    expect(btn.textContent).toBe("README");
    rtl.fireEvent.click(btn);
    expect(opened).toEqual([{ path: "README.md", lineNumber: 12 }]);
    expect(view.container.querySelector("a")).toBeNull();
    view.unmount();
  });
});
