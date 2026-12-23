import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { installDomTestEnvironment, stubFetch } from "./setup-dom.ts";

installDomTestEnvironment();

let rtl: typeof import("@testing-library/react/pure");
let useReloadHook: typeof import("../src/components/shell/useReloadOnServerVersionChange.ts").useReloadOnServerVersionChange;
let useServerVersionPollerHook: typeof import("../src/components/shell/useReloadOnServerVersionChange.ts").useServerVersionPoller;
let ErrorBoundaryComp: typeof import("../src/components/RootApp.tsx").AppErrorBoundary;

beforeAll(async () => {
  rtl = await import("@testing-library/react/pure");
  ({
    useReloadOnServerVersionChange: useReloadHook,
    useServerVersionPoller: useServerVersionPollerHook,
  } = await import("../src/components/shell/useReloadOnServerVersionChange.ts"));
  ({ AppErrorBoundary: ErrorBoundaryComp } = await import("../src/components/RootApp.tsx"));
}, 15_000);

function PollerProbe({
  reconnectCount,
  fetcher,
  onReload,
}: {
  reconnectCount: number;
  fetcher: typeof fetch;
  onReload: (v: string) => void;
}) {
  useServerVersionPollerHook({
    enabled: true,
    pollIntervalMs: 25,
    reconnectCount,
    fetcher,
    reload: onReload,
  });
  return null;
}

function VersionProbe({ version, onReload }: { version?: string; onReload: (v: string) => void }) {
  useReloadHook(version, onReload);
  return null;
}

function Bomb(): never {
  throw new Error("boom");
}

class MockWebSocket {
  static instances: MockWebSocket[] = [];
  url: string;
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: string }) => void) | null = null;
  onclose: ((ev: { code: number }) => void) | null = null;
  closed = false;

  constructor(url: string) {
    this.url = url;
    MockWebSocket.instances.push(this);
  }

  close() {
    this.closed = true;
  }

  triggerOpen() {
    this.onopen?.();
  }

  triggerMessage(data: unknown) {
    this.onmessage?.({ data: typeof data === "string" ? data : JSON.stringify(data) });
  }

  triggerClose(code = 1006) {
    this.onclose?.({ code });
  }
}

