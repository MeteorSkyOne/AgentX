import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import type { Channel, Project, Thread } from "@agentx/protocol";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { installDomTestEnvironment } from "./setup-dom.ts";

installDomTestEnvironment();

let rtl: typeof import("@testing-library/react/pure");

beforeAll(async () => {
  rtl = await import("@testing-library/react/pure");
});

const sampleProject: Project = {
  id: "prj_1",
  orgId: "org_1",
  name: "Core App",
  workspaceId: "ws_1",
  createdBy: "usr_1",
  createdAt: 1000,
  updatedAt: 1000,
};

const sampleChannels: Channel[] = [
  {
    id: "ch_1",
    orgId: "org_1",
    projectId: "prj_1",
    type: "text",
    name: "general",
    settings: { teamMaxBatches: 3, teamMaxRuns: 8 },
    archivedAt: null,
    createdAt: 1000,
    updatedAt: 1000,
  },
  {
    id: "ch_2",
    orgId: "org_1",
    projectId: "prj_1",
    type: "forum",
    name: "rfcs",
    settings: { teamMaxBatches: 4, teamMaxRuns: 10 },
    archivedAt: null,
    createdAt: 1000,
    updatedAt: 1000,
  },
];

const sampleThread: Thread = {
  id: "thr_1",
  orgId: "org_1",
  projectId: "prj_1",
  channelId: "ch_2",
  title: "Initial RFC",
  createdBy: "usr_1",
  archivedAt: null,
  createdAt: 1000,
  updatedAt: 1000,
};

