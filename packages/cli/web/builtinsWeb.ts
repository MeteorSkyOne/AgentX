import type { Disposer } from "@agentx/plugin-sdk";
import { registerTerminalWebPlugin } from "@agentx/plugin-terminal/web";
import { registerWorkspaceFilesWebPlugin } from "@agentx/plugin-workspace-files/web";
import type { UiSlotId } from "@agentx/protocol";
import {
  type UiSlotEntry,
  useSlotStore,
  type WebKernelEvent,
  type WebPluginHost,
  type WebPluginRegistrar,
} from "@agentx/web-core";
import {
  LazyDiagramCodeBlock,
  LazyDiagramsView,
  LazyMcpBridgeView,
  LazyMetricsView,
  LazyNotesView,
  LazyNotificationsView,
  LazyRoadmapView,
  LazyScheduledTasksView,
  LazySystemOpsView,
} from "./builtinsLazyViews.ts";

const NOTIFICATIONS_PLUGIN_ID = "notifications";
const NOTIFICATION_CREATED_EVENT = "notification.created";
const NOTIFICATIONS_BADGE_KEY = "notifications.unread";

function registerEntry(host: WebPluginHost, slotId: UiSlotId, entry: UiSlotEntry): Disposer {
  return host.registerSlot(slotId, entry);
}

function isNotificationCreatedEvent(event: WebKernelEvent): boolean {
  if (event.type !== "plugin.custom" || !event.payload || typeof event.payload !== "object") {
    return false;
  }
  const rec = event.payload as Record<string, unknown>;
  return rec.pluginId === NOTIFICATIONS_PLUGIN_ID && rec.name === NOTIFICATION_CREATED_EVENT;
}

const registerLazyRoadmap: WebPluginRegistrar = (host) =>
  registerEntry(host, "nav.projectViews", {
    id: "roadmap",
    pluginId: "roadmap",
    label: "Roadmap",
    icon: "Map",
    group: "primary",
    order: 20,
    component: LazyRoadmapView,
  });

const registerLazyScheduledTasks: WebPluginRegistrar = (host) =>
  registerEntry(host, "nav.projectViews", {
    id: "scheduled-tasks",
    pluginId: "scheduled-tasks",
    label: "Tasks",
    icon: "CalendarClock",
    group: "primary",
    order: 15,
    component: LazyScheduledTasksView,
  });

const registerLazyMetrics: WebPluginRegistrar = (host) =>
  registerEntry(host, "nav.projectViews", {
    id: "metrics",
    pluginId: "metrics",
    label: "Metrics",
    icon: "BarChart3",
    group: "primary",
    order: 5,
    component: LazyMetricsView,
  });

const registerLazyNotifications: WebPluginRegistrar = (host) => {
  const disposeNav = registerEntry(host, "nav.projectViews", {
    id: "notifications",
    pluginId: NOTIFICATIONS_PLUGIN_ID,
    label: "Notifications",
    icon: "Bell",
    group: "admin",
    badgeKey: NOTIFICATIONS_BADGE_KEY,
    order: 40,
    props: { sidebarHidden: true },
    component: LazyNotificationsView,
  });
  const disposeSettings = registerEntry(host, "settings.sections", {
    id: "notifications",
    pluginId: NOTIFICATIONS_PLUGIN_ID,
    label: "Notifications",
    icon: "Bell",
    order: 20,
    component: LazyNotificationsView,
  });

  let disposed = false;
  let controllerPromise: Promise<{
    handleEvent: (event: WebKernelEvent) => boolean;
    reset: () => void;
  }> | null = null;
  const ensureController = () => {
    if (!controllerPromise) {
      controllerPromise = import("@agentx/plugin-notifications/web").then((m) =>
        m.createBrowserNotificationController(),
      );
    }
    return controllerPromise;
  };

  const disposeEvent = host.onEvent?.((event) => {
    if (isNotificationCreatedEvent(event)) {
      const current = useSlotStore.getState().badges[NOTIFICATIONS_BADGE_KEY];
      const next = typeof current === "number" ? current + 1 : 1;
      useSlotStore.getState().setBadge(NOTIFICATIONS_BADGE_KEY, next);
      void ensureController().then((c) => {
        if (!disposed) c.handleEvent(event);
      });
    } else if (event.type === "message.created" || event.type === "run.input_request") {
      void ensureController().then((c) => {
        if (!disposed) c.handleEvent(event);
      });
    }
  });

  const disposeReset = host.onSessionReset?.(() => {
    useSlotStore.getState().setBadge(NOTIFICATIONS_BADGE_KEY, undefined);
    if (controllerPromise) {
      void controllerPromise.then((c) => c.reset());
    }
  });

  return () => {
    disposed = true;
    void disposeReset?.();
    void disposeEvent?.();
    if (controllerPromise) {
      void controllerPromise.then((c) => c.reset());
    }
    useSlotStore.getState().setBadge(NOTIFICATIONS_BADGE_KEY, undefined);
    void disposeSettings();
    void disposeNav();
  };
};

