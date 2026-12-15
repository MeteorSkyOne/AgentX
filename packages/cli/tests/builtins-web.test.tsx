import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import { installDomTestEnvironment } from "../../web-core/tests/setup-dom.ts";

installDomTestEnvironment();

let webCore: typeof import("@agentx/web-core");
let builtinsWeb: typeof import("../web/builtinsWeb.ts");

beforeAll(async () => {
  webCore = await import("@agentx/web-core");
  builtinsWeb = await import("../web/builtinsWeb.ts");
});

describe("@agentx/cli builtinsWeb", () => {
  afterEach(() => {
    webCore.useSlotStore.getState().clear();
  });

  test("registers all expected UI slots including settings.sections for notifications, mcp-bridge, and system-ops", async () => {
    const host: import("@agentx/web-core").WebPluginHost = {
      registerSlot: (slotId, entry) => webCore.useSlotStore.getState().register(slotId, entry),
      onEvent: (listener) => webCore.subscribeWebKernelEvent(listener),
      onSessionReset: (listener) => webCore.subscribeWebSessionReset(listener),
    };

    const disposers = builtinsWeb.getBuiltinWebPlugins().map((register) => register(host));
    try {
      const store = webCore.useSlotStore.getState();

      expect(store.getSlot("nav.projectViews").map((s) => s.id)).toEqual([
        "metrics",
        "scheduled-tasks",
        "roadmap",
        "workspace-files",
        "terminal",
        "notifications",
        "diagrams",
        "example-notes",
        "mcp-bridge",
      ]);

      expect(store.getSlot("settings.sections").map((s) => ({ id: s.id, label: s.label }))).toEqual(
        [
          { id: "notifications", label: "Notifications" },
          { id: "mcp-bridge", label: "MCP & Tools" },
          { id: "system-ops", label: "System & Updates" },
        ],
      );

      expect(store.getSlot("markdown.codeBlocks").map((s) => s.id)).toEqual([
        "mermaid",
        "mmd",
        "d2",
      ]);
      expect(store.getSlot("shell.bottomDocks").map((s) => s.id)).toEqual(["terminal"]);
      expect(store.getSlot("shell.overlays").map((s) => s.id)).toEqual(["workspace-files"]);

      const notifSlot = store.getSlot("nav.projectViews").find((s) => s.id === "notifications");
      expect(notifSlot?.badgeKey).toBe("notifications.unread");
    } finally {
      for (const dispose of disposers) {
        await dispose();
      }
    }

    expect(webCore.useSlotStore.getState().getSlot("settings.sections")).toEqual([]);
    expect(webCore.useSlotStore.getState().getSlot("nav.projectViews")).toEqual([]);
  });

  test("forwards plugin.custom notification.created events, updates notifications.unread badge, and resets on session reset", async () => {
    const createdNotifications: Array<{ title: string; body?: string; tag?: string }> = [];
    const origNotification = globalThis.Notification;
    const origHiddenDesc = Object.getOwnPropertyDescriptor(document, "hidden");

    class MockNotification {
      static permission: NotificationPermission = "granted";
      static requestPermission = async (): Promise<NotificationPermission> => "granted";
      onclick: (() => void) | null = null;
      constructor(title: string, options?: NotificationOptions) {
        createdNotifications.push({
          title,
          body: options?.body,
          tag: options?.tag,
        });
      }
    }

    Object.defineProperty(globalThis, "Notification", {
      value: MockNotification,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(document, "hidden", {
      value: true,
      configurable: true,
    });

    const host: import("@agentx/web-core").WebPluginHost = {
      registerSlot: (slotId, entry) => webCore.useSlotStore.getState().register(slotId, entry),
      onEvent: (listener) => webCore.subscribeWebKernelEvent(listener),
      onSessionReset: (listener) => webCore.subscribeWebSessionReset(listener),
    };

    const disposers = builtinsWeb.getBuiltinWebPlugins().map((register) => register(host));
    try {
      webCore.emitWebKernelEvent({
        type: "plugin.custom",
        payload: {
          pluginId: "notifications",
          name: "notification.created",
          orgId: "org_1",
          data: {
            id: "ntf_1",
            eventType: "agent.message.created",
            title: "Agent Alpha",
            body: "Build passed",
            messageId: "msg_1",
          },
        },
      });

      expect(webCore.useSlotStore.getState().badges["notifications.unread"]).toBe(1);

      // Wait for lazy-loaded browser notification controller to fire
      await new Promise((r) => setTimeout(r, 30));
      expect(createdNotifications).toEqual([
        {
          title: "Agent Alpha",
          body: "Build passed",
          tag: "agentx:msg_1",
        },
      ]);

      // Session reset clears unread badge
      webCore.emitWebSessionReset();
      expect(webCore.useSlotStore.getState().badges["notifications.unread"]).toBeUndefined();
    } finally {
      for (const dispose of disposers) {
        await dispose();
      }
      if (origNotification) {
        Object.defineProperty(globalThis, "Notification", {
          value: origNotification,
          configurable: true,
          writable: true,
        });
      }
      if (origHiddenDesc) {
        Object.defineProperty(document, "hidden", origHiddenDesc);
      }
    }
  });
});