describe("AppShell, RootApp & useReloadOnServerVersionChange (M-FE3 TDD)", () => {
  const origFetch = globalThis.fetch;
  const origWebSocket = globalThis.WebSocket;
  const origMatchMedia = globalThis.matchMedia;
  let origLocation: Location | undefined;

  beforeAll(() => {
    origLocation = window.location;
  });

  beforeEach(async () => {
    MockWebSocket.instances = [];
    const { useAuthStore } = await import("../src/stores/authStore.ts");
    const { useNavStore } = await import("../src/stores/navStore.ts");
    const { useLayoutStore } = await import("../src/stores/layoutStore.ts");
    const { useSlotStore } = await import("../src/stores/slotStore.ts");
    const { useStreamStore } = await import("../src/stores/streamStore.ts");

    useAuthStore.getState().clearSession();
    useNavStore.getState().reset();
    useLayoutStore.getState().reset();
    useSlotStore.getState().clear();
    useStreamStore.getState().reset();
  });

  afterEach(async () => {
    rtl.cleanup();
    globalThis.fetch = origFetch;
    globalThis.WebSocket = origWebSocket;
    globalThis.matchMedia = origMatchMedia;
    if (origLocation) {
      Object.defineProperty(window, "location", { value: origLocation, configurable: true });
    }
    const { useAuthStore } = await import("../src/stores/authStore.ts");
    const { useNavStore } = await import("../src/stores/navStore.ts");
    const { useLayoutStore } = await import("../src/stores/layoutStore.ts");
    const { useSlotStore } = await import("../src/stores/slotStore.ts");
    const { useStreamStore } = await import("../src/stores/streamStore.ts");
    useAuthStore.getState().clearSession();
    useNavStore.getState().reset();
    useLayoutStore.getState().reset();
    useSlotStore.getState().clear();
    useStreamStore.getState().reset();
  });

  test("useReloadOnServerVersionChange & useServerVersionPoller detect /healthz version changes", async () => {
    const { fetchServerBuildVersion, pageURLForVersion, reloadPageForVersion } = await import(
      "../src/components/shell/useReloadOnServerVersionChange.ts"
    );

    expect(pageURLForVersion("http://localhost:3000/?foo=1", "v2")).toBe(
      "http://localhost:3000/?foo=1&_agentx_version=v2",
    );

    const replacedUrls: string[] = [];
    Object.defineProperty(window, "location", {
      value: {
        href: "http://localhost:3000/",
        replace: (u: string) => replacedUrls.push(u),
        reload: () => {},
      },
      configurable: true,
    });
    reloadPageForVersion("v9");
    expect(replacedUrls).toEqual(["http://localhost:3000/?_agentx_version=v9"]);

    expect(
      await fetchServerBuildVersion(stubFetch(async () => new Response("err", { status: 500 }))),
    ).toBeUndefined();
    expect(
      await fetchServerBuildVersion(
        stubFetch(async () => {
          throw new Error("net");
        }),
      ),
    ).toBeUndefined();

    const reloaded: string[] = [];
    const { rerender } = rtl.render(
      <VersionProbe version={undefined} onReload={(v) => reloaded.push(v)} />,
    );
    rerender(<VersionProbe version="build-1" onReload={(v) => reloaded.push(v)} />);
    expect(reloaded).toEqual([]);
    rerender(<VersionProbe version="build-2" onReload={(v) => reloaded.push(v)} />);
    expect(reloaded).toEqual(["build-2"]);

    let currentVer = "v1";
    const pollerReloads: string[] = [];
    const pollerFetcher = stubFetch(async () =>
      Response.json({
        status: "ok",
        version: "2.0.0",
        buildVersion: currentVer,
      }),
    );

    const poller = rtl.render(
      <PollerProbe
        reconnectCount={0}
        fetcher={pollerFetcher}
        onReload={(v) => pollerReloads.push(v)}
      />,
    );
    await rtl.waitFor(() => expect(pollerReloads).toEqual([]));
    currentVer = "v2";
    poller.rerender(
      <PollerProbe
        reconnectCount={1}
        fetcher={pollerFetcher}
        onReload={(v) => pollerReloads.push(v)}
      />,
    );
    await rtl.waitFor(() => expect(pollerReloads).toEqual(["v2"]));
    poller.unmount();
  });

  test("AppShell manages WS frames/reconnect/4001, Cmd+K, plugin views, forum CRUD, and mobile switch", async () => {
    const { AppShell } = await import("../src/components/AppShell.tsx");
    const { useAuthStore } = await import("../src/stores/authStore.ts");
    const { useLayoutStore } = await import("../src/stores/layoutStore.ts");
    const { useNavStore } = await import("../src/stores/navStore.ts");
    const { useSlotStore } = await import("../src/stores/slotStore.ts");
    const { emitWebAction, subscribeWebKernelEvent } = await import("../src/stores/webEventHub.ts");

    globalThis.WebSocket = MockWebSocket as unknown as typeof WebSocket;

    useAuthStore.getState().setSession("tok_shell", {
      id: "usr_1",
      username: "alice",
      displayName: "Alice",
      createdAt: 1000,
      updatedAt: 1000,
    });

    useSlotStore.getState().register("nav.projectViews", {
      id: "notes-view",
      pluginId: "notes",
      label: "Notes",
      component: () => <div data-testid="plugin-notes-view">Notes Plugin</div>,
    });
    useSlotStore.getState().register("conversation.rightPanels", {
      id: "rp-1",
      pluginId: "p1",
      label: "Details",
      component: () => <div data-testid="app-right-panel">Right Panel</div>,
    });
    useSlotStore.getState().register("shell.bottomDocks", {
      id: "dock-1",
      pluginId: "p2",
      label: "Terminal",
      component: () => <div data-testid="app-bottom-dock">Bottom Dock</div>,
    });

    const apiCalls: string[] = [];
    const threadWrites: Array<{ path: string; body: unknown }> = [];
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const path = new URL(
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
        "http://localhost",
      ).pathname;
      const method = init?.method ?? "GET";
      apiCalls.push(`${method} ${path}`);
      if ((method === "POST" || method === "PATCH") && path.includes("/threads")) {
        threadWrites.push({ path, body: JSON.parse(String(init?.body)) });
      }

      if (path.endsWith("/healthz")) {
        return Response.json({ status: "ok", version: "2.0.0", buildVersion: "build-1" });
      }
      if (path.endsWith("/api/core/orgs")) {
        return Response.json([{ id: "org_1", name: "Org 1", createdAt: 1, updatedAt: 1 }]);
      }
      if (path.endsWith("/projects")) {
        return Response.json([
          {
            id: "prj_1",
            orgId: "org_1",
            name: "Project 1",
            workspaceId: "ws_1",
            createdBy: "usr_1",
            createdAt: 1,
            updatedAt: 1,
          },
        ]);
      }
      if (path.endsWith("/channels")) {
        return Response.json([
          {
            id: "ch_forum",
            orgId: "org_1",
            projectId: "prj_1",
            type: "forum",
            name: "ideas",
            settings: { teamMaxBatches: 3, teamMaxRuns: 8 },
            archivedAt: null,
            createdAt: 1,
            updatedAt: 1,
          },
        ]);
      }
      if (path.endsWith("/plugins")) {
        return Response.json([
          {
            id: "disabled-p",
            name: "Disabled",
            version: "1.0.0",
            source: "builtin",
            mode: "in_process",
            state: "stopped",
            enabled: false,
            permissions: [],
            hasWebEntry: false,
          },
        ]);
      }
      if (path.endsWith("/threads") && method === "GET") {
        return Response.json([
          {
            id: "thr_1",
            orgId: "org_1",
            projectId: "prj_1",
            channelId: "ch_forum",
            title: "Existing Post",
            createdBy: "usr_1",
            archivedAt: null,
            createdAt: 1,
            updatedAt: 2,
          },
          ...(apiCalls.includes("POST /api/core/channels/ch_forum/threads")
            ? [
                {
                  id: "thr_new",
                  orgId: "org_1",
                  projectId: "prj_1",
                  channelId: "ch_forum",
                  title: "Created Post",
                  createdBy: "usr_1",
                  archivedAt: null,
                  createdAt: 1,
                  updatedAt: 3,
                },
              ]
            : []),
        ]);
      }
      if (path.endsWith("/threads") && method === "POST") {
        return Response.json(
          {
            id: "thr_new",
            orgId: "org_1",
            projectId: "prj_1",
            channelId: "ch_forum",
            title: "Created Post",
            createdBy: "usr_1",
            archivedAt: null,
            createdAt: 1,
            updatedAt: 2,
            thread: {
              id: "thr_new",
              orgId: "org_1",
              projectId: "prj_1",
              channelId: "ch_forum",
              title: "Created Post",
              createdBy: "usr_1",
              archivedAt: null,
              createdAt: 1,
              updatedAt: 2,
            },
          },
          { status: 201 },
        );
      }
      if (path.includes("/threads/") && method === "PATCH") {
        return Response.json({
          id: "thr_new",
          orgId: "org_1",
          projectId: "prj_1",
          channelId: "ch_forum",
          title: "Edited Post",
          createdBy: "usr_1",
          archivedAt: null,
          createdAt: 1,
          updatedAt: 3,
        });
      }
      if (path.includes("/threads/") && method === "DELETE") {
        return new Response(null, { status: 204 });
      }
      if (path.endsWith("/agents")) return Response.json([]);
      if (path.endsWith("/workspaces"))
        return Response.json([
          {
            id: "ws_1",
            orgId: "org_1",
            type: "local",
            name: "Repo",
            path: "/tmp",
            config: {},
            createdBy: "usr_1",
            createdAt: 1,
            updatedAt: 1,
          },
        ]);
      if (path.endsWith("/runtimes")) return Response.json([{ kind: "fake", displayName: "Fake" }]);
      if (path.endsWith("/members")) {
        return Response.json([
          {
            agent: {
              id: "ag_1",
              orgId: "org_1",
              kind: "fake",
              name: "Bot",
              handle: "bot",
              description: "",
              systemPrompt: "",
              systemPromptMode: "append",
              model: "",
              effort: "",
              configWorkspaceId: "ws_1",
              defaultWorkspaceId: null,
              flags: { enabled: true, fastMode: false, yoloMode: false },
              env: {},
              mcpConfig: { disabledTools: [], disabledPlugins: [] },
              runtimeConfig: {},
              createdAt: 1,
              updatedAt: 1,
            },
            runWorkspaceId: null,
          },
        ]);
      }
      if (path.endsWith("/skills")) return Response.json([]);
      if (path.endsWith("/limits")) return Response.json({ provider: "fake", windows: [] });
      if (path.endsWith("/preferences")) return Response.json({ theme: "dark" });
      if (path.endsWith("/logout")) return Response.json({ ok: true });
      return Response.json([]);
    }) as typeof fetch;

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const {
      getByTestId,
      getByRole,
      getByPlaceholderText,
      queryByPlaceholderText,
      getByLabelText,
      getAllByRole,
      unmount,
    } = rtl.render(
      <QueryClientProvider client={qc}>
        <AppShell />
      </QueryClientProvider>,
    );

    await rtl.waitFor(() => expect(MockWebSocket.instances.length).toBeGreaterThan(0));
    const ws = MockWebSocket.instances[0];
    if (!ws) throw new Error("Missing WS instance");

    expect(getByTestId("ws-status-badge").textContent).toContain("connecting");
    rtl.act(() => ws.triggerOpen());
    expect(getByTestId("ws-status-badge").textContent).toContain("ready");

    const typingSeen: unknown[] = [];
    const unsubTyping = subscribeWebKernelEvent((ev) => {
      if (ev.type === "typing") typingSeen.push(ev.payload);
    });

    const { useChatStore } = await import("../src/stores/chatStore.ts");
    const replyKey = "usr_1:channel:ch_forum";
    const original = {
      id: "m1",
      orgId: "org_1",
      conversationType: "channel",
      conversationId: "ch_forum",
      senderType: "user",
      senderId: "usr_1",
      kind: "text",
      body: "hello",
      metadata: {},
      replyToId: null,
      attachments: [],
      createdAt: 1,
      updatedAt: 1,
    } satisfies import("@agentx/protocol").Message;
    // Exercise WS message handling
    rtl.act(() => {
      ws.triggerMessage("{bad-json");
      ws.triggerMessage({
        type: "typing",
        conversationType: "channel",
        conversationId: "ch_forum",
        payload: { agentId: "ag_1" },
      });
      ws.triggerMessage({
        type: "message.created",
        conversationType: "channel",
        conversationId: "ch_forum",
        payload: {
          message: original,
        },
      });
      useChatStore.getState().setReplyTo(replyKey, original);
      useChatStore.getState().setDraft(replyKey, "unsent reply");
      ws.triggerMessage({
        type: "message.updated",
        conversationType: "channel",
        conversationId: "ch_forum",
        payload: { message: { ...original, body: "edited" } },
      });
      expect(useChatStore.getState().replyToByConv[replyKey]?.body).toBe("edited");
      ws.triggerMessage({
        type: "message.updated",
        conversationType: "channel",
        conversationId: "ch_forum",
        payload: {},
      });
      ws.triggerMessage({
        type: "message.deleted",
        conversationType: "channel",
        conversationId: "ch_forum",
        payload: { messageId: "m1" },
      });
      expect(useChatStore.getState().replyToByConv[replyKey]).toBeNull();
      expect(useChatStore.getState().draftByConv[replyKey]).toBe("unsent reply");
      ws.triggerMessage({
        type: "message.deleted",
        conversationType: "channel",
        conversationId: "ch_forum",
        payload: {},
      });
      ws.triggerMessage({
        type: "run.started",
        conversationType: "channel",
        conversationId: "ch_forum",
        payload: { runId: "r1", agentId: "ag_1" },
      });
      ws.triggerMessage({
        type: "run.completed",
        conversationType: "channel",
        conversationId: "ch_forum",
        payload: { runId: "r1", agentId: "ag_1", messageId: "m2" },
      });
      ws.triggerMessage({
        type: "plugin.state_changed",
        payload: { pluginId: "p1", state: "active" },
      });
    });
    expect(typingSeen).toEqual([{ agentId: "ag_1" }]);
    unsubTyping();

    // Ctrl+K inside .xterm is ignored, while Cmd+K / Ctrl+K outside toggles CommandPalette
    const xtermHost = document.createElement("div");
    xtermHost.className = "xterm";
    const xtermInput = document.createElement("textarea");
    xtermHost.appendChild(xtermInput);
    document.body.appendChild(xtermHost);
    expect(rtl.fireEvent.keyDown(xtermInput, { key: "k", ctrlKey: true })).toBe(true);
    expect(queryByPlaceholderText("Type a command or search...")).toBeNull();
    rtl.fireEvent.keyDown(xtermInput, { key: "k", metaKey: true });
    expect(getByPlaceholderText("Type a command or search...")).toBeTruthy();
    rtl.fireEvent.keyDown(window, { key: "k", ctrlKey: true });
    expect(queryByPlaceholderText("Type a command or search...")).toBeNull();
    xtermHost.remove();

    // webEventHub actions open panel & dock
    rtl.act(() => {
      emitWebAction("rightPanel:open", { panelId: "rp-1" });
      emitWebAction("bottomDock:open", { dockId: "dock-1" });
    });
    expect(useLayoutStore.getState().rightPanelId).toBe("rp-1");
    expect(useLayoutStore.getState().bottomDockId).toBe("dock-1");
    expect(getByTestId("app-right-panel")).toBeTruthy();
    expect(getByTestId("app-bottom-dock")).toBeTruthy();

    // Initial project/channel selection resets the active view to chat.
    await rtl.waitFor(() => expect(useNavStore.getState().channelId).toBeTruthy());
    // Plugin view rendering
    rtl.fireEvent.click(getByRole("button", { name: "Notes" }));
    expect(getByTestId("plugin-notes-view")).toBeTruthy();

    // Forum channel renders ThreadForum & handles edit/archive/create callbacks
    await rtl.waitFor(() => expect(getByRole("button", { name: "Forum: ideas" })).toBeTruthy());
    rtl.fireEvent.click(getByRole("button", { name: "Forum: ideas" }));
    await rtl.waitFor(() => expect(getByPlaceholderText("Title")).toBeTruthy());
    await rtl.waitFor(() =>
      expect(getAllByRole("button", { name: "Edit post" }).length).toBeGreaterThan(0),
    );

    rtl.fireEvent.click(getAllByRole("button", { name: "Edit post" })[0] as HTMLElement);
    rtl.fireEvent.change(getByLabelText("Edit post title"), { target: { value: "Edited Post" } });
    rtl.fireEvent.click(getByRole("button", { name: "Save post" }));
    await rtl.waitFor(() =>
      expect(threadWrites[0]).toEqual({
        path: "/api/core/threads/thr_1",
        body: { title: "Edited Post" },
      }),
    );

    const origConfirm = globalThis.confirm;
    globalThis.confirm = () => true;
    try {
      rtl.fireEvent.click(getAllByRole("button", { name: "Archive post" })[0] as HTMLElement);
      await rtl.waitFor(() =>
        expect(apiCalls.includes("DELETE /api/core/threads/thr_1")).toBe(true),
      );
    } finally {
      globalThis.confirm = origConfirm;
    }

    const bodyInput = getByPlaceholderText("Body") as HTMLTextAreaElement;
    rtl.fireEvent.change(getByPlaceholderText("Title"), { target: { value: "Created Post" } });
    rtl.fireEvent.change(bodyInput, { target: { value: "/" } });
    await rtl.waitFor(() =>
      expect(apiCalls.includes("GET /api/core/conversations/channel/ch_forum/skills")).toBe(true),
    );
    rtl.fireEvent.change(bodyInput, { target: { value: "Body text" } });
    rtl.fireEvent.click(getByRole("button", { name: "Create post" }));
    await rtl.waitFor(() => expect(useNavStore.getState().threadId).toBe("thr_new"));
    expect(threadWrites[1]).toEqual({
      path: "/api/core/channels/ch_forum/threads",
      body: { title: "Created Post", body: "Body text" },
    });
    await rtl.waitFor(() => expect(getByRole("button", { name: "Edit post" })).toBeTruthy());

    // Header Edit post & Archive post inside AppShell
    rtl.fireEvent.click(getByRole("button", { name: "Edit post" }));
    rtl.fireEvent.change(getByLabelText("Thread title"), {
      target: { value: "Updated via Header" },
    });
    rtl.fireEvent.click(getByRole("button", { name: "Save post" }));
    await rtl.waitFor(() =>
      expect(threadWrites[2]).toMatchObject({
        path: "/api/core/threads/thr_new",
        body: { title: "Updated via Header" },
      }),
    );

    rtl.fireEvent.click(getByRole("button", { name: "Archive post" }));
    await rtl.waitFor(() => expect(useNavStore.getState().threadId).toBeNull());

    // CommandPalette -> Search in Project callback inside AppShell
    rtl.fireEvent.keyDown(window, { key: "k", ctrlKey: true });
    rtl.fireEvent.click(getByRole("option", { name: /Search in Project/ }));
    const searchInput = getByPlaceholderText("Search threads and messages...");
    expect(searchInput).toBeTruthy();
    rtl.fireEvent.keyDown(searchInput, { key: "Escape" });

    // Settings view via CommandPalette opens PluginsSettingsView
    rtl.fireEvent.keyDown(window, { key: "k", ctrlKey: true });
    rtl.fireEvent.change(getByPlaceholderText("Type a command or search..."), {
      target: { value: "Open Settings & Plugins" },
    });
    rtl.fireEvent.keyDown(getByPlaceholderText("Type a command or search..."), { key: "Enter" });
    expect(getByTestId("plugins-settings-view")).toBeTruthy();

    // Account settings, theme toggle, rightPanel:open with agentId, and Create agent modal in AppShell
    rtl.fireEvent.click(getByRole("button", { name: "Switch to light mode" }));
    expect(useLayoutStore.getState().theme).toBe("light");
    rtl.fireEvent.click(getByRole("button", { name: "Account settings" }));
    await rtl.waitFor(() => expect(getByRole("dialog")).toBeTruthy());
    rtl.fireEvent.keyDown(getByRole("dialog"), { key: "Escape" });

    rtl.act(() => {
      emitWebAction("rightPanel:open", { panelId: "agent", props: { agentId: "ag_1" } });
    });
    expect(useLayoutStore.getState().rightPanelId).toBe("agent");
    expect(getByRole("dialog", { name: "Agent settings" })).toBeTruthy();
    rtl.fireEvent.click(getByRole("button", { name: "Close Agent settings" }));
    rtl.fireEvent.click(getByRole("button", { name: "Create agent" }));
    await rtl.waitFor(() => expect(getByRole("dialog")).toBeTruthy());
    rtl.fireEvent.keyDown(getByRole("dialog"), { key: "Escape" });
    await rtl.waitFor(() => expect(rtl.within(document.body).queryByRole("dialog")).toBeNull());

    await rtl.waitFor(() => {
      expect(apiCalls.some((c) => c.includes("/agents"))).toBe(true);
      expect(apiCalls.some((c) => c.includes("/members"))).toBe(true);
      expect(apiCalls.some((c) => c.includes("/plugins"))).toBe(true);
      expect(useSlotStore.getState().inactivePluginIds).toEqual(new Set(["disabled-p"]));
    });

    // Reconnect triggers connectedOnce branch
    rtl.act(() => ws.triggerClose(1006));
    expect(getByTestId("ws-status-badge").textContent).toContain("reconnecting");
    await rtl.waitFor(() => expect(MockWebSocket.instances.length).toBeGreaterThan(1));
    const ws2 = MockWebSocket.instances[1];
    if (ws2) {
      rtl.act(() => {
        ws2.triggerOpen();
        ws2.triggerMessage({ type: "run.canceled", payload: { runId: "r2", agentId: "ag_1" } });
        ws2.triggerMessage({ type: "run.failed", payload: { runId: "r3", error: "fail" } });
        ws2.triggerMessage({ type: "plugin.management_updated", payload: {} });
      });
    }

    unmount();
  });

  test("AppShell handles WS 4001 auth close and Sign Out", async () => {
    const { AppShell } = await import("../src/components/AppShell.tsx");
    const { useAuthStore } = await import("../src/stores/authStore.ts");

    globalThis.WebSocket = MockWebSocket as unknown as typeof WebSocket;
    useAuthStore.getState().setSession("tok_4001", {
      id: "usr_1",
      username: "alice",
      displayName: "Alice",
      createdAt: 1,
      updatedAt: 1,
    });
    useAuthStore.getState().setOrgId("org_1");
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/logout")) {
        return new Response("logout err", { status: 500 });
      }
      return Response.json([]);
    }) as typeof fetch;

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { getByRole } = rtl.render(
      <QueryClientProvider client={qc}>
        <AppShell />
      </QueryClientProvider>,
    );

    await rtl.waitFor(() => expect(MockWebSocket.instances.length).toBeGreaterThan(0));
    const ws = MockWebSocket.instances[0];
    if (!ws) throw new Error("Missing WS");

    rtl.act(() => ws.triggerClose(4001));
    await rtl.waitFor(() => expect(useAuthStore.getState().token).toBeNull());

    // Re-set session and test Sign Out button
    rtl.act(() => {
      useAuthStore.getState().setSession("tok_2", {
        id: "usr_1",
        username: "alice",
        displayName: "Alice",
        createdAt: 1,
        updatedAt: 1,
      });
    });
    rtl.fireEvent.click(getByRole("button", { name: "Sign Out" }));
    await rtl.waitFor(() => expect(useAuthStore.getState().token).toBeNull());
  });

  test("RootApp mounts AgentXApp, registers/disposes webPlugins, syncs theme, and handles ErrorBoundary reload", async () => {
    const { AgentXApp, mountAgentXApp } = await import("../src/components/RootApp.tsx");
    const { useLayoutStore } = await import("../src/stores/layoutStore.ts");
    const { useSlotStore } = await import("../src/stores/slotStore.ts");

    globalThis.fetch = stubFetch(async () => Response.json({ needsSetup: false }));

    let disposed = false;
    let eventCalled = false;
    let resetCalled = false;
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const view = rtl.render(
      <QueryClientProvider client={qc}>
        <AgentXApp
          webPlugins={[
            (host) => {
              const d1 = host.registerSlot("nav.projectViews", {
                id: "plug-v",
                pluginId: "plug",
                label: "PlugView",
                component: () => null,
              });
              const d2 = host.onEvent?.(() => {
                eventCalled = true;
              });
              const d3 = host.onSessionReset?.(() => {
                resetCalled = true;
              });
              return () => {
                disposed = true;
                d1();
                void d2?.();
                void d3?.();
              };
            },
          ]}
        />
      </QueryClientProvider>,
    );

    const { emitWebKernelEvent, emitWebSessionReset } = await import(
      "../src/stores/webEventHub.ts"
    );
    emitWebKernelEvent({ type: "test", payload: {} });
    emitWebSessionReset();
    expect(eventCalled).toBe(true);
    expect(resetCalled).toBe(true);
    expect(useSlotStore.getState().getSlot("nav.projectViews").length).toBe(1);

    useLayoutStore.getState().setTheme("light");
    expect(document.documentElement.classList.contains("dark")).toBe(false);
    useLayoutStore.getState().setTheme("dark");
    expect(document.documentElement.classList.contains("dark")).toBe(true);

    view.unmount();
    expect(disposed).toBe(true);

    // mountAgentXApp smoke test
    const rootDiv = document.createElement("div");
    document.body.appendChild(rootDiv);
    const unmountMounted = mountAgentXApp(rootDiv, []);
    await rtl.waitFor(() => expect(rootDiv.innerHTML.length).toBeGreaterThan(0));
    rtl.act(() => {
      unmountMounted();
    });
    rootDiv.remove();

    const origConsoleError = console.error;
    console.error = () => {};
    let reloaded = false;
    Object.defineProperty(window, "location", {
      value: {
        href: "http://localhost/",
        reload: () => {
          reloaded = true;
        },
        replace: () => {},
      },
      configurable: true,
    });
    try {
      const errView = rtl.render(
        <ErrorBoundaryComp>
          <Bomb />
        </ErrorBoundaryComp>,
      );
      expect(errView.getByText(/Something went wrong/i)).toBeTruthy();
      expect(errView.getByText(/boom/)).toBeTruthy();
      rtl.fireEvent.click(errView.getByRole("button", { name: "Reload" }));
      expect(reloaded).toBe(true);
    } finally {
      console.error = origConsoleError;
    }
  });
});
