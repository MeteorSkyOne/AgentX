import { describe, expect, test } from "bun:test";
import {
  browserNotificationPermission,
  isPageInactive,
  requestBrowserNotificationPermission,
  shouldShowBrowserInputRequestNotification,
  shouldShowBrowserMessageNotification,
  showAgentInputRequestBrowserNotification,
  showAgentMessageBrowserNotification,
} from "../src/web/browser.ts";

function makeFakeNotification(permission: NotificationPermission) {
  const created: Array<{
    title: string;
    options?: NotificationOptions;
    instance: FakeNotification;
  }> = [];
  let requestCalls = 0;

  class FakeNotification {
    static permission: NotificationPermission = permission;
    static async requestPermission(): Promise<NotificationPermission> {
      requestCalls += 1;
      FakeNotification.permission = "granted";
      return "granted";
    }

    onclick: (() => void) | null = null;
    constructor(title: string, options?: NotificationOptions) {
      created.push({ title, options, instance: this });
    }
  }

  return {
    Api: FakeNotification as unknown as typeof Notification,
    created,
    getRequestCalls: () => requestCalls,
  };
}

describe("@agentx/plugin-notifications browser helpers (TDD)", () => {
  test("respects permission, page inactivity, senderType, team discussion, and suppressNotifications", async () => {
    expect(browserNotificationPermission({})).toBe("unsupported");
    expect(await requestBrowserNotificationPermission({})).toBe("unsupported");

    const fake = makeFakeNotification("default");
    expect(browserNotificationPermission({ Notification: fake.Api })).toBe("default");
    expect(await requestBrowserNotificationPermission({ Notification: fake.Api })).toBe("granted");
    expect(fake.getRequestCalls()).toBe(1);

    const activeDoc = { hidden: false, hasFocus: () => true };
    const inactiveDoc = { hidden: true, hasFocus: () => false };
    expect(isPageInactive({ document: activeDoc })).toBe(false);
    expect(isPageInactive({ document: inactiveDoc })).toBe(true);

    // Active tab suppresses browser popup
    expect(
      shouldShowBrowserMessageNotification(
        { senderType: "agent", metadata: {} },
        { Notification: fake.Api, document: activeDoc },
      ),
    ).toBe(false);

    // User messages, suppressed messages (v2 & v1), and Team discussion turns never notify
    expect(
      shouldShowBrowserMessageNotification(
        { senderType: "user", metadata: {} },
        { Notification: fake.Api, document: inactiveDoc },
      ),
    ).toBe(false);
    expect(
      shouldShowBrowserMessageNotification(
        { senderType: "agent", metadata: { suppressNotifications: true } },
        { Notification: fake.Api, document: inactiveDoc },
      ),
    ).toBe(false);
    expect(
      shouldShowBrowserMessageNotification(
        { senderType: "agent", metadata: { suppress_notifications: true } },
        { Notification: fake.Api, document: inactiveDoc },
      ),
    ).toBe(false);
    expect(
      shouldShowBrowserMessageNotification(
        {
          senderType: "agent",
          metadata: { team: { sessionId: "tms_1", phase: "discussion" } },
        },
        { Notification: fake.Api, document: inactiveDoc },
      ),
    ).toBe(false);

    // Team summary & regular agent reply DO notify with deduplicated tag and focus handler
    let focused = false;
    const okMsg = showAgentMessageBrowserNotification(
      {
        id: "msg_42",
        senderType: "agent",
        body: "Summary ready",
        metadata: { team: { sessionId: "tms_1", phase: "summary" } },
      },
      "Neon",
      {
        Notification: fake.Api,
        document: inactiveDoc,
        window: {
          focus: () => {
            focused = true;
          },
        },
      },
    );
    expect(okMsg).toBe(true);
    expect(fake.created.length).toBe(1);
    expect(fake.created[0]?.title).toBe("Neon");
    expect(fake.created[0]?.options?.tag).toBe("agentx:msg_42");
    fake.created[0]?.instance.onclick?.();
    expect(focused).toBe(true);

    expect(
      shouldShowBrowserInputRequestNotification({ Notification: fake.Api, document: inactiveDoc }),
    ).toBe(true);
    const okInput = showAgentInputRequestBrowserNotification(
      { questionId: "irq_9", question: "Approve command?" },
      "Coder",
      { Notification: fake.Api, document: inactiveDoc },
    );
    expect(okInput).toBe(true);
    expect(fake.created[1]?.title).toBe("Coder needs input");
    expect(fake.created[1]?.options?.tag).toBe("agentx:input:irq_9");
  });

  test("P1 #1: registerNotificationsWebPlugin drives browser alerts strictly from authoritative plugin.custom events, ignores raw WS events, deduplicates, resets, and disposes cleanly", async () => {
    const { registerNotificationsWebPluginHeadless: registerNotificationsWebPlugin } = await import(
      "../src/web/register.ts"
    );
    const { NOTIFICATION_CREATED_CUSTOM_EVENT, NOTIFICATIONS_PLUGIN_ID } = await import(
      "../src/schema.ts"
    );
    const fake = makeFakeNotification("granted");
    const inactiveDoc = { hidden: true, hasFocus: () => false };

    let slotRegistered = false;
    const capture: { view?: (props: Record<string, unknown>) => unknown } = {};
    const eventListeners = new Set<(event: { type: string; payload: unknown }) => void>();
    const resetListeners = new Set<() => void>();

    const dispose = registerNotificationsWebPlugin(
      {
        registerSlot(_slotId, entry) {
          slotRegistered = true;
          capture.view = entry.component as (props: Record<string, unknown>) => unknown;
          return () => {
            slotRegistered = false;
          };
        },
        onEvent(listener) {
          eventListeners.add(listener);
          return () => {
            eventListeners.delete(listener);
          };
        },
        onSessionReset(listener) {
          resetListeners.add(listener);
          return () => {
            resetListeners.delete(listener);
          };
        },
      },
      { Notification: fake.Api, document: inactiveDoc },
    );

    expect(slotRegistered).toBe(true);
    expect(capture.view?.({})).toBeNull();
    expect(eventListeners.size).toBe(1);
    expect(resetListeners.size).toBe(1);

    const emit = (type: string, payload: unknown) => {
      for (const l of eventListeners) l({ type, payload });
    };

    // 1. Raw message.created / run.input_request MUST NOT trigger browser Notification directly
    // (prevents silent-trigger leaks after page refresh or missed parent events)
    emit("message.created", {
      message: {
        id: "msg_raw_leak",
        senderType: "agent",
        body: "Reply to unseen silent parent",
        replyToId: "msg_silent_parent_missed",
        metadata: {},
      },
    });
    emit("run.input_request", { questionId: "irq_raw_1", question: "Raw input?" });
    // Foreign plugin.custom events MUST also be ignored
    emit("plugin.custom", {
      pluginId: "other-plugin",
      name: NOTIFICATION_CREATED_CUSTOM_EVENT,
      data: { id: "ntf_x", eventType: "agent.message.created", title: "Other", body: "Nope" },
    });
    expect(fake.created.length).toBe(0);

    // 2. Authoritative server-admitted agent.message.created fires once and deduplicates replay
    const msgEventPayload = {
      pluginId: NOTIFICATIONS_PLUGIN_ID,
      name: NOTIFICATION_CREATED_CUSTOM_EVENT,
      orgId: "org_1",
      data: {
        id: "ntf_1",
        orgId: "org_1",
        dedupeKey: "message:msg_live_1",
        eventType: "agent.message.created",
        title: "Lead Bot",
        body: "Live background reply",
        messageId: "msg_live_1",
        questionId: null,
      },
    };
    emit("plugin.custom", msgEventPayload);
    emit("plugin.custom", msgEventPayload);
    expect(fake.created.length).toBe(1);
    expect(fake.created[0]?.title).toBe("Lead Bot");
    expect(fake.created[0]?.options?.tag).toBe("agentx:msg_live_1");
    expect(fake.created[0]?.options?.body).toBe("Live background reply");

    // 3. Authoritative server-admitted agent.input.request fires once and deduplicates replay
    const inputEventPayload = {
      pluginId: NOTIFICATIONS_PLUGIN_ID,
      name: NOTIFICATION_CREATED_CUSTOM_EVENT,
      orgId: "org_1",
      data: {
        id: "ntf_2",
        orgId: "org_1",
        dedupeKey: "input_request:irq_live_1",
        eventType: "agent.input.request",
        title: "Lead Bot needs input",
        body: "Allow bash?",
        messageId: null,
        questionId: "irq_live_1",
      },
    };
    emit("plugin.custom", inputEventPayload);
    emit("plugin.custom", inputEventPayload);
    expect(fake.created.length).toBe(2);
    expect(fake.created[1]?.title).toBe("Lead Bot needs input");
    expect(fake.created[1]?.options?.tag).toBe("agentx:input:irq_live_1");
    expect(fake.created[1]?.options?.body).toBe("Allow bash?");

    // 4. Session reset clears dedupe cache cleanly (e.g. account switch / logout)
    for (const r of resetListeners) r();
    emit("plugin.custom", inputEventPayload);
    expect(fake.created.length).toBe(3);

    // 5. Disposer unregisters slot & all listeners
    await dispose();
    expect(slotRegistered).toBe(false);
    expect(eventListeners.size).toBe(0);
    expect(resetListeners.size).toBe(0);
    emit("plugin.custom", {
      ...msgEventPayload,
      data: { ...msgEventPayload.data, id: "ntf_after", messageId: "msg_after_dispose" },
    });
    expect(fake.created.length).toBe(3);
  });
});