const registerLazyDiagrams: WebPluginRegistrar = (host) => {
  const disposers = [
    registerEntry(host, "nav.projectViews", {
      id: "diagrams",
      pluginId: "diagrams",
      label: "Diagrams",
      icon: "Workflow",
      group: "tools",
      order: 50,
      component: LazyDiagramsView,
    }),
    registerEntry(host, "markdown.codeBlocks", {
      id: "mermaid",
      pluginId: "diagrams",
      label: "Mermaid Diagram",
      order: 10,
      component: LazyDiagramCodeBlock,
    }),
    registerEntry(host, "markdown.codeBlocks", {
      id: "mmd",
      pluginId: "diagrams",
      label: "Mermaid Diagram (mmd)",
      order: 15,
      component: LazyDiagramCodeBlock,
    }),
    registerEntry(host, "markdown.codeBlocks", {
      id: "d2",
      pluginId: "diagrams",
      label: "D2 Diagram",
      order: 20,
      component: LazyDiagramCodeBlock,
    }),
  ];
  const disposeReset = host.onSessionReset?.(() => {
    void import("@agentx/plugin-diagrams/web").then((m) => {
      m.clearDiagramCodeBlockCache();
      m.resetDiagramsWebState();
    });
  });
  return () => {
    void disposeReset?.();
    for (const dispose of disposers.reverse()) {
      void dispose();
    }
  };
};

const registerLazyMcpBridge: WebPluginRegistrar = (host) => {
  const disposeNav = registerEntry(host, "nav.projectViews", {
    id: "mcp-bridge",
    pluginId: "mcp-bridge",
    label: "MCP",
    icon: "Plug",
    group: "admin",
    order: 60,
    props: { sidebarHidden: true },
    component: LazyMcpBridgeView,
  });
  const disposeSettings = registerEntry(host, "settings.sections", {
    id: "mcp-bridge",
    pluginId: "mcp-bridge",
    label: "MCP & Tools",
    icon: "Plug",
    order: 30,
    component: LazyMcpBridgeView,
  });
  return () => {
    void disposeSettings();
    void disposeNav();
  };
};

const registerLazyNotes: WebPluginRegistrar = (host) =>
  registerEntry(host, "nav.projectViews", {
    id: "example-notes",
    pluginId: "@agentx/plugin-example-notes",
    label: "Notes",
    icon: "StickyNote",
    group: "tools",
    order: 55,
    component: LazyNotesView,
  });

const registerLazySystemOps: WebPluginRegistrar = (host) =>
  registerEntry(host, "settings.sections", {
    id: "system-ops",
    pluginId: "@agentx/plugin-system-ops",
    label: "System & Updates",
    icon: "Server",
    group: "admin",
    order: 50,
    component: LazySystemOpsView,
  });

const registerLazyWorkspaceFiles: WebPluginRegistrar = (host) =>
  registerWorkspaceFilesWebPlugin({
    registerSlot: (slotId, entry) => registerEntry(host, slotId, entry),
  });

const registerLazyTerminal: WebPluginRegistrar = (host) =>
  registerTerminalWebPlugin({
    registerSlot: (slotId, entry) => registerEntry(host, slotId, entry),
  });

export function getBuiltinWebPlugins(): WebPluginRegistrar[] {
  return [
    registerLazyRoadmap,
    registerLazyScheduledTasks,
    registerLazyMetrics,
    registerLazyNotifications,
    registerLazyDiagrams,
    registerLazyMcpBridge,
    registerLazyWorkspaceFiles,
    registerLazyTerminal,
    registerLazyNotes,
    registerLazySystemOps,
  ];
}
