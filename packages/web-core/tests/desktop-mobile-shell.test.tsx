import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import type { Agent, Channel, Organization, Project, Thread } from "@agentx/protocol";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useState } from "react";
import { installDomTestEnvironment } from "./setup-dom.ts";

installDomTestEnvironment();

let rtl: typeof import("@testing-library/react/pure");
let useIsMobileLayoutHook: typeof import("../src/components/shell/shellUtils.ts").useIsMobileLayout;

beforeAll(async () => {
  rtl = await import("@testing-library/react/pure");
  ({ useIsMobileLayout: useIsMobileLayoutHook } = await import(
    "../src/components/shell/shellUtils.ts"
  ));
});

function MediaProbe() {
  const mobile = useIsMobileLayoutHook();
  return <span data-testid="mq-val">{mobile ? "mobile" : "desktop"}</span>;
}

function StatefulCenter() {
  const [count, setCount] = useState(0);
  return (
    <div data-testid="workspace-center">
      <button type="button" onClick={() => setCount((c) => c + 1)}>
        CenterCount:{count}
      </button>
    </div>
  );
}

function makeProject(id = "prj_1", name = "Alpha Project"): Project {
  return {
    id,
    orgId: "org_1",
    name,
    workspaceId: "ws_1",
    createdBy: "usr_1",
    createdAt: 1000,
    updatedAt: 1000,
  };
}

function makeChannel(type: "text" | "forum" = "text"): Channel {
  return {
    id: type === "forum" ? "ch_forum" : "ch_text",
    orgId: "org_1",
    projectId: "prj_1",
    type,
    name: type === "forum" ? "ideas" : "general",
    settings: { teamMaxBatches: 3, teamMaxRuns: 8 },
    archivedAt: null,
    createdAt: 1000,
    updatedAt: 1000,
  };
}

function makeThread(): Thread {
  return {
    id: "thr_1",
    orgId: "org_1",
    projectId: "prj_1",
    channelId: "ch_forum",
    title: "Design RFC",
    createdBy: "usr_1",
    archivedAt: null,
    createdAt: 1000,
    updatedAt: 2000,
  };
}

function makeAgent(): Agent {
  return {
    id: "ag_1",
    orgId: "org_1",
    kind: "claude",
    name: "Claude",
    handle: "claude",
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
    createdAt: 1000,
    updatedAt: 1000,
  };
}

