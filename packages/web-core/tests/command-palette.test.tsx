import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import type { Channel, Project, Thread } from "@agentx/protocol";
import { installDomTestEnvironment } from "./setup-dom.ts";

installDomTestEnvironment();

let rtl: typeof import("@testing-library/react/pure");

beforeAll(async () => {
  rtl = await import("@testing-library/react/pure");
});

const projects: Project[] = [
  {
    id: "prj_1",
    orgId: "org_1",
    name: "Alpha Workspace",
    workspaceId: "ws_1",
    createdBy: "usr_1",
    createdAt: 1,
    updatedAt: 1,
  },
  {
    id: "prj_2",
    orgId: "org_1",
    name: "Beta Service",
    workspaceId: "ws_2",
    createdBy: "usr_1",
    createdAt: 1,
    updatedAt: 1,
  },
];

const channels: Channel[] = [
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
];

const threads: Thread[] = [
  {
    id: "thr_1",
    orgId: "org_1",
    projectId: "prj_1",
    channelId: "ch_1",
    title: "Migrate Database Schema",
    createdBy: "usr_1",
    archivedAt: null,
    createdAt: 1,
    updatedAt: 1,
  },
];

describe("CommandPalette (M-FE3 TDD)", () => {
  beforeEach(async () => {
    const { useLayoutStore } = await import("../src/stores/layoutStore.ts");
    const { useNavStore } = await import("../src/stores/navStore.ts");
    const { useSlotStore } = await import("../src/stores/slotStore.ts");

    useLayoutStore.getState().reset();
    useNavStore.getState().reset();
    useSlotStore.getState().clear();
  });

  afterEach(async () => {
    rtl.cleanup();
    const { useLayoutStore } = await import("../src/stores/layoutStore.ts");
    useLayoutStore.getState().reset();
  });

  test("executes projects, channels, threads, views, panels, docks, theme toggle, and shell.commandPalette slots", async () => {
    const { CommandPalette } = await import("../src/components/shell/CommandPalette.tsx");
    const { useLayoutStore } = await import("../src/stores/layoutStore.ts");
    const { useNavStore } = await import("../src/stores/navStore.ts");
    const { useSlotStore } = await import("../src/stores/slotStore.ts");
    const { emitWebAction } = await import("../src/stores/webEventHub.ts");

    let slotQuerySeen = "";
    let slotActionCalled = false;

    useSlotStore.getState().register("nav.projectViews", {
      id: "roadmap",
      pluginId: "roadmap",
      label: "Roadmap",
      component: () => null,
    });
    useSlotStore.getState().register("conversation.rightPanels", {
      id: "rp-info",
      pluginId: "info",
      label: "Info",
      component: () => null,
    });
    useSlotStore.getState().register("shell.bottomDocks", {
      id: "dock-term",
      pluginId: "term",
      label: "Terminal",
      component: () => null,
    });
    useSlotStore.getState().register("shell.commandPalette", {
      id: "files-quick-open",
      pluginId: "workspace-files",
      label: "Open File in Workspace",
      shortcut: "Cmd+P",
      props: {
        onSelect: () => {
          slotActionCalled = true;
        },
      },
      component: (props: Record<string, unknown>) => {
        slotQuerySeen = String(props.query ?? "");
        return <div data-testid="palette-slot-provider">Provider query: {slotQuerySeen}</div>;
      },
    });
    useSlotStore.getState().register("shell.commandPalette", {
      id: "component-only-provider",
      pluginId: "search-provider",
      label: "Component Only Provider",
      component: (props: Record<string, unknown>) => (
        <div data-testid="palette-component-only">Only: {String(props.query ?? "")}</div>
      ),
    });

    let searchTriggered = false;
    let accountSettingsTriggered = false;
    let themeToggleCalls = 0;
    const { getByPlaceholderText, getByText, queryByPlaceholderText, queryByText, getByTestId } =
      rtl.render(
        <CommandPalette
          projects={projects}
          channels={channels}
          threads={threads}
          token="tok_1"
          orgId="org_1"
          projectId="prj_1"
          onOpenProjectSearch={() => {
            searchTriggered = true;
          }}
          onOpenAccountSettings={() => {
            accountSettingsTriggered = true;
          }}
          onToggleTheme={() => {
            themeToggleCalls += 1;
            useLayoutStore.getState().toggleTheme();
          }}
        />,
      );

    expect(queryByPlaceholderText("Type a command or search...")).toBeNull();

    // Open & select project via keyboard
    rtl.act(() => emitWebAction("commandPalette:toggle", { open: true }));
    const input = getByPlaceholderText("Type a command or search...");
    expect(queryByText("Component Only Provider")).toBeNull();
    expect(getByTestId("palette-component-only")).toBeTruthy();
    rtl.fireEvent.change(input, { target: { value: "Beta" } });
    expect(slotQuerySeen).toBe("Beta");
    rtl.fireEvent.keyDown(input, { key: "Enter" });
    expect(useNavStore.getState().projectId).toBe("prj_2");

    // Select channel, thread, plugin view, panel, dock, settings, chat, theme
    const runItem = (label: string) => {
      rtl.act(() => emitWebAction("commandPalette:toggle", { open: true }));
      rtl.fireEvent.click(getByText(label));
    };

    runItem("#general");
    expect(useNavStore.getState().channelId).toBe("ch_1");

    runItem("Migrate Database Schema");
    expect(useNavStore.getState().threadId).toBe("thr_1");

    runItem("Roadmap");
    expect(useNavStore.getState().activeViewId).toBe("roadmap");

    runItem("Open Settings & Plugins");
    expect(useNavStore.getState().activeViewId).toBe("settings");

    runItem("Go to Chat");
    expect(useNavStore.getState().activeViewId).toBe("chat");

    runItem("Open Panel: Info");
    expect(useLayoutStore.getState().rightPanelId).toBe("rp-info");

    runItem("Open Panel: Members & Context");
    expect(useLayoutStore.getState().rightPanelId).toBe("members");

    runItem("Open Panel: Agent Config");
    expect(useLayoutStore.getState().rightPanelId).toBe("agent");

    runItem("Account & Preferences Settings");
    expect(accountSettingsTriggered).toBe(true);

    runItem("Open Dock: Terminal");
    expect(useLayoutStore.getState().bottomDockId).toBe("dock-term");

    runItem("Switch to Light Theme");
    expect(useLayoutStore.getState().theme).toBe("light");
    expect(themeToggleCalls).toBe(1);

    runItem("Open File in Workspace");
    expect(slotActionCalled).toBe(true);

    // Search in Project via keyboard arrows
    rtl.act(() => emitWebAction("commandPalette:toggle", {}));
    const input3 = getByPlaceholderText("Type a command or search...");
    const selected = () =>
      rtl.within(document.body).getByRole("option", { selected: true }).textContent;
    expect(selected()).toContain("Search in Project");
    rtl.fireEvent.keyDown(input3, { key: "ArrowDown" });
    expect(selected()).toContain("Go to Chat");
    rtl.fireEvent.keyDown(input3, { key: "ArrowUp" });
    expect(selected()).toContain("Search in Project");
    rtl.fireEvent.change(input3, { target: { value: "Search in Project" } });
    expect(rtl.within(document.body).getAllByRole("option")).toHaveLength(1);
    rtl.fireEvent.keyDown(input3, { key: "Enter" });
    expect(searchTriggered).toBe(true);
  });

  test("CommandPalette renders empty state when nothing matches and no slot providers", async () => {
    const { CommandPalette } = await import("../src/components/shell/CommandPalette.tsx");
    const { emitWebAction } = await import("../src/stores/webEventHub.ts");

    const { getByPlaceholderText, getByText } = rtl.render(
      <CommandPalette
        projects={[]}
        channels={[]}
        threads={[]}
        token={null}
        orgId={null}
        projectId={null}
        onOpenProjectSearch={() => {}}
      />,
    );

    rtl.act(() => emitWebAction("commandPalette:toggle", { open: true }));
    rtl.fireEvent.change(getByPlaceholderText("Type a command or search..."), {
      target: { value: "zzzz-no-match" },
    });
    expect(getByText("No matching commands")).toBeTruthy();
  });
});
