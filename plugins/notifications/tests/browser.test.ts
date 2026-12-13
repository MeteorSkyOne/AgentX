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

  test("P1 #1: registerNotificationsWebPlugin subscribes to global host events, deduplicates, suppresses, resets on session change, and disposes cleanly", async () => {
    const { registerNotificationsWebPlugin } = await import("../src/web/index.ts");
    const fake = makeFakeNotification("granted");
    const inactiveDoc = { hidden: true, hasFocus: () => false };

    let slotRegistered = false;
    const eventListeners = new Set<(event: { type: string; payload: unknown }) => void>();
    const resetListeners = new Set<() => void>();

    const dispose = registerNotificationsWebPlugin(
      {
        registerSlot() {
          slotRegistered = true;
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
    expect(eventListeners.size).toBe(1);
    expect(resetListeners.size).toBe(1);

    const emit = (type: string, payload: unknown) => {
      for (const l of eventListeners) l({ type, payload });
    };

    // 1. Agent reply fires browser Notification once; duplicate event is deduplicated
    emit("message.created", {
      message: {
        id: "msg_live_1",
        senderType: "agent",
        body: "Live background reply",
        metadata: {},
      },
    });
    emit("message.created", {
      message: {
        id: "msg_live_1",
        senderType: "agent",
        body: "Live background reply",
        metadata: {},
      },
    });
    expect(fake.created.length).toBe(1);
    expect(fake.created[0]?.options?.tag).toBe("agentx:msg_live_1");

    // 2. Suppressed user trigger suppresses reply without replyMetadata; Team discussion suppressed
    emit("message.created", {
      message: {
        id: "msg_user_quiet",
        senderType: "user",
        body: "Quiet prompt",
        metadata: { suppressNotifications: true },
      },
    });
    emit("message.created", {
      message: {
        id: "msg_reply_quiet",
        senderType: "agent",
        body: "Quiet reply",
        replyToId: "msg_user_quiet",
        metadata: {},
      },
    });
    emit("message.created", {
      message: {
        id: "msg_team_disc",
        senderType: "agent",
        body: "Internal handoff",
        metadata: { team: { sessionId: "t1", phase: "discussion" } },
      },
    });
    expect(fake.created.length).toBe(1);

    // 3. Input request fires browser Notification once and deduplicates on replay
    emit("run.input_request", { questionId: "irq_live_1", question: "Allow bash?" });
    emit("run.input_request", { questionId: "irq_live_1", question: "Allow bash?" });
    expect(fake.created.length).toBe(2);
    expect(fake.created[1]?.options?.tag).toBe("agentx:input:irq_live_1");
    expect(fake.created[1]?.options?.body).toBe("Allow bash?");

    // 4. Session reset clears dedupe cache cleanly (e.g. account switch / logout)
    for (const r of resetListeners) r();
    emit("run.input_request", { questionId: "irq_live_1", question: "Allow bash?" });
    expect(fake.created.length).toBe(3);

    // 5. Disposer unregisters slot & all listeners
    await dispose();
    expect(slotRegistered).toBe(false);
    expect(eventListeners.size).toBe(0);
    expect(resetListeners.size).toBe(0);
    emit("message.created", {
      message: { id: "msg_after_dispose", senderType: "agent", body: "Nope", metadata: {} },
    });
    expect(fake.created.length).toBe(3);
  });
});