describe("ChannelList, ProjectDialog, ChannelDialog, ThreadDialog & SidebarPanels (M-FE3 TDD)", () => {
  const origFetch = globalThis.fetch;

  beforeEach(async () => {
    const { useAuthStore } = await import("../src/stores/authStore.ts");
    const { useNavStore } = await import("../src/stores/navStore.ts");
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
    useNavStore.getState().selectChannel("prj_1", "ch_1");
    useSlotStore.getState().clear();
  });

  afterEach(async () => {
    rtl.cleanup();
    globalThis.fetch = origFetch;
    const { useAuthStore } = await import("../src/stores/authStore.ts");
    const { useNavStore } = await import("../src/stores/navStore.ts");
    const { useSlotStore } = await import("../src/stores/slotStore.ts");
    useAuthStore.getState().clearSession();
    useNavStore.getState().reset();
    useSlotStore.getState().clear();
  });

  test("ChannelList covers edit validation/cancel/escape/errors, create trigger, and archive errors", async () => {
    const { ChannelList } = await import("../src/components/shell/ChannelList.tsx");
    let selectedId = "";
    let createClicks = 0;
    const updated: string[] = [];
    let failNext = true;

    const { getByRole, getByText, getByLabelText, getAllByRole, queryByLabelText } = rtl.render(
      <ChannelList
        channels={sampleChannels}
        selectedChannelId="ch_1"
        unreadByChannel={{ ch_2: 5 }}
        onSelect={(ch) => {
          selectedId = ch.id;
        }}
        onCreate={() => {
          createClicks += 1;
        }}
        onUpdate={async (id, patch) => {
          updated.push(`${id}:${patch.name}`);
          if (failNext) {
            failNext = false;
            throw new Error("Update failed");
          }
        }}
        onArchive={async () => {
          throw new Error("Archive failed");
        }}
      />,
    );

    rtl.fireEvent.click(getByRole("button", { name: "Create channel" }));
    expect(createClicks).toBe(1);

    rtl.fireEvent.click(getByRole("button", { name: "Forum: rfcs" }));
    expect(selectedId).toBe("ch_2");

    // Inline edit: invalid budget, Escape cancel, Cancel button, and error handling
    rtl.fireEvent.click(getAllByRole("button", { name: "Edit channel" })[0] as HTMLElement);
    rtl.fireEvent.change(getByLabelText("Team discussion rounds"), { target: { value: "abc" } });
    rtl.fireEvent.click(getByRole("button", { name: "Save channel" }));
    expect(getByText("Team budget must use whole numbers")).toBeTruthy();

    rtl.fireEvent.keyDown(getByLabelText("Channel name"), { key: "Escape" });
    expect(queryByLabelText("Channel name")).toBeNull();

    rtl.fireEvent.click(getAllByRole("button", { name: "Edit channel" })[0] as HTMLElement);
    rtl.fireEvent.click(getByRole("button", { name: "Cancel" }));
    expect(queryByLabelText("Channel name")).toBeNull();

    rtl.fireEvent.click(getAllByRole("button", { name: "Edit channel" })[0] as HTMLElement);
    rtl.fireEvent.change(getByLabelText("Channel name"), { target: { value: "renamed" } });
    rtl.fireEvent.keyDown(getByLabelText("Channel name"), { key: "Enter" });
    await rtl.waitFor(() => expect(getByText("Update failed")).toBeTruthy());

    rtl.fireEvent.click(getByRole("button", { name: "Save channel" }));
    await rtl.waitFor(() => expect(queryByLabelText("Channel name") === null).toBe(true));

    expect(updated).toEqual(["ch_1:renamed", "ch_1:renamed"]);

    // Archive error & cancel & Escape close
    rtl.fireEvent.click(getAllByRole("button", { name: "Archive channel" })[0] as HTMLElement);
    rtl.fireEvent.click(getByRole("button", { name: "Cancel" }));
    rtl.fireEvent.click(getAllByRole("button", { name: "Archive channel" })[0] as HTMLElement);
    rtl.fireEvent.keyDown(getByRole("dialog"), { key: "Escape" });
    rtl.fireEvent.click(getAllByRole("button", { name: "Archive channel" })[0] as HTMLElement);
    rtl.fireEvent.click(getByRole("button", { name: "Archive" }));
    await rtl.waitFor(() => expect(getByText("Archive failed")).toBeTruthy());
  });

  test("ProjectDialog covers create/edit/workspace/color/validation/delete/errors", async () => {
    const { ProjectDialog } = await import("../src/components/shell/ProjectDialog.tsx");
    const { getProjectAvatar } = await import("../src/components/shell/shellUtils.ts");
    let closedCount = 0;
    const creates: unknown[] = [];
    let failSave = true;

    const { getByLabelText, getByRole, getByText, rerender } = rtl.render(
      <ProjectDialog
        open={true}
        mode="create"
        workspaces={[]}
        onOpenChange={(open) => {
          if (!open) closedCount += 1;
        }}
        onCreate={async (data) => {
          creates.push(data);
          if (failSave) {
            failSave = false;
            throw new Error("Create error");
          }
        }}
        onUpdate={async () => {}}
        onDelete={async () => {}}
      />,
    );

    rtl.fireEvent.submit(getByLabelText("Project name").closest("form") as HTMLFormElement);
    expect(getByText("Project name is required")).toBeTruthy();

    rtl.fireEvent.change(getByLabelText("Project name"), { target: { value: "Beta" } });
    rtl.fireEvent.change(getByLabelText("Workspace path"), { target: { value: "/tmp/beta" } });
    rtl.fireEvent.click(getByRole("button", { name: "Create project" }));
    await rtl.waitFor(() => expect(getByText("Create error")).toBeTruthy());
    expect(creates).toEqual([{ name: "Beta", workspacePath: "/tmp/beta" }]);

    rtl.fireEvent.keyDown(getByRole("dialog"), { key: "Escape" });
    expect(closedCount).toBe(1);

    let updatedWs = "";
    let deletedId = "";
    rerender(
      <ProjectDialog
        open={true}
        mode="edit"
        project={sampleProject}
        workspaces={[
          {
            id: "ws_1",
            orgId: "org_1",
            type: "local",
            name: "Repo 1",
            path: "/repo1",
            config: {},
            createdBy: "usr_1",
            createdAt: 1,
            updatedAt: 1,
          },
          {
            id: "ws_2",
            orgId: "org_1",
            type: "local",
            name: "Repo 2",
            path: "/repo2",
            config: {},
            createdBy: "usr_1",
            createdAt: 1,
            updatedAt: 1,
          },
        ]}
        onOpenChange={() => {}}
        onCreate={async () => {}}
        onUpdate={async (_id, patch) => {
          updatedWs = patch.workspaceId ?? "";
        }}
        onDelete={async (id) => {
          if (!deletedId) {
            deletedId = "err";
            throw new Error("Delete err");
          }
          deletedId = id;
        }}
      />,
    );

    // An existing nonempty name makes whitespace-only validation observable.
    const projectName = getByLabelText("Project name") as HTMLInputElement;
    rtl.fireEvent.change(projectName, { target: { value: "   " } });
    rtl.fireEvent.submit(projectName.form as HTMLFormElement);
    expect(getByText("Project name is required")).toBeTruthy();
    rtl.fireEvent.change(projectName, { target: { value: "Core App" } });
    rtl.fireEvent.change(getByLabelText("Workspace"), { target: { value: "ws_2" } });
    rtl.fireEvent.change(getByLabelText("Avatar emoji"), { target: { value: "🔥" } });
    rtl.fireEvent.click(getByRole("button", { name: "Color bg-[oklch(0.55_0.2_250)]" }));
    rtl.fireEvent.click(getByRole("button", { name: "Save project" }));
    await rtl.waitFor(() => expect(updatedWs).toBe("ws_2"));
    expect(getProjectAvatar("prj_1")).toEqual({ emoji: "🔥", color: "bg-[oklch(0.55_0.2_250)]" });

    rtl.fireEvent.click(getByRole("button", { name: "Delete project" }));
    rtl.fireEvent.click(getByRole("button", { name: "Keep" }));
    rtl.fireEvent.click(getByRole("button", { name: "Delete project" }));
    rtl.fireEvent.click(getByRole("button", { name: "Confirm delete" }));
    await rtl.waitFor(() => expect(getByText("Delete err")).toBeTruthy());
    rtl.fireEvent.click(getByRole("button", { name: "Confirm delete" }));
    await rtl.waitFor(() => expect(deletedId).toBe("prj_1"));
  });

  test("ChannelDialog & ThreadDialog cover edit/create/validation/archive/cancel paths", async () => {
    const { ChannelDialog } = await import("../src/components/shell/ChannelDialog.tsx");
    const { ThreadDialog } = await import("../src/components/shell/ThreadDialog.tsx");

    let chUpdated = "";
    const channelEdits: unknown[] = [];
    let chArchived = "";
    let chClosed = false;

    const chView = rtl.render(
      <ChannelDialog
        open={true}
        mode="edit"
        channel={sampleChannels[0]}
        onOpenChange={(open) => {
          if (!open) chClosed = true;
        }}
        onCreate={async () => {}}
        onUpdate={async (id, patch) => {
          if (!chUpdated) {
            chUpdated = "err";
            throw new Error("Ch update failed");
          }
          chUpdated = `${id}:${patch.name}`;
          channelEdits.push(patch);
        }}
        onArchive={async (id) => {
          chArchived = id;
        }}
      />,
    );

    rtl.fireEvent.change(chView.getByLabelText("Channel name"), { target: { value: "   " } });
    rtl.fireEvent.submit(chView.getByLabelText("Channel name").closest("form") as HTMLFormElement);
    expect(chView.getByText("Channel name is required")).toBeTruthy();

    rtl.fireEvent.change(chView.getByLabelText("Channel name"), { target: { value: "general" } });
    rtl.fireEvent.change(chView.getByLabelText("Team discussion rounds"), {
      target: { value: "0" },
    });
    rtl.fireEvent.click(chView.getByRole("button", { name: "Save channel" }));
    expect(chView.getByText("Team budgets must be positive whole numbers")).toBeTruthy();

    rtl.fireEvent.change(chView.getByLabelText("Team discussion rounds"), {
      target: { value: "6" },
    });
    rtl.fireEvent.change(chView.getByLabelText("Team agent run budget"), {
      target: { value: "12" },
    });
    rtl.fireEvent.click(chView.getByRole("button", { name: "Save channel" }));
    await rtl.waitFor(() => expect(chView.getByText("Ch update failed")).toBeTruthy());

    rtl.fireEvent.click(chView.getByRole("button", { name: "Save channel" }));
    await rtl.waitFor(() => expect(chUpdated).toBe("ch_1:general"));
    expect(channelEdits).toEqual([
      { name: "general", settings: { teamMaxBatches: 6, teamMaxRuns: 12 } },
    ]);

    rtl.fireEvent.click(chView.getByRole("button", { name: "Archive channel" }));
    await rtl.waitFor(() => expect(chArchived).toBe("ch_1"));
    chClosed = false;
    rtl.fireEvent.keyDown(chView.getByRole("dialog"), { key: "Escape" });
    expect(chClosed).toBe(true);
    let archivedErr = false;
    chView.rerender(
      <ChannelDialog
        open={true}
        mode="edit"
        channel={sampleChannels[0]}
        onOpenChange={(open) => {
          if (!open) chClosed = true;
        }}
        onUpdate={async () => {}}
        onArchive={async () => {
          archivedErr = true;
          throw new Error("Archive ch err");
        }}
      />,
    );
    rtl.fireEvent.click(chView.getByRole("button", { name: "Archive channel" }));
    await rtl.waitFor(() => expect(chView.getByText("Archive ch err")).toBeTruthy());
    expect(archivedErr).toBe(true);
    chClosed = false;
    rtl.fireEvent.click(chView.getByRole("button", { name: "Cancel" }));
    expect(chClosed).toBe(true);
    chView.unmount();

    let thrCreated: { title: string; body?: string } | null = null;
    let thrClosed = false;
    let thrUpdated = "";
    let thrArchived = "";
    const thrView = rtl.render(
      <ThreadDialog
        open={true}
        mode="create"
        onOpenChange={(open) => {
          if (!open) thrClosed = true;
        }}
        onCreate={async (data) => {
          if (!thrCreated) {
            thrCreated = { title: "err" };
            throw new Error("Thread create failed");
          }
          thrCreated = data;
        }}
      />,
    );

    rtl.fireEvent.submit(thrView.getByLabelText("Thread title").closest("form") as HTMLFormElement);
    expect(thrView.getByText("Thread title is required")).toBeTruthy();

    rtl.fireEvent.change(thrView.getByLabelText("Thread title"), { target: { value: "New Post" } });
    rtl.fireEvent.change(thrView.getByLabelText("Initial message"), {
      target: { value: "Initial body" },
    });
    rtl.fireEvent.click(thrView.getByRole("button", { name: "Create post" }));
    await rtl.waitFor(() => expect(thrView.getByText("Thread create failed")).toBeTruthy());

    rtl.fireEvent.click(thrView.getByRole("button", { name: "Create post" }));
    await rtl.waitFor(() =>
      expect(thrCreated).toEqual({ title: "New Post", body: "Initial body" }),
    );
    thrClosed = false;
    rtl.fireEvent.keyDown(thrView.getByRole("dialog"), { key: "Escape" });
    expect(thrClosed).toBe(true);

    thrView.rerender(
      <ThreadDialog
        open={true}
        mode="edit"
        thread={sampleThread}
        onOpenChange={() => {}}
        onUpdate={async (id, patch) => {
          thrUpdated = `${id}:${patch.title ?? ""}`;
        }}
        onArchive={async () => {
          thrArchived = "err";
          throw new Error("Archive thr err");
        }}
      />,
    );
    rtl.fireEvent.change(thrView.getByLabelText("Thread title"), { target: { value: "Edited T" } });
    rtl.fireEvent.click(thrView.getByRole("button", { name: "Save post" }));
    await rtl.waitFor(() => expect(thrUpdated).toBe("thr_1:Edited T"));
    rtl.fireEvent.click(thrView.getByRole("button", { name: "Archive post" }));
    await rtl.waitFor(() => expect(thrView.getByText("Archive thr err")).toBeTruthy(), {
      timeout: 3000,
    });
    expect(thrArchived).toBe("err");
  });

  test("mobile Posts toggle leaves project navigation available without closing the drawer", async () => {
    const { SidebarProjectTree } = await import("../src/components/shell/SidebarProjectTree.tsx");
    const noop = () => {};
    const events: string[] = [];
    const { getByRole, queryByText } = rtl.render(
      <SidebarProjectTree
        mobileMode
        projects={[sampleProject]}
        activeProject={sampleProject}
        projectId={sampleProject.id}
        channels={sampleChannels}
        activeChannel={sampleChannels[1]}
        channelId={sampleThread.channelId}
        threads={[sampleThread]}
        threadId={sampleThread.id}
        agents={[]}
        boundAgentIds={new Set()}
        activeViewId="chat"
        projectViews={[
          {
            id: "notes",
            pluginId: "notes",
            label: "Notes",
            group: "primary",
            order: 20,
            component: () => null,
          },
        ]}
        badges={{}}
        onSelectProject={(id) => events.push(id)}
        onSelectChannel={noop}
        onSelectThread={noop}
        onSetActiveView={(id) => events.push(id)}
        onOpenProjectCreate={noop}
        onOpenProjectEdit={noop}
        onOpenChannelCreate={noop}
        onOpenThreadCreate={noop}
        onUpdateChannel={async () => {}}
        onArchiveChannel={async () => {}}
        onAfterNavigate={() => events.push("close")}
      />,
    );
    rtl.fireEvent.click(getByRole("button", { name: "Posts" }));
    expect(queryByText(sampleThread.title)).toBeNull();
    expect(events).toEqual([]);
    rtl.fireEvent.click(getByRole("button", { name: "Notes" }));
    rtl.fireEvent.click(getByRole("button", { name: sampleProject.name }));
    expect(events).toEqual(["notes", "close", sampleProject.id, "close"]);
  });

  test("SidebarPanels wires dialogs, channel switching, forum threads, agents, members, and triggers", async () => {
    const { SidebarPanels } = await import("../src/components/SidebarPanels.tsx");
    const { useAuthStore } = await import("../src/stores/authStore.ts");
    const { useChatStore } = await import("../src/stores/chatStore.ts");
    const { useNavStore } = await import("../src/stores/navStore.ts");
    const { useSlotStore } = await import("../src/stores/slotStore.ts");
    const { useStreamStore } = await import("../src/stores/streamStore.ts");

    useChatStore.getState().setUnreadDivider("usr_1:channel:ch_2", "msg_unread");
    useStreamStore
      .getState()
      .applyEvent(
        "run.started",
        { runId: "run_bg", agentId: "ag_1" },
        { conversationType: "channel", conversationId: "ch_2" },
      );

    useSlotStore.getState().register("nav.projectViews", {
      id: "notifications-view",
      pluginId: "notifications",
      label: "Notifications",
      badgeKey: "notifications.unread",
      component: () => null,
    });
    useSlotStore.getState().setBadge("notifications.unread", 7);

    const calls: string[] = [];
    const bodies = new Map<string, unknown>();
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const path = new URL(
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
        "http://localhost",
      ).pathname;
      const method = init?.method ?? "GET";
      calls.push(`${method} ${path}`);
      if (typeof init?.body === "string") bodies.set(`${method} ${path}`, JSON.parse(init.body));

      if (path.endsWith("/orgs") && method === "GET") {
        return Response.json([
          { id: "org_1", name: "Org One", createdAt: 1, updatedAt: 1 },
          { id: "org_2", name: "Org Two", createdAt: 2, updatedAt: 2 },
        ]);
      }
      if (path.endsWith("/projects") && method === "GET") return Response.json([sampleProject]);
      if (path.endsWith("/projects") && method === "POST") {
        const body = JSON.parse(String(init?.body));
        return Response.json({ ...sampleProject, id: "prj_new", name: body.name }, { status: 201 });
      }
      if (path.endsWith("/projects/prj_1") && method === "PATCH") {
        return Response.json({ ...sampleProject, name: "Renamed" });
      }
      if (path.endsWith("/projects/prj_1") && method === "DELETE") {
        return new Response(null, { status: 204 });
      }
      if (path.endsWith("/workspaces") && method === "GET") {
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
      if (path.endsWith("/workspaces") && method === "POST") {
        return Response.json(
          {
            id: "ws_new",
            orgId: "org_1",
            type: "local",
            name: "New WS",
            path: "/tmp",
            config: {},
            createdBy: "usr_1",
            createdAt: 1,
            updatedAt: 1,
          },
          { status: 201 },
        );
      }
      if (path.endsWith("/channels") && method === "GET") return Response.json(sampleChannels);
      if (path.endsWith("/channels") && method === "POST") {
        const body = JSON.parse(String(init?.body));
        return Response.json(
          { ...sampleChannels[0], id: "ch_new", name: body.name, type: body.type },
          { status: 201 },
        );
      }
      if (path.endsWith("/channels/ch_1") && method === "PATCH") {
        return Response.json({ ...sampleChannels[0], name: "general-2" });
      }
      if (path.endsWith("/channels/ch_1") && method === "DELETE") {
        return new Response(null, { status: 204 });
      }
      if (path.endsWith("/threads") && method === "GET") return Response.json([sampleThread]);
      if (path.endsWith("/threads") && method === "POST") {
        return Response.json(
          { ...sampleThread, id: "thr_new", title: "Modal Post" },
          { status: 201 },
        );
      }
      if (path.endsWith("/agents") && method === "GET") {
        return Response.json([
          {
            id: "ag_1",
            orgId: "org_1",
            kind: "fake",
            name: "Bot1",
            handle: "bot1",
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
      if (path.endsWith("/agents") && method === "POST") {
        return Response.json(
          {
            id: "ag_2",
            orgId: "org_1",
            kind: "fake",
            name: "Bot2",
            handle: "bot2",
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
          { status: 201 },
        );
      }
      if (path.endsWith("/runtimes")) return Response.json([{ kind: "fake", displayName: "Fake" }]);
      if (path.endsWith("/members") && method === "GET") {
        return Response.json(
          calls.some((c) => c.startsWith("PUT "))
            ? [
                {
                  agent: {
                    id: "ag_1",
                    orgId: "org_1",
                    kind: "fake",
                    name: "Bot1",
                    handle: "bot1",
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
              ]
            : [],
        );
      }
      if (path.endsWith("/members") && method === "PUT") return Response.json({ ok: true });
      return Response.json([]);
    }) as typeof fetch;

    let accountSettingsOpened = false;
    let agentsOpened = false;
    let inspectedId = "";
    let afterNavCalls = 0;

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { getByText, queryByText, getByRole, getByLabelText, getAllByRole, rerender } =
      rtl.render(
        <QueryClientProvider client={qc}>
          <SidebarPanels
            onOpenAccountSettings={() => {
              accountSettingsOpened = true;
            }}
            onOpenAgents={() => {
              agentsOpened = true;
            }}
            onInspectAgent={(id) => {
              inspectedId = id;
            }}
            onAfterNavigate={() => {
              afterNavCalls += 1;
            }}
          />
        </QueryClientProvider>,
      );

    await rtl.waitFor(() => expect(getByRole("button", { name: "# general" })).toBeTruthy(), {
      timeout: 3000,
    });

    // Unread badge wired from chatStore + streamStore for unselected channel ch_2
    expect(getByRole("button", { name: "Forum: rfcs" }).textContent).toContain("2");
    useChatStore.getState().reset();
    useStreamStore.getState().reset();

    // Footer Account settings & Agents sidebar triggers
    rtl.fireEvent.click(getByRole("button", { name: "Account settings" }));
    expect(accountSettingsOpened).toBe(true);
    rtl.fireEvent.click(getByRole("button", { name: "Manage agents" }));
    expect(agentsOpened).toBe(true);
    rtl.fireEvent.click(getByRole("button", { name: "Bot1" }));
    expect(inspectedId).toBe("ag_1");

    // Plugin view button (external ungrouped view auto-expanded in Tools)
    rtl.fireEvent.click(getByRole("button", { name: /Notifications/ }));
    expect(useNavStore.getState().activeViewId).toBe("notifications-view");
    rtl.fireEvent.click(getByRole("button", { name: "# general" }));
    expect(useNavStore.getState().activeViewId).toBe("chat");
    expect(afterNavCalls).toBeGreaterThan(0);

    // Inline channel edit & archive
    rtl.fireEvent.click(getAllByRole("button", { name: "Edit channel" })[0] as HTMLElement);
    rtl.fireEvent.change(getByLabelText("Channel name"), { target: { value: "general-2" } });
    rtl.fireEvent.click(getByRole("button", { name: "Save channel" }));
    await rtl.waitFor(() =>
      expect(bodies.get("PATCH /api/core/channels/ch_1")).toMatchObject({ name: "general-2" }),
    );

    rtl.fireEvent.click(getAllByRole("button", { name: "Archive channel" })[0] as HTMLElement);
    rtl.fireEvent.click(getByRole("button", { name: "Archive" }));
    await rtl.waitFor(() => expect(calls.includes("DELETE /api/core/channels/ch_1")).toBe(true));

    // Channel modal create (with Channel type select)
    rtl.fireEvent.click(getByRole("button", { name: "Create channel" }));
    rtl.fireEvent.change(getAllByRole("textbox", { name: "Channel name" })[0] as HTMLElement, {
      target: { value: "modal-ch" },
    });
    rtl.fireEvent.change(getAllByRole("combobox", { name: "Channel type" }).at(-1) as HTMLElement, {
      target: { value: "forum" },
    });
    rtl.fireEvent.click(getAllByRole("button", { name: "Create channel" }).at(-1) as HTMLElement);
    await rtl.waitFor(() =>
      expect(bodies.get("POST /api/core/projects/prj_1/channels")).toMatchObject({
        name: "modal-ch",
        type: "forum",
      }),
    );

    // Select forum channel -> shows forum posts + ThreadDialog create
    rtl.fireEvent.click(getByRole("button", { name: "Forum: rfcs" }));
    await rtl.waitFor(() => expect(getByText("Initial RFC")).toBeTruthy());
    const posts = getByRole("button", { name: "Posts" });
    expect(posts.getAttribute("aria-expanded")).toBe("true");
    rtl.fireEvent.click(posts);
    expect(posts.getAttribute("aria-expanded")).toBe("false");
    expect(queryByText("Initial RFC")).toBeNull();
    rtl.fireEvent.click(posts);
    rtl.fireEvent.click(getByText("Initial RFC"));
    expect(useNavStore.getState().threadId).toBe("thr_1");

    rtl.fireEvent.click(posts);
    expect(posts.getAttribute("aria-expanded")).toBe("false");
    expect(useNavStore.getState().threadId).toBe("thr_1");
    rtl.fireEvent.click(getByRole("button", { name: "New post" }));
    rtl.fireEvent.change(getByLabelText("Thread title"), { target: { value: "Modal Post" } });
    rtl.fireEvent.click(getByRole("button", { name: "Create post" }));
    await rtl.waitFor(() => expect(useNavStore.getState().threadId).toBe("thr_new"));

    // Edit project dialog + Delete project
    rtl.fireEvent.click(getByRole("button", { name: "Project settings" }));
    rtl.fireEvent.change(getByLabelText("Project name"), { target: { value: "Renamed" } });
    rtl.fireEvent.click(getByRole("button", { name: "Save project" }));
    await rtl.waitFor(() =>
      expect(bodies.get("PATCH /api/core/projects/prj_1")).toMatchObject({ name: "Renamed" }),
    );

    rtl.fireEvent.click(getByRole("button", { name: "Project settings" }));
    rtl.fireEvent.click(getByRole("button", { name: "Delete project" }));
    rtl.fireEvent.click(getByRole("button", { name: "Confirm delete" }));
    await rtl.waitFor(() => expect(calls.includes("DELETE /api/core/projects/prj_1")).toBe(true));

    rerender(
      <QueryClientProvider client={qc}>
        <SidebarPanels externalProjectCreateOpen={true} />
      </QueryClientProvider>,
    );
    rtl.fireEvent.change(getByLabelText("Project name"), { target: { value: "Modal Prj" } });
    rtl.fireEvent.click(getByRole("button", { name: "Create project" }));
    await rtl.waitFor(() =>
      expect(calls.includes("POST /api/core/orgs/org_1/projects")).toBe(true),
    );
    rerender(
      <QueryClientProvider client={qc}>
        <SidebarPanels externalProjectCreateOpen={false} />
      </QueryClientProvider>,
    );

    await rtl.waitFor(() => expect(getByLabelText("Organization")).toBeTruthy(), { timeout: 3000 });
    rtl.fireEvent.change(getByLabelText("Organization"), { target: { value: "org_2" } });
    expect(useAuthStore.getState().orgId).toBe("org_2");
  }, 15_000);
});
