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
});
