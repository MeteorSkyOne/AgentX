import { describe, expect, test } from "bun:test";
import type { UiSlotId } from "@agentx/protocol";
import { ensureAgentXSharedRuntime } from "../src/plugins/externalLoader.ts";
import { useSlotStore } from "../src/stores/slotStore.ts";
import {
  emitWebAction,
  emitWebKernelEvent,
  emitWebSessionReset,
  getWebActionListenerCount,
  subscribeWebAction,
  subscribeWebKernelEvent,
  subscribeWebSessionReset,
} from "../src/stores/webEventHub.ts";

const DummyComponent = () => null;

const ALL_11_SLOTS: UiSlotId[] = [
  "nav.projectViews",
  "conversation.headerActions",
  "conversation.rightPanels",
  "composer.actions",
  "composer.banners",
  "message.renderers",
  "markdown.codeBlocks",
  "settings.sections",
  "shell.bottomDocks",
  "shell.overlays",
  "shell.commandPalette",
];

describe("webEventHub UI Action Bus & 11-slot Registry (TDD)", () => {
  test("emitWebAction / subscribeWebAction delivers typed actions, isolates errors, and disposes idempotently", async () => {
    const received: Array<{ type: string; payload: unknown }> = [];
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);

    const offSyncThrow = subscribeWebAction("workspace:openPath", () => {
      throw new Error("sync failure");
    });
    const offAsyncThrow = subscribeWebAction("workspace:openPath", async () => {
      throw new Error("async failure");
    });
    const offValid = subscribeWebAction("workspace:openPath", (payload) => {
      received.push({ type: "workspace:openPath", payload });
    });
    const offTerminal = subscribeWebAction("terminal:open", (payload) => {
      received.push({ type: "terminal:open", payload });
    });
    const offQuote = subscribeWebAction("composer:quoteMessage", (payload) => {
      received.push({ type: "composer:quoteMessage", payload });
    });
    const offPalette = subscribeWebAction("commandPalette:toggle", (payload) => {
      received.push({ type: "commandPalette:toggle", payload });
    });

    try {
      expect(getWebActionListenerCount()).toBe(6);

      emitWebAction("workspace:openPath", {
        workspaceId: "ws_1",
        path: "src/app.ts",
        line: 42,
        column: 3,
      });
      emitWebAction("terminal:open", {
        workspaceId: "ws_1",
        command: "bun test",
        title: "Tests",
      });
      emitWebAction("composer:quoteMessage", {
        messageId: "msg_1",
        author: "Claude",
        excerpt: "Quoted snippet",
      });
      emitWebAction("commandPalette:toggle", { open: true });

      await Bun.sleep(20);

      expect(received).toEqual([
        {
          type: "workspace:openPath",
          payload: { workspaceId: "ws_1", path: "src/app.ts", line: 42, column: 3 },
        },
        {
          type: "terminal:open",
          payload: { workspaceId: "ws_1", command: "bun test", title: "Tests" },
        },
        {
          type: "composer:quoteMessage",
          payload: { messageId: "msg_1", author: "Claude", excerpt: "Quoted snippet" },
        },
        {
          type: "commandPalette:toggle",
          payload: { open: true },
        },
      ]);
      expect(unhandled).toEqual([]);
    } finally {
      offSyncThrow();
      offSyncThrow(); // idempotent double-dispose
      offAsyncThrow();
      offValid();
      offTerminal();
      offQuote();
      offPalette();
      process.off("unhandledRejection", onUnhandled);
    }

    expect(getWebActionListenerCount()).toBe(0);
  });

  test("kernel events and session reset exports remain intact alongside UI actions", () => {
    const events: string[] = [];
    let resets = 0;
    const offEv = subscribeWebKernelEvent((ev) => {
      events.push(ev.type);
    });
    const offReset = subscribeWebSessionReset(() => {
      resets += 1;
    });

    emitWebKernelEvent({ type: "message.created", payload: {} });
    emitWebSessionReset();

    expect(events).toEqual(["message.created"]);
    expect(resets).toBe(1);

    offEv();
    offReset();
  });

  test("useSlotStore supports all 11 slots, rich metadata, and live badges", () => {
    useSlotStore.getState().clear();

    const disposers = ALL_11_SLOTS.map((slotId, index) =>
      useSlotStore.getState().register(slotId, {
        id: `entry-${index}`,
        pluginId: "@agentx/plugin-test",
        label: `Label ${index}`,
        icon: "Terminal",
        group: index % 2 === 0 ? "primary" : "tools",
        order: index,
        shortcut: `Cmd+${index}`,
        badgeKey: `badge-${index}`,
        props: { extra: index },
        component: DummyComponent,
      }),
    );

    for (const [index, slotId] of ALL_11_SLOTS.entries()) {
      const entries = useSlotStore.getState().getSlot(slotId);
      expect(entries).toHaveLength(1);
      expect(entries[0]?.icon).toBe("Terminal");
      expect(entries[0]?.shortcut).toBe(`Cmd+${index}`);
      expect(entries[0]?.badgeKey).toBe(`badge-${index}`);
      expect(entries[0]?.props).toEqual({ extra: index });
    }

    useSlotStore.getState().setBadge("notifications.unread", 5);
    expect(useSlotStore.getState().badges["notifications.unread"]).toBe(5);
    useSlotStore.getState().setBadge("notifications.unread", undefined);
    expect(useSlotStore.getState().badges["notifications.unread"]).toBeUndefined();

    useSlotStore.getState().setInactivePluginIds(["@agentx/plugin-test"]);
    useSlotStore.getState().setInactivePluginIds(["@agentx/plugin-test"]);
    expect(useSlotStore.getState().getSlot("nav.projectViews")).toEqual([]);
    useSlotStore.getState().setInactivePluginIds([]);

    useSlotStore.getState().setBadge("terminal.count", "2");
    useSlotStore.getState().clear();
    expect(useSlotStore.getState().badges).toEqual({});

    for (const dispose of disposers) {
      dispose();
    }
  });

  test("ensureAgentXSharedRuntime exposes webEventHub alongside existing runtime keys", () => {
    const prevWindow = (globalThis as { window?: unknown }).window;
    const fakeWindow: { __AGENTX_SHARED__?: Record<string, unknown> } = {};
    (globalThis as { window?: unknown }).window = fakeWindow;
    try {
      ensureAgentXSharedRuntime();
      const shared = fakeWindow.__AGENTX_SHARED__;
      expect(shared).toBeDefined();
      expect(shared?.React).toBeDefined();
      expect(shared?.useQuery).toBeDefined();
      expect(shared?.useMutation).toBeDefined();
      expect(shared?.useQueryClient).toBeDefined();
      expect(shared?.useSlotStore).toBe(useSlotStore);
      expect(shared?.webEventHub).toBeDefined();
      expect((shared?.webEventHub as Record<string, unknown>)?.emitWebAction).toBe(emitWebAction);
      expect((shared?.webEventHub as Record<string, unknown>)?.subscribeWebAction).toBe(
        subscribeWebAction,
      );
    } finally {
      if (prevWindow === undefined) {
        delete (globalThis as { window?: unknown }).window;
      } else {
        (globalThis as { window?: unknown }).window = prevWindow;
      }
    }
  });
});