describe("DesktopShell, MobileShell & shellUtils (M-FE3 TDD)", () => {
  const origFetch = globalThis.fetch;
  const origMatchMedia = globalThis.matchMedia;

  beforeEach(async () => {
    const { useAuthStore } = await import("../src/stores/authStore.ts");
    const { useNavStore } = await import("../src/stores/navStore.ts");
    const { useLayoutStore } = await import("../src/stores/layoutStore.ts");
    const { useSlotStore } = await import("../src/stores/slotStore.ts");

    useAuthStore.getState().clearSession();
    useAuthStore.getState().setSession("tok_1", {
      id: "usr_1",
      username: "alice",
      displayName: "Alice",
      createdAt: 1000,
      updatedAt: 1000,
    });
    useAuthStore.getState().setOrgId("org_1");
    useNavStore.getState().reset();
    useNavStore.getState().selectChannel("prj_1", "ch_text");
    useLayoutStore.getState().reset();
    useSlotStore.getState().clear();

    globalThis.fetch = (async (input: string | URL | Request) => {
      const path = new URL(
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
        "http://localhost",
      ).pathname;
      if (path.endsWith("/projects")) return Response.json([makeProject()]);
      if (path.endsWith("/workspaces"))
        return Response.json([
          {
            id: "ws_1",
            orgId: "org_1",
            type: "local",
            name: "Repo",
            path: "/tmp/repo",
            config: {},
            createdBy: "usr_1",
            createdAt: 1000,
            updatedAt: 1000,
          },
        ]);
      if (path.endsWith("/channels"))
        return Response.json([makeChannel("text"), makeChannel("forum")]);
      if (path.endsWith("/threads")) return Response.json([makeThread()]);
      if (path.endsWith("/agents")) return Response.json([makeAgent()]);
      if (path.endsWith("/members"))
        return Response.json([{ agent: makeAgent(), runWorkspaceId: null }]);
      if (path.endsWith("/runtimes")) return Response.json([{ kind: "fake", displayName: "Fake" }]);
      if (path.endsWith("/limits")) return Response.json({ provider: "claude", windows: [] });
      return Response.json([]);
    }) as typeof fetch;
  });

  afterEach(async () => {
    rtl.cleanup();
    globalThis.fetch = origFetch;
    globalThis.matchMedia = origMatchMedia;
    const { useAuthStore } = await import("../src/stores/authStore.ts");
    const { useNavStore } = await import("../src/stores/navStore.ts");
    const { useLayoutStore } = await import("../src/stores/layoutStore.ts");
    const { useSlotStore } = await import("../src/stores/slotStore.ts");
    useAuthStore.getState().clearSession();
    useNavStore.getState().reset();
    useLayoutStore.getState().reset();
    useSlotStore.getState().clear();
  });

  test("shellUtils handles avatars, titles, WS status badges, and mobile media query listener", async () => {
    const utils = await import("../src/components/shell/shellUtils.ts");

    localStorage.setItem("agentx.project_avatars", "{bad-json");
    expect(utils.getProjectAvatar("prj_1")).toBeNull();
    utils.setProjectAvatar("prj_1", { emoji: "🚀", color: "bg-primary" });
    expect(utils.getProjectAvatar("prj_1")?.emoji).toBe("🚀");
    utils.setProjectAvatar("prj_1", null);
    expect(utils.getProjectAvatar("prj_1")).toBeNull();

    expect(utils.initials("")).toBe("AX");
    expect(utils.initials("Alpha Project")).toBe("AP");
    expect(utils.conversationTitle(undefined, undefined, [])).toBe("No channel");
    expect(utils.conversationTitle(makeChannel("text"), undefined, [makeAgent()])).toBe("Claude");
    expect(utils.conversationSubtitle(undefined, undefined, 0)).toBe("No channel selected");
    expect(utils.wsStatusBadgeInfo("connecting").label).toBe("Connecting");

    let listener: ((e: MediaQueryListEvent) => void) | undefined;
    const mockMatchMedia = ((query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: (_ev: string, fn: (e: MediaQueryListEvent) => void) => {
        listener = fn;
      },
      removeEventListener: () => {},
      dispatchEvent: () => false,
    })) as unknown as typeof matchMedia;
    globalThis.matchMedia = mockMatchMedia;
    window.matchMedia = mockMatchMedia;

    const { getByTestId } = rtl.render(<MediaProbe />);
    expect(getByTestId("mq-val").textContent).toBe("desktop");
    rtl.act(() => {
      listener?.({ matches: true } as MediaQueryListEvent);
    });
    expect(getByTestId("mq-val").textContent).toBe("mobile");
  });

  test("DesktopShell renders 3-zone layout, ProjectRail actions, dock tab switching, header thread actions, and overlays", async () => {
    const { DesktopShell } = await import("../src/components/shell/DesktopShell.tsx");
    const { useSlotStore } = await import("../src/stores/slotStore.ts");
    const { useLayoutStore } = await import("../src/stores/layoutStore.ts");
    const { useNavStore } = await import("../src/stores/navStore.ts");

    useSlotStore.getState().register("conversation.headerActions", {
      id: "hdr-btn",
      pluginId: "p-hdr",
      label: "Header Action",
      component: () => <button type="button">HdrAction</button>,
    });
    useSlotStore.getState().register("conversation.rightPanels", {
      id: "panel-files",
      pluginId: "p-files",
      label: "Files Panel",
      component: () => <div data-testid="right-panel-body">Right Panel Body</div>,
    });
    useSlotStore.getState().register("shell.bottomDocks", {
      id: "dock-term",
      pluginId: "p-term",
      label: "Terminal",
      order: 1,
      component: () => <div data-testid="bottom-dock-body">Terminal Dock Body</div>,
    });
    useSlotStore.getState().register("shell.bottomDocks", {
      id: "dock-logs",
      pluginId: "p-logs",
      label: "Logs",
      order: 2,
      component: () => <div data-testid="bottom-dock-logs">Logs Dock Body</div>,
    });
    useSlotStore.getState().register("shell.bottomDocks", {
      id: "dock-dedup",
      pluginId: "p-hdr",
      label: "DupDock",
      order: 3,
      component: () => <div>DupDock Body</div>,
    });
    useSlotStore.getState().register("shell.overlays", {
      id: "overlay-files",
      pluginId: "p-overlay",
      label: "Overlay Host",
      component: ({ onClose }: Record<string, unknown>) => (
        <div data-testid="overlay-host-body">
          Overlay Body
          <button type="button" onClick={onClose as () => void}>
            Close Overlay
          </button>
        </div>
      ),
    });

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    let signedOut = false;
    let searchOpened = false;
    let accountSettingsOpened = 0;
    let desktopInspected = "";
    let desktopModalArgs: Array<string | undefined> = [];
    let threadArchived = "";

    const projects = [makeProject("prj_1", "Alpha Project"), makeProject("prj_2", "Beta Project")];
    const { getByTestId, getByRole, getByText, queryByTestId, queryByRole, rerender } = rtl.render(
      <QueryClientProvider client={qc}>
        <DesktopShell
          orgs={[
            {
              id: "org_1",
              name: "Alice Org",
              createdAt: 1000,
              updatedAt: 1000,
            } satisfies Organization,
          ]}
          projects={projects}
          activeProject={projects[0]}
          activeChannel={makeChannel("forum")}
          activeThread={makeThread()}
          boundAgents={[makeAgent()]}
          agents={[makeAgent()]}
          workspaces={[
            {
              id: "ws_1",
              orgId: "org_1",
              type: "local",
              name: "Repo",
              path: "/tmp",
              config: {},
              createdBy: "usr_1",
              createdAt: 1000,
              updatedAt: 1000,
            },
          ]}
          runtimes={[{ kind: "claude", displayName: "Claude" }]}
          inspectedAgentId="ag_1"
          onSelectInspectedAgentId={(id) => {
            desktopInspected = id;
          }}
          wsStatus="connected"
          onOpenSearch={() => {
            searchOpened = true;
          }}
          onOpenAccountSettings={() => {
            accountSettingsOpened += 1;
          }}
          onOpenAgentModal={(mode, ag) => {
            desktopModalArgs = [mode, ag?.id];
          }}
          onSignOut={async () => {
            signedOut = true;
          }}
          onUpdateThread={async () => {}}
          onArchiveThread={async (id) => {
            threadArchived = id;
          }}
        >
          <StatefulCenter />
        </DesktopShell>
      </QueryClientProvider>,
    );

    expect(getByTestId("desktop-shell")).toBeTruthy();
    const status = getByTestId("ws-status-badge");
    expect(status.textContent).toContain("ready");
    expect(status.closest("header")?.lastElementChild).toBe(status);
    expect(status.previousElementSibling?.contains(getByText("HdrAction"))).toBe(true);
    expect(getByText("HdrAction")).toBeTruthy();
    expect(queryByRole("button", { name: "Toggle DupDock" })).toBeNull();
    rtl.fireEvent.click(getByRole("button", { name: "CenterCount:0" }));
    expect(getByRole("button", { name: "CenterCount:1" })).toBeTruthy();

    // Wait for sidebar queries so Project settings & agents are loaded
    await rtl.waitFor(() => expect(getByRole("button", { name: "Claude" })).toBeTruthy(), {
      timeout: 3000,
    });

    // Rail project selection, create/edit dialogs, theme toggle, search, user footer settings
    rtl.fireEvent.click(getByRole("button", { name: "Project settings" }));
    expect(getByRole("heading", { name: "Project settings" })).toBeTruthy();
    rtl.fireEvent.click(getByRole("button", { name: "Cancel" }));

    rtl.fireEvent.click(getByRole("button", { name: "Beta Project" }));
    expect(useNavStore.getState().projectId).toBe("prj_2");

    rtl.fireEvent.click(getByRole("button", { name: "Create project" }));
    expect(getByRole("heading", { name: "Create project" })).toBeTruthy();
    rtl.fireEvent.click(getByRole("button", { name: "Cancel" }));

    rtl.fireEvent.click(getByRole("button", { name: "Switch to light mode" }));
    expect(useLayoutStore.getState().theme).toBe("light");

    rtl.fireEvent.click(getByRole("button", { name: "Search projects" }));
    expect(searchOpened).toBe(true);
    rtl.fireEvent.click(getByRole("button", { name: "Account settings" }));
    expect(accountSettingsOpened).toBe(1);

    // Sidebar agents/inspect/create/manage & header members/agent triggers on DesktopShell
    rtl.fireEvent.click(getByRole("button", { name: "Toggle Members" }));
    expect(useLayoutStore.getState().rightPanelId).toBe("members");
    rtl.fireEvent.click(getByRole("button", { name: "Toggle Agent Config" }));
    expect(useLayoutStore.getState().rightPanelId).toBe("agent");
    const settings = getByRole("dialog", { name: "Agent settings" });
    expect(settings.contains(getByTestId("agent-details-panel"))).toBe(true);
    rtl.fireEvent.keyDown(settings, { key: "Escape" });
    expect(useLayoutStore.getState().rightPanelId).toBeNull();
    rtl.fireEvent.click(getByRole("button", { name: "Manage agents" }));
    rtl.fireEvent.click(getByRole("button", { name: "Close Agent settings" }));
    expect(useLayoutStore.getState().rightPanelId).toBeNull();
    rtl.fireEvent.click(getByRole("button", { name: "Claude" }));
    expect(desktopInspected).toBe("ag_1");
    expect(getByRole("dialog", { name: "Agent settings" })).toBeTruthy();
    rtl.fireEvent.click(getByRole("button", { name: "Close Agent settings" }));
    rtl.fireEvent.click(getByRole("button", { name: "Create agent" }));
    expect(desktopModalArgs).toEqual(["create", undefined]);

    // Header thread actions
    rtl.fireEvent.click(getByRole("button", { name: "Edit post" }));
    expect(getByRole("heading", { name: "Edit post" })).toBeTruthy();
    rtl.fireEvent.click(getByRole("button", { name: "Cancel" }));
    rtl.fireEvent.click(getByRole("button", { name: "Archive post" }));
    expect(threadArchived).toBe("thr_1");
    rtl.act(() => useNavStore.getState().selectThread("thr_1"));
    rtl.fireEvent.click(getByRole("button", { name: "Back to posts" }));
    expect(useNavStore.getState().threadId).toBeNull();

    // Toggle right panel
    rtl.fireEvent.click(getByRole("button", { name: "Toggle Files Panel" }));
    expect(getByTestId("right-panel-body")).toBeTruthy();
    rtl.fireEvent.click(getByRole("button", { name: "Close Files Panel" }));
    expect(queryByTestId("right-panel-body")).toBeNull();

    // Toggle bottom dock & switch dock tabs (must NOT unmount center workspace)
    rtl.fireEvent.click(getByRole("button", { name: "Toggle Terminal" }));
    expect(getByTestId("bottom-dock-body")).toBeTruthy();
    rtl.fireEvent.click(getByRole("button", { name: "Logs" }));
    expect(getByTestId("bottom-dock-logs")).toBeTruthy();
    rtl.fireEvent.click(getByRole("button", { name: "Close bottom dock" }));
    expect(queryByTestId("bottom-dock-logs")).toBeNull();
    expect(getByRole("button", { name: "CenterCount:1" })).toBeTruthy();

    // Overlay host & close callback
    rtl.act(() => useLayoutStore.getState().setActiveOverlay("overlay-files"));
    expect(getByTestId("overlay-host-body")).toBeTruthy();
    rtl.fireEvent.click(getByRole("button", { name: "Close Overlay" }));
    expect(queryByTestId("overlay-host-body")).toBeNull();

    // WS reconnecting badge
    rerender(
      <QueryClientProvider client={qc}>
        <DesktopShell
          orgs={[]}
          projects={projects}
          activeProject={projects[0]}
          activeChannel={makeChannel("text")}
          boundAgents={[]}
          wsStatus="reconnecting"
          onOpenSearch={() => {}}
          onSignOut={async () => {
            signedOut = true;
          }}
        >
          <div />
        </DesktopShell>
      </QueryClientProvider>,
    );
    expect(getByTestId("ws-status-badge").textContent).toContain("reconnecting");

    rtl.fireEvent.click(getByRole("button", { name: "Sign Out" }));
    await rtl.waitFor(() => expect(signedOut).toBe(true));
  });

  test("MobileShell renders header, nav drawer actions, and full-screen sheets for panels/docks/overlays", async () => {
    const { MobileShell } = await import("../src/components/shell/MobileShell.tsx");
    const { useSlotStore } = await import("../src/stores/slotStore.ts");
    const { useLayoutStore } = await import("../src/stores/layoutStore.ts");
    const { useNavStore } = await import("../src/stores/navStore.ts");

    useSlotStore.getState().register("conversation.headerActions", {
      id: "mobile-hdr-btn",
      pluginId: "p-mh",
      label: "Mobile Header Action",
      component: () => <button type="button">MobHdr</button>,
    });
    useSlotStore.getState().register("conversation.rightPanels", {
      id: "mobile-panel",
      pluginId: "p-m",
      label: "Inspector",
      component: () => <div data-testid="mobile-sheet-panel">Mobile Panel</div>,
    });
    useSlotStore.getState().register("shell.bottomDocks", {
      id: "mobile-dock",
      pluginId: "p-d",
      label: "Console",
      component: () => <div data-testid="mobile-sheet-dock">Mobile Dock</div>,
    });
    useSlotStore.getState().register("shell.bottomDocks", {
      id: "mobile-dock-dup",
      pluginId: "p-mh",
      label: "DupMobileDock",
      component: () => <div>DupMobileDock</div>,
    });
    useSlotStore.getState().register("shell.overlays", {
      id: "mobile-overlay",
      pluginId: "p-o",
      label: "Files",
      component: ({ onClose }: Record<string, unknown>) => (
        <div data-testid="mobile-sheet-overlay">
          Mobile Overlay
          <button type="button" onClick={onClose as () => void}>
            Close mobile overlay
          </button>
        </div>
      ),
    });

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    let searchClicks = 0;
    let accountSettingsClicks = 0;
    let inspectedId = "";
    let modalArgs: Array<string | undefined> = [];
    let signedOut = false;

    const { getByTestId, getByRole, getByText, queryByTestId, queryByRole } = rtl.render(
      <QueryClientProvider client={qc}>
        <MobileShell
          orgs={[{ id: "org_1", name: "Alice Org", createdAt: 1000, updatedAt: 1000 }]}
          projects={[makeProject()]}
          activeProject={makeProject()}
          activeChannel={makeChannel("forum")}
          activeThread={makeThread()}
          boundAgents={[makeAgent()]}
          agents={[makeAgent()]}
          workspaces={[
            {
              id: "ws_1",
              orgId: "org_1",
              type: "local",
              name: "Repo",
              path: "/tmp",
              config: {},
              createdBy: "usr_1",
              createdAt: 1000,
              updatedAt: 1000,
            },
          ]}
          runtimes={[{ kind: "claude", displayName: "Claude" }]}
          inspectedAgentId="ag_1"
          onSelectInspectedAgentId={(id) => {
            inspectedId = id;
          }}
          wsStatus="disconnected"
          onOpenSearch={() => {
            searchClicks += 1;
          }}
          onOpenAccountSettings={() => {
            accountSettingsClicks += 1;
          }}
          onOpenAgentModal={(mode, ag) => {
            modalArgs = [mode, ag?.id];
          }}
          onSignOut={async () => {
            signedOut = true;
          }}
        >
          <div data-testid="mobile-center">Mobile Center</div>
        </MobileShell>
      </QueryClientProvider>,
    );

    expect(getByTestId("mobile-shell")).toBeTruthy();
    expect(getByTestId("ws-status-badge").textContent).toContain("Disconnected");
    expect(getByText("MobHdr")).toBeTruthy();
    expect(queryByRole("button", { name: "Toggle DupMobileDock" })).toBeNull();
    // Thread share/edit/archive actions live in the dedicated secondary bar, keeping main header uncrowded
    const threadBar = getByTestId("mobile-thread-bar");
    expect(threadBar.querySelector('button[aria-label="Copy post ID"]')).toBeTruthy();
    expect(threadBar.querySelector('button[aria-label="Export post as Markdown"]')).toBeTruthy();
    expect(
      getByTestId("mobile-shell").querySelector('header button[aria-label="Copy post ID"]'),
    ).toBeNull();

    // Header dock, panel, members & agent toggles
    rtl.fireEvent.click(getByRole("button", { name: "Toggle Console" }));
    expect(getByTestId("mobile-sheet-dock")).toBeTruthy();
    rtl.fireEvent.click(getByRole("button", { name: "Close sheet" }));
    await rtl.waitFor(() => expect(queryByTestId("mobile-sheet-dock") === null).toBe(true));

    rtl.fireEvent.click(getByRole("button", { name: "Toggle Inspector" }));
    expect(getByTestId("mobile-sheet-panel")).toBeTruthy();
    rtl.fireEvent.click(getByRole("button", { name: "Close sheet" }));
    await rtl.waitFor(() => expect(queryByTestId("mobile-sheet-panel") === null).toBe(true));

    rtl.fireEvent.click(getByRole("button", { name: "Toggle Members" }));
    expect(getByRole("heading", { name: "Members & Context" })).toBeTruthy();
    rtl.fireEvent.click(getByRole("button", { name: "Close sheet" }));
    await rtl.waitFor(() => expect(useLayoutStore.getState().rightPanelId).toBeNull());

    rtl.fireEvent.click(getByRole("button", { name: "Toggle Agent Config" }));
    expect(getByRole("heading", { name: "Agent Config" })).toBeTruthy();
    rtl.fireEvent.keyDown(getByRole("dialog"), { key: "Escape" });
    await rtl.waitFor(() => expect(useLayoutStore.getState().rightPanelId).toBeNull());

    // Overlay omits duplicate outer Close sheet header & delegates onClose
    rtl.act(() => useLayoutStore.getState().setActiveOverlay("mobile-overlay"));
    expect(getByTestId("mobile-sheet-overlay")).toBeTruthy();
    expect(queryByRole("button", { name: "Close sheet" })).toBeNull();
    rtl.fireEvent.click(getByRole("button", { name: "Close mobile overlay" }));
    await rtl.waitFor(() => expect(queryByTestId("mobile-sheet-overlay") === null).toBe(true));

    // Back to posts button
    rtl.act(() => useNavStore.getState().selectThread("thr_1"));
    rtl.fireEvent.click(getByRole("button", { name: "Back to posts" }));
    expect(useNavStore.getState().threadId).toBeNull();

    // Open nav drawer -> Project settings closes drawer and opens Project settings dialog cleanly
    rtl.fireEvent.click(getByRole("button", { name: "Navigation" }));
    expect(getByTestId("mobile-nav-drawer")).toBeTruthy();
    rtl.fireEvent.click(getByRole("button", { name: "Project settings" }));
    await rtl.waitFor(() => expect(queryByTestId("mobile-nav-drawer") === null).toBe(true));
    expect(getByRole("heading", { name: "Project settings" })).toBeTruthy();
    rtl.fireEvent.click(getByRole("button", { name: "Cancel" }));
    await rtl.waitFor(() =>
      expect(queryByRole("heading", { name: "Project settings" })).toBeNull(),
    );

    // Open nav drawer -> inspect/create/manage agent, theme, search, account settings, sign-out
    rtl.fireEvent.click(getByRole("button", { name: "Navigation" }));
    expect(getByTestId("mobile-nav-drawer")).toBeTruthy();
    await rtl.waitFor(() => expect(getByRole("button", { name: "Claude" })).toBeTruthy(), {
      timeout: 3000,
    });
    rtl.fireEvent.click(getByRole("button", { name: "Claude" }));
    expect(inspectedId).toBe("ag_1");
    expect(useLayoutStore.getState().rightPanelId).toBe("agent");
    rtl.act(() => useLayoutStore.getState().setRightPanel(null));

    rtl.fireEvent.click(getByRole("button", { name: "Navigation" }));
    rtl.fireEvent.click(getByRole("button", { name: "Manage agents" }));
    expect(useLayoutStore.getState().rightPanelId).toBe("agent");
    rtl.fireEvent.click(getByRole("button", { name: "Close sheet" }));
    await rtl.waitFor(() => expect(useLayoutStore.getState().rightPanelId).toBeNull());

    rtl.fireEvent.click(getByRole("button", { name: "Navigation" }));
    rtl.fireEvent.click(getByRole("button", { name: "Create agent" }));
    expect(modalArgs).toEqual(["create", undefined]);

    rtl.fireEvent.click(getByRole("button", { name: "Navigation" }));
    rtl.fireEvent.click(getByRole("button", { name: "Switch to light mode" }));
    expect(useLayoutStore.getState().theme).toBe("light");
    rtl.fireEvent.click(getByRole("button", { name: "Search projects" }));
    expect(searchClicks).toBe(1);

    rtl.fireEvent.click(getByRole("button", { name: "Navigation" }));
    rtl.fireEvent.click(getByRole("button", { name: "Account settings" }));
    expect(accountSettingsClicks).toBe(1);

    rtl.fireEvent.click(getByRole("button", { name: "Navigation" }));
    rtl.fireEvent.click(getByRole("button", { name: "Close navigation" }));
    await rtl.waitFor(() => expect(queryByTestId("mobile-nav-drawer") === null).toBe(true));

    rtl.fireEvent.click(getByRole("button", { name: "Navigation" }));
    rtl.fireEvent.keyDown(getByRole("dialog"), { key: "Escape" });

    rtl.fireEvent.click(getByRole("button", { name: "Navigation" }));
    rtl.fireEvent.click(getByRole("button", { name: "Sign Out" }));
    await rtl.waitFor(() => expect(signedOut).toBe(true));
  });
});
