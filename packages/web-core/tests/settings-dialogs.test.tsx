import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import type { Organization, Project, User, UserPreferences } from "@agentx/protocol";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { installDomTestEnvironment } from "./setup-dom.ts";

installDomTestEnvironment();

let rtl: typeof import("@testing-library/react/pure");
let userEventMod: typeof import("@testing-library/user-event");

beforeAll(async () => {
  rtl = await import("@testing-library/react/pure");
  userEventMod = await import("@testing-library/user-event");
});

const sampleUser: User = {
  id: "usr_1",
  username: "alice",
  displayName: "Alice",
  createdAt: 1000,
  updatedAt: 1000,
};

const sampleOrg: Organization = {
  id: "org_1",
  name: "Acme Org",
  createdAt: 1000,
  updatedAt: 1000,
};

const sampleProject: Project = {
  id: "prj_1",
  orgId: "org_1",
  name: "Core App",
  workspaceId: "ws_1",
  createdBy: "usr_1",
  createdAt: 1000,
  updatedAt: 1000,
};

function makeQc() {
  return new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 }, mutations: { gcTime: 0 } },
  });
}

describe("Settings Dialogs, PreferencesTab & Upgraded PluginsSettingsView (M-FE4 TDD)", () => {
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
    const { useLayoutStore } = await import("../src/stores/layoutStore.ts");
    const { usePreferencesStore } = await import("../src/stores/preferencesStore.ts");
    const { useSlotStore } = await import("../src/stores/slotStore.ts");

    useAuthStore.getState().clearSession();
    useAuthStore.getState().setSession("tok_settings", sampleUser);
    useAuthStore.getState().setOrgId("org_1");
    useNavStore.getState().reset();
    useNavStore.getState().selectProject("prj_1");
    useLayoutStore.getState().reset();
    usePreferencesStore.getState().reset();
    useSlotStore.getState().clear();
  });

  afterEach(async () => {
    rtl.cleanup();
    while (createdQcs.length > 0) {
      createdQcs.pop()?.clear();
    }
    globalThis.fetch = origFetch;
    const { useAuthStore } = await import("../src/stores/authStore.ts");
    const { useNavStore } = await import("../src/stores/navStore.ts");
    const { useLayoutStore } = await import("../src/stores/layoutStore.ts");
    const { usePreferencesStore } = await import("../src/stores/preferencesStore.ts");
    const { useSlotStore } = await import("../src/stores/slotStore.ts");
    useAuthStore.getState().clearSession();
    useNavStore.getState().reset();
    useLayoutStore.getState().reset();
    usePreferencesStore.getState().reset();
    useSlotStore.getState().clear();
  });

  test("PluginsSettingsView preserves E2E selectors, filters by source, runs enable/disable/reload/configure, and handles errors", async () => {
    const { PluginsSettingsView } = await import(
      "../src/components/settings/PluginsSettingsView.tsx"
    );
    const { PluginsSettingsView: ShimExport } = await import(
      "../src/components/PluginsSettingsView.tsx"
    );
    expect(ShimExport).toBe(PluginsSettingsView);

    const { useSlotStore } = await import("../src/stores/slotStore.ts");
    useSlotStore.getState().register("settings.sections", {
      id: "notifications",
      pluginId: "notifications",
      label: "Notifications",
      props: { customFlag: "from-slot" },
      component: ({ customFlag }) => (
        <div data-testid="notifications-section-body">{String(customFlag ?? "missing")}</div>
      ),
    });

    let failDisable = true;
    const apiCalls: string[] = [];
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const path = new URL(
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
        "http://localhost",
      ).pathname;
      const method = init?.method ?? "GET";
      apiCalls.push(`${method} ${path}`);

      if (path.endsWith("/plugins")) {
        return Response.json([
          {
            id: "roadmap",
            name: "Roadmap",
            version: "1.0.0",
            source: "builtin",
            mode: "in_process",
            state: "active",
            enabled: true,
            description: "Project kanban roadmap",
            permissions: ["storage:kv"],
            hasWebEntry: true,
          },
          {
            id: "ext-widget",
            name: "Ext Widget",
            version: "2.0.0",
            source: "npm",
            mode: "in_process",
            state: "failed",
            enabled: false,
            error: "Init error",
            permissions: [],
            hasWebEntry: true,
          },
        ]);
      }
      if (path.endsWith("/disable") && failDisable) {
        failDisable = false;
        return new Response("Cannot disable", { status: 500 });
      }
      if (path.includes("/config")) {
        return Response.json({ config: {}, effectiveConfig: {} });
      }
      return Response.json({ ok: true });
    }) as typeof fetch;

    const qc = trackQc();
    const { getByTestId, getByLabelText, getByRole, getByText, queryByTestId, queryByText } =
      rtl.render(
        <QueryClientProvider client={qc}>
          <PluginsSettingsView />
        </QueryClientProvider>,
      );

    expect(getByTestId("plugins-settings-view")).toBeTruthy();
    await rtl.waitFor(() => expect(getByTestId("plugin-card-roadmap")).toBeTruthy());
    expect(getByText("Project kanban roadmap")).toBeTruthy();
    expect(getByText(/Init error/)).toBeTruthy();
    expect(getByTestId("settings-section-notifications")).toBeTruthy();
    expect(getByTestId("notifications-section-body").textContent).toBe("from-slot");

    rtl.fireEvent.change(getByLabelText("Filter plugins by source"), { target: { value: "npm" } });
    expect(queryByTestId("plugin-card-roadmap")).toBeNull();
    expect(getByTestId("plugin-card-ext-widget")).toBeTruthy();

    rtl.fireEvent.click(
      getByTestId("plugin-card-ext-widget").querySelector("button") as HTMLElement,
    );
    await rtl.waitFor(() =>
      expect(apiCalls.includes("POST /api/core/plugins/ext-widget/enable")).toBe(true),
    );

    rtl.fireEvent.change(getByLabelText("Filter plugins by source"), { target: { value: "all" } });
    const roadmap = rtl.within(getByTestId("plugin-card-roadmap"));
    rtl.fireEvent.click(roadmap.getByRole("button", { name: "Reload" }));
    await rtl.waitFor(() => expect(apiCalls).toContain("POST /api/core/plugins/roadmap/reload"));

    const disableButton = roadmap.getByRole<HTMLButtonElement>("button", { name: "Disable" });
    await rtl.waitFor(() => expect(disableButton.disabled).toBe(false));
    rtl.fireEvent.click(disableButton);
    await rtl.waitFor(() => expect(getByText(/Cannot disable/)).toBeTruthy());

    rtl.fireEvent.click(disableButton);
    await rtl.waitFor(() => {
      expect(apiCalls.filter((c) => c === "POST /api/core/plugins/roadmap/disable")).toHaveLength(
        2,
      );
      expect(queryByText(/Cannot disable/)).toBeNull();
      expect(disableButton.disabled).toBe(false);
    });

    rtl.fireEvent.click(roadmap.getByRole("button", { name: "Configure" }));
    expect(getByTestId("plugin-config-form-roadmap")).toBeTruthy();
    rtl.fireEvent.click(getByRole("button", { name: "Close" }));
    expect(queryByTestId("plugin-config-form-roadmap")).toBeNull();

    const listRequests = () => apiCalls.filter((call) => call === "GET /api/core/plugins").length;
    const beforeRefresh = listRequests();
    rtl.fireEvent.click(getByRole("button", { name: "Refresh" }));
    await rtl.waitFor(() => expect(listRequests()).toBe(beforeRefresh + 1));
  });

  test("PreferencesTab syncs GET/PUT /me/preferences, surfaces errors, and triggers Sign Out", async () => {
    const { PreferencesTab } = await import("../src/components/settings/PreferencesTab.tsx");
    const { useLayoutStore } = await import("../src/stores/layoutStore.ts");
    const { usePreferencesStore } = await import("../src/stores/preferencesStore.ts");

    let savedPrefs: UserPreferences = {
      showTtft: true,
      showTps: true,
      hideAvatars: false,
      theme: "dark",
      density: "comfortable",
    };
    let failNextPut = false;

    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const path = new URL(
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
        "http://localhost",
      ).pathname;
      const method = init?.method ?? "GET";
      if (path.endsWith("/me/preferences") && method === "GET") {
        return Response.json(savedPrefs);
      }
      if (path.endsWith("/me/preferences") && method === "PUT") {
        if (failNextPut) {
          failNextPut = false;
          return new Response("Prefs save err", { status: 500 });
        }
        const patch = JSON.parse(String(init?.body)) as Partial<UserPreferences>;
        savedPrefs = { ...savedPrefs, ...patch };
        return Response.json(savedPrefs);
      }
      return Response.json({});
    }) as typeof fetch;

    let signedOut = false;
    const qc = trackQc();
    const { getByLabelText, getByRole, getByText } = rtl.render(
      <QueryClientProvider client={qc}>
        <PreferencesTab
          user={sampleUser}
          organization={sampleOrg}
          project={sampleProject}
          onSignOut={async () => {
            signedOut = true;
          }}
        />
      </QueryClientProvider>,
    );

    await rtl.waitFor(() =>
      expect((getByLabelText("Hide avatars") as HTMLButtonElement).disabled).toBe(false),
    );
    expect(getByText("Alice")).toBeTruthy();
    expect(getByText("Acme Org")).toBeTruthy();
    expect(getByText("Core App")).toBeTruthy();

    rtl.fireEvent.click(getByLabelText("Hide avatars"));
    await rtl.waitFor(() =>
      expect(usePreferencesStore.getState().preferences.hideAvatars).toBe(true),
    );

    rtl.fireEvent.click(getByLabelText("Show TTFT"));
    await rtl.waitFor(() =>
      expect(usePreferencesStore.getState().preferences.showTtft).toBe(false),
    );

    rtl.fireEvent.click(getByLabelText("Show TPS"));
    await rtl.waitFor(() => expect(usePreferencesStore.getState().preferences.showTps).toBe(false));

    rtl.fireEvent.change(getByLabelText("Theme"), { target: { value: "light" } });
    await rtl.waitFor(() => expect(useLayoutStore.getState().theme).toBe("light"));

    rtl.fireEvent.change(getByLabelText("Density"), { target: { value: "compact" } });
    await rtl.waitFor(() =>
      expect(usePreferencesStore.getState().preferences.density).toBe("compact"),
    );

    failNextPut = true;
    rtl.fireEvent.click(getByLabelText("Hide avatars"));
    await rtl.waitFor(() => expect(getByText(/Prefs save err/)).toBeTruthy());

    rtl.fireEvent.click(getByRole("button", { name: "Sign Out" }));
    await rtl.waitFor(() => expect(signedOut).toBe(true));
  });

  test("AccountSettingsDialog renders multi-tab modal and closes on Sign Out", async () => {
    const { AccountSettingsDialog } = await import(
      "../src/components/settings/AccountSettingsDialog.tsx"
    );
    const { useSlotStore } = await import("../src/stores/slotStore.ts");

    useSlotStore.getState().register("settings.sections", {
      id: "mcp-bridge",
      pluginId: "mcp-bridge",
      label: "MCP Bridge",
      component: ({ orgId }) => <div data-testid="mcp-tab-content">MCP for {String(orgId)}</div>,
    });
    useSlotStore.getState().register("settings.sections", {
      id: "system-ops",
      pluginId: "system-ops",
      label: "System & Updates",
      component: () => <div data-testid="sysops-tab-content">System Ops Active</div>,
    });

    globalThis.fetch = (async (input: string | URL | Request) => {
      const path = new URL(
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
        "http://localhost",
      ).pathname;
      if (path.endsWith("/me/preferences")) {
        return Response.json({
          showTtft: true,
          showTps: true,
          hideAvatars: false,
          theme: "dark",
          density: "comfortable",
        });
      }
      if (path.endsWith("/plugins")) {
        return Response.json([]);
      }
      return Response.json({});
    }) as typeof fetch;

    const qc = trackQc();
    let open = true;
    let signedOut = false;
    const { getByRole, getByTestId, getByText } = rtl.render(
      <QueryClientProvider client={qc}>
        <AccountSettingsDialog
          open={open}
          onOpenChange={(v) => {
            open = v;
          }}
          user={sampleUser}
          organization={sampleOrg}
          project={sampleProject}
          onSignOut={() => {
            signedOut = true;
          }}
        />
      </QueryClientProvider>,
    );

    expect(getByRole("tab", { name: /Account/i })).toBeTruthy();
    expect(getByRole("tab", { name: /Plugins/i })).toBeTruthy();
    expect(getByRole("tab", { name: /MCP Bridge/i })).toBeTruthy();
    expect(getByRole("tab", { name: /System & Updates/i })).toBeTruthy();

    await rtl.waitFor(() => expect(getByText("Alice")).toBeTruthy());

    const user = userEventMod.default.setup({ document });
    await user.click(getByRole("tab", { name: /Plugins/i }));
    await rtl.waitFor(() => expect(getByTestId("plugins-settings-view")).toBeTruthy());

    await user.click(getByRole("tab", { name: /MCP Bridge/i }));
    await rtl.waitFor(() => expect(getByTestId("mcp-tab-content")).toBeTruthy());
    expect(getByText("MCP for org_1")).toBeTruthy();

    await user.click(getByRole("tab", { name: /System & Updates/i }));
    await rtl.waitFor(() => expect(getByTestId("sysops-tab-content")).toBeTruthy());

    await user.click(getByRole("tab", { name: /Account/i }));
    rtl.fireEvent.click(getByRole("button", { name: "Sign Out" }));
    await rtl.waitFor(() => expect(signedOut).toBe(true));
    expect(open).toBe(false);
  });

  test("Shell wiring opens MembersPanel, AgentDetailsPanel, AccountSettingsDialog, and AgentManagerModal", async () => {
    const { AppShell } = await import("../src/components/AppShell.tsx");
    const { useLayoutStore } = await import("../src/stores/layoutStore.ts");

    class MockWebSocket {
      onopen: (() => void) | null = null;
      onmessage: ((ev: { data: string }) => void) | null = null;
      onclose: ((ev: { code: number }) => void) | null = null;
      close() {}
    }
    const origWs = globalThis.WebSocket;
    globalThis.WebSocket = MockWebSocket as unknown as typeof WebSocket;

    globalThis.fetch = (async (input: string | URL | Request) => {
      const path = new URL(
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
        "http://localhost",
      ).pathname;
      if (path.endsWith("/healthz")) return Response.json({ status: "ok", version: "2.0.0" });
      if (path.endsWith("/orgs")) return Response.json([sampleOrg]);
      if (path.endsWith("/projects")) return Response.json([sampleProject]);
      if (path.endsWith("/workspaces")) {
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
      }
      if (path.endsWith("/channels")) {
        return Response.json([
          {
            id: "ch_1",
            orgId: "org_1",
            projectId: "prj_1",
            type: "text",
            name: "general",
            settings: { teamMaxBatches: 3, teamMaxRuns: 8 },
            archivedAt: null,
            createdAt: 1,
            updatedAt: 1,
          },
        ]);
      }
      if (path.endsWith("/agents")) {
        return Response.json([
          {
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
        ]);
      }
      if (path.endsWith("/me/preferences")) {
        return Response.json({
          showTtft: true,
          showTps: true,
          hideAvatars: false,
          theme: "dark",
          density: "comfortable",
        });
      }
      if (path.endsWith("/context")) {
        return Response.json({ conversationType: "channel", conversationId: "ch_1", sessions: [] });
      }
      if (path.endsWith("/runtimes")) return Response.json([{ kind: "fake", displayName: "Fake" }]);
      return Response.json([]);
    }) as typeof fetch;

    const qc = trackQc();
    try {
      const { getByRole, getByTestId, getByText, unmount } = rtl.render(
        <QueryClientProvider client={qc}>
          <AppShell />
        </QueryClientProvider>,
      );

      await rtl.waitFor(() => expect(getByRole("button", { name: "# general" })).toBeTruthy());
      rtl.fireEvent.click(getByRole("button", { name: "# general" }));

      rtl.fireEvent.click(getByRole("button", { name: "Toggle Members" }));
      expect(useLayoutStore.getState().rightPanelId).toBe("members");
      expect(getByTestId("members-panel")).toBeTruthy();

      rtl.fireEvent.click(getByRole("button", { name: "Toggle Agent Config" }));
      expect(useLayoutStore.getState().rightPanelId).toBe("agent");
      expect(getByTestId("agent-details-panel")).toBeTruthy();
      rtl.fireEvent.click(getByRole("button", { name: "Close Agent settings" }));

      rtl.fireEvent.click(getByRole("button", { name: "Account settings" }));
      expect(getByText("Account & Workspace Settings")).toBeTruthy();
      rtl.fireEvent.keyDown(getByRole("dialog"), { key: "Escape" });

      rtl.fireEvent.click(getByRole("button", { name: "Create agent" }));
      expect(
        getByText("Configure a new runtime agent and customize its prompt and avatar."),
      ).toBeTruthy();

      unmount();
    } finally {
      globalThis.WebSocket = origWs;
    }
  });

  test("Shell theme toggle persists to PUT /me/preferences and survives simulated page reload", async () => {
    const { AppShell } = await import("../src/components/AppShell.tsx");
    const { useLayoutStore } = await import("../src/stores/layoutStore.ts");
    const { usePreferencesStore } = await import("../src/stores/preferencesStore.ts");

    class MockWebSocket {
      onopen: (() => void) | null = null;
      onmessage: ((ev: { data: string }) => void) | null = null;
      onclose: ((ev: { code: number }) => void) | null = null;
      close() {}
    }
    const origWs = globalThis.WebSocket;
    globalThis.WebSocket = MockWebSocket as unknown as typeof WebSocket;

    let serverPrefs: UserPreferences = {
      showTtft: true,
      showTps: true,
      hideAvatars: false,
      theme: "dark",
      density: "comfortable",
    };
    const putBodies: Array<Partial<UserPreferences>> = [];

    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const path = new URL(
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
        "http://localhost",
      ).pathname;
      const method = init?.method ?? "GET";
      if (path.endsWith("/healthz")) return Response.json({ status: "ok", version: "2.0.0" });
      if (path.endsWith("/orgs")) return Response.json([sampleOrg]);
      if (path.endsWith("/projects")) return Response.json([sampleProject]);
      if (path.endsWith("/channels")) return Response.json([]);
      if (path.endsWith("/agents")) return Response.json([]);
      if (path.endsWith("/me/preferences") && method === "GET") {
        return Response.json(serverPrefs);
      }
      if (path.endsWith("/me/preferences") && method === "PUT") {
        const patch = JSON.parse(String(init?.body)) as Partial<UserPreferences>;
        putBodies.push(patch);
        serverPrefs = { ...serverPrefs, ...patch };
        return Response.json(serverPrefs);
      }
      return Response.json([]);
    }) as typeof fetch;

    const qc1 = trackQc();
    try {
      const view1 = rtl.render(
        <QueryClientProvider client={qc1}>
          <AppShell />
        </QueryClientProvider>,
      );

      await rtl.waitFor(() =>
        expect(view1.getByRole("button", { name: "Switch to light mode" })).toBeTruthy(),
      );

      // Toggle theme via ProjectRail -> persists to PUT /me/preferences
      rtl.fireEvent.click(view1.getByRole("button", { name: "Switch to light mode" }));
      await rtl.waitFor(() => expect(putBodies.some((b) => b.theme === "light")).toBe(true));
      expect(useLayoutStore.getState().theme).toBe("light");
      expect(usePreferencesStore.getState().preferences.theme).toBe("light");
      expect(localStorage.getItem("agentx.theme")).toBe("light");

      // Toggle via CommandPalette back to dark, then back to light
      rtl.fireEvent.keyDown(window, { key: "k", ctrlKey: true });
      rtl.fireEvent.click(view1.getByText("Switch to Dark Theme"));
      await rtl.waitFor(() => expect(serverPrefs.theme).toBe("dark"));

      rtl.fireEvent.keyDown(window, { key: "k", ctrlKey: true });
      rtl.fireEvent.click(view1.getByText("Switch to Light Theme"));
      await rtl.waitFor(() => expect(serverPrefs.theme).toBe("light"));

      view1.unmount();

      // Simulate full page reload: reset client stores, re-mount AppShell, verify server pref keeps "light"
      useLayoutStore.getState().reset();
      usePreferencesStore.getState().reset();
      expect(useLayoutStore.getState().theme).toBe("dark");

      const qc2 = trackQc();
      const view2 = rtl.render(
        <QueryClientProvider client={qc2}>
          <AppShell />
        </QueryClientProvider>,
      );

      await rtl.waitFor(() => expect(useLayoutStore.getState().theme).toBe("light"));
      expect(usePreferencesStore.getState().preferences.theme).toBe("light");
      expect(localStorage.getItem("agentx.theme")).toBe("light");
      expect(document.documentElement.classList.contains("dark")).toBe(false);
      view2.unmount();
    } finally {
      globalThis.WebSocket = origWs;
    }
  });
});
