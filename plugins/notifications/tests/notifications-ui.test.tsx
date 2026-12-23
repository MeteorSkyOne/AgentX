import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import {
  installDomTestEnvironment,
  stubFetch,
} from "../../../packages/web-core/tests/setup-dom.ts";
import {
  NOTIFICATION_CREATED_CUSTOM_EVENT,
  NOTIFICATIONS_PLUGIN_ID,
  type NotificationChannel,
  type NotificationDelivery,
  type NotificationItem,
} from "../src/schema.ts";

installDomTestEnvironment();

let rtl: typeof import("@testing-library/react/pure");
let webCore: typeof import("@agentx/web-core");
let notificationsWeb: typeof import("../src/web/index.ts");

beforeAll(async () => {
  rtl = await import("@testing-library/react/pure");
  webCore = await import("@agentx/web-core");
  notificationsWeb = await import("../src/web/index.ts");
});

function makeItem(overrides: Partial<NotificationItem> = {}): NotificationItem {
  return {
    id: "ntf_1",
    orgId: "org_1",
    dedupeKey: "msg:1",
    eventType: "agent.message.created",
    title: "Claude replied",
    body: "Build passed cleanly",
    conversationType: "channel",
    conversationId: "ch_1",
    projectId: "prj_1",
    agentId: "agt_1",
    messageId: "msg_1",
    runId: "run_1",
    questionId: null,
    createdAt: 1_700_000_000_000,
    read: false,
    readAt: null,
    ...overrides,
  };
}

function makeChannel(overrides: Partial<NotificationChannel> = {}): NotificationChannel {
  return {
    id: "nch_1",
    orgId: "org_1",
    type: "webhook",
    name: "Ops Webhook",
    enabled: true,
    events: ["agent.message.created", "agent.input.request"],
    url: "https://hooks.example.com/agentx",
    secretConfigured: true,
    createdBy: "usr_1",
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    ...overrides,
  };
}

function makeDelivery(overrides: Partial<NotificationDelivery> = {}): NotificationDelivery {
  return {
    id: "ndl_1",
    orgId: "org_1",
    notificationId: "ntf_1",
    channelId: "nch_1",
    channelName: "Ops Webhook",
    dedupeKey: "msg:1",
    eventType: "agent.message.created",
    status: "delivered",
    httpStatus: 204,
    error: "",
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    ...overrides,
  };
}

describe("@agentx/plugin-notifications UI (M-FE6c TDD)", () => {
  const originalFetch = globalThis.fetch;
  const originalNotification = (globalThis as { Notification?: unknown }).Notification;

  afterEach(() => {
    rtl.cleanup();
    globalThis.fetch = originalFetch;
    if (originalNotification === undefined) {
      delete (globalThis as { Notification?: unknown }).Notification;
    } else {
      (globalThis as { Notification?: unknown }).Notification = originalNotification;
    }
    webCore.useSlotStore.getState().clear();
  });

  test("registerNotificationsWebPlugin registers nav.projectViews (with badgeKey) and settings.sections, updates badge, and disposes cleanly", async () => {
    const eventListeners = new Set<(e: { type: string; payload: unknown }) => void>();
    const resetListeners = new Set<() => void>();

    const dispose = notificationsWeb.registerNotificationsWebPlugin({
      registerSlot: (slotId, entry) => webCore.useSlotStore.getState().register(slotId, entry),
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
    });

    const navSlots = webCore.useSlotStore.getState().getSlot("nav.projectViews");
    const settingsSlots = webCore.useSlotStore.getState().getSlot("settings.sections");
    const navEntry = navSlots.find((s) => s.id === "notifications");
    expect(navEntry?.badgeKey).toBe("notifications.unread");
    expect(settingsSlots.some((s) => s.id === "notifications" && s.label === "Notifications")).toBe(
      true,
    );

    // Live custom notification increments unread badge if numeric or initializes to 1
    for (const listener of eventListeners) {
      listener({
        type: "plugin.custom",
        payload: {
          pluginId: NOTIFICATIONS_PLUGIN_ID,
          name: NOTIFICATION_CREATED_CUSTOM_EVENT,
          data: { id: "ntf_live", eventType: "agent.message.created", title: "Hi", body: "Msg" },
        },
      });
    }
    expect(webCore.useSlotStore.getState().badges["notifications.unread"]).toBe(1);

    // Session reset clears unread badge
    for (const listener of resetListeners) listener();
    expect(webCore.useSlotStore.getState().badges["notifications.unread"]).toBeUndefined();

    await dispose();
    expect(webCore.useSlotStore.getState().getSlot("nav.projectViews")).toHaveLength(0);
    expect(webCore.useSlotStore.getState().getSlot("settings.sections")).toHaveLength(0);
  });

  test("NotificationsView renders empty auth prompt when token/orgId missing", () => {
    const { getByTestId } = rtl.render(
      <notificationsWeb.NotificationsView token={null} orgId={null} />,
    );
    expect(getByTestId("notifications-view").textContent).toContain(
      "Select an organization to view notifications.",
    );
  });

  test("NotificationsView manages inbox read/unread, Unread only filter, browser alerts, and badge sync", async () => {
    let items: NotificationItem[] = [
      makeItem({ id: "ntf_1", read: false }),
      makeItem({
        id: "ntf_2",
        eventType: "agent.input.request",
        title: "Agent needs input",
        body: "Approve?",
        read: true,
        readAt: 1_700_000_010_000,
      }),
    ];

    const fakeNotificationApi = {
      permission: "default" as NotificationPermission,
      async requestPermission(): Promise<NotificationPermission> {
        fakeNotificationApi.permission = "granted";
        return "granted";
      },
    };
    (globalThis as { Notification?: unknown }).Notification = fakeNotificationApi;

    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
        "http://localhost",
      );
      const method = (init?.method ?? "GET").toUpperCase();

      if (url.pathname.endsWith("/inbox") && method === "GET") {
        const unreadOnly = url.searchParams.get("unreadOnly") === "true";
        const unreadCount = items.filter((i) => !i.read).length;
        return Response.json({
          items: unreadOnly ? items.filter((i) => !i.read) : items,
          unreadCount,
          totalCount: items.length,
          canManageChannels: false,
        });
      }
      if (url.pathname.endsWith("/read") && method === "POST") {
        const id = url.pathname.split("/").slice(-2, -1)[0] ?? "";
        items = items.map((i) => (i.id === id ? { ...i, read: true, readAt: 100 } : i));
        return Response.json({
          item: items.find((i) => i.id === id),
          unreadCount: items.filter((i) => !i.read).length,
        });
      }
      if (url.pathname.endsWith("/unread") && method === "POST") {
        const id = url.pathname.split("/").slice(-2, -1)[0] ?? "";
        items = items.map((i) => (i.id === id ? { ...i, read: false, readAt: null } : i));
        return Response.json({
          item: items.find((i) => i.id === id),
          unreadCount: items.filter((i) => !i.read).length,
        });
      }
      if (url.pathname.endsWith("/read-all") && method === "POST") {
        items = items.map((i) => ({ ...i, read: true, readAt: 100 }));
        return Response.json({ markedCount: 1, unreadCount: 0 });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const { getByTestId, getByLabelText, getByText } = rtl.render(
      <notificationsWeb.NotificationsView token="tok_1" orgId="org_1" />,
    );

    await rtl.waitFor(() =>
      expect(getByTestId("notifications-unread-count").textContent).toBe("Unread: 1"),
    );
    expect(getByTestId("notifications-total-count").textContent).toBe("Total: 2");
    expect(webCore.useSlotStore.getState().badges["notifications.unread"]).toBe(1);

    // Enable browser notifications
    expect(getByTestId("notifications-browser-permission").textContent).toContain(
      "Permission: default",
    );
    rtl.fireEvent.click(getByText("Enable Browser Alerts"));
    await rtl.waitFor(() =>
      expect(getByTestId("notifications-browser-permission").textContent).toContain(
        "Permission: granted",
      ),
    );

    // Filter unread only
    const unreadOnlyBox = getByLabelText("Unread only") as HTMLInputElement;
    rtl.fireEvent.click(unreadOnlyBox);
    await rtl.waitFor(() => expect(getByTestId("notification-item-ntf_1")).toBeTruthy());

    // Mark read -> unread drops to 0 and badge clears
    rtl.fireEvent.click(getByText("Mark read"));
    await rtl.waitFor(() =>
      expect(getByTestId("notifications-unread-count").textContent).toBe("Unread: 0"),
    );
    expect(webCore.useSlotStore.getState().badges["notifications.unread"]).toBeUndefined();
    expect(getByText("No unread notifications.")).toBeTruthy();

    // Uncheck Unread only -> Mark unread -> Mark all read
    rtl.fireEvent.click(unreadOnlyBox);
    await rtl.waitFor(() => expect(getByTestId("notification-item-ntf_2")).toBeTruthy());
    const markUnreadBtns = rtl.within(document.body).getAllByText("Mark unread");
    rtl.fireEvent.click(markUnreadBtns[0] as HTMLElement);
    await rtl.waitFor(() =>
      expect(getByTestId("notifications-unread-count").textContent).toBe("Unread: 1"),
    );
    expect(webCore.useSlotStore.getState().badges["notifications.unread"]).toBe(1);

    rtl.fireEvent.click(getByTestId("notifications-mark-all-read"));
    await rtl.waitFor(() =>
      expect(getByTestId("notifications-unread-count").textContent).toBe("Unread: 0"),
    );
  });

  test("NotificationsView manages webhook channels CRUD, test delivery, and delivery history", async () => {
    let channels: NotificationChannel[] = [makeChannel()];
    const deliveries: NotificationDelivery[] = [
      makeDelivery({ id: "ndl_1" }),
      makeDelivery({ id: "ndl_2", status: "failed", httpStatus: 500, error: "Timeout" }),
    ];

    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
        "http://localhost",
      );
      const method = (init?.method ?? "GET").toUpperCase();

      if (url.pathname.endsWith("/inbox") && method === "GET") {
        return Response.json({
          items: [],
          unreadCount: 0,
          totalCount: 0,
          canManageChannels: true,
        });
      }
      if (url.pathname.endsWith("/channels") && method === "GET") {
        return Response.json({ channels });
      }
      if (url.pathname.endsWith("/deliveries") && method === "GET") {
        return Response.json({ deliveries });
      }
      if (url.pathname.endsWith("/channels") && method === "POST") {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          name: string;
          url?: string;
          secret?: string;
          enabled?: boolean;
          events?: Array<"agent.message.created" | "agent.input.request">;
        };
        const created = makeChannel({
          id: "nch_new",
          name: body.name,
          url: body.url ?? "",
          secretConfigured: Boolean(body.secret),
          enabled: body.enabled ?? true,
          events: body.events ?? ["agent.message.created"],
        });
        channels = [...channels, created];
        return Response.json({ channel: created }, { status: 201 });
      }
      if (url.pathname.endsWith("/test") && method === "POST") {
        return Response.json({ ok: true, deliveryId: "ndl_test", statusCode: 204 });
      }
      if (url.pathname.includes("/channels/") && method === "PATCH") {
        const id = url.pathname.split("/").pop() ?? "";
        const patch = JSON.parse(String(init?.body ?? "{}")) as { enabled?: boolean };
        channels = channels.map((c) =>
          c.id === id ? { ...c, enabled: patch.enabled ?? c.enabled } : c,
        );
        return Response.json({ channel: channels.find((c) => c.id === id) });
      }
      if (url.pathname.includes("/channels/") && method === "DELETE") {
        const id = url.pathname.split("/").pop() ?? "";
        channels = channels.filter((c) => c.id !== id);
        return Response.json({ deleted: true });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const { getByTestId, getByLabelText, getByText } = rtl.render(
      <notificationsWeb.NotificationsView token="tok_1" orgId="org_1" />,
    );

    await rtl.waitFor(() => expect(getByTestId("notifications-tab-channels")).toBeTruthy());
    rtl.fireEvent.click(getByTestId("notifications-tab-channels"));
    await rtl.waitFor(() => expect(getByText("Ops Webhook (Enabled)")).toBeTruthy());
    expect(getByTestId("notification-delivery-ndl_1").textContent).toContain("delivered (204)");
    expect(getByTestId("notification-delivery-ndl_2").textContent).toContain("Timeout");

    // Create a disabled webhook subscribed to agent replies only.
    rtl.fireEvent.change(getByLabelText("Webhook name"), { target: { value: "Pager" } });
    rtl.fireEvent.change(getByLabelText("Webhook URL"), {
      target: { value: "https://pager.example.com" },
    });
    rtl.fireEvent.change(getByLabelText("Webhook secret"), { target: { value: "sec_123" } });
    rtl.fireEvent.click(getByLabelText("Enabled"));
    rtl.fireEvent.click(getByLabelText("Input requests"));
    rtl.fireEvent.submit(getByTestId("notifications-channel-form"));
    await rtl.waitFor(() => expect(getByText("Pager (Disabled)")).toBeTruthy());
    expect(channels.find((c) => c.id === "nch_new")).toMatchObject({
      url: "https://pager.example.com",
      secretConfigured: true,
      enabled: false,
      events: ["agent.message.created"],
    });

    // Test, toggle, delete
    const chRow = rtl.within(getByTestId("notification-channel-nch_1"));
    rtl.fireEvent.click(chRow.getByText("Test"));
    await rtl.waitFor(() =>
      expect(getByTestId("notifications-view").textContent).toContain(
        "Test webhook delivered (HTTP 204)",
      ),
    );

    rtl.fireEvent.click(chRow.getByText("Disable"));
    await rtl.waitFor(() => expect(getByText("Ops Webhook (Disabled)")).toBeTruthy());

    rtl.fireEvent.click(chRow.getByText("Delete"));
    await rtl.waitFor(() =>
      expect(rtl.within(document.body).queryByText("Ops Webhook (Disabled)") === null).toBe(true),
    );
  });

  test("NotificationsView hides Channels tab for non-admin members and shows error banner on failure", async () => {
    let failNext = true;
    globalThis.fetch = stubFetch(async () => {
      if (failNext) {
        return Response.json({ error: "Forbidden org" }, { status: 403 });
      }
      return Response.json({
        items: [makeItem()],
        unreadCount: 1,
        totalCount: 1,
        canManageChannels: false,
      });
    });

    const { getByRole, queryByRole, queryByTestId, getByTestId } = rtl.render(
      <notificationsWeb.NotificationsView token="tok_m" orgId="org_1" />,
    );

    await rtl.waitFor(() => expect(getByRole("alert").textContent).toContain("Forbidden org"));

    failNext = false;
    rtl.fireEvent.click(getByRole("button", { name: "Refresh" }));
    await rtl.waitFor(() => expect(getByTestId("notification-item-ntf_1")).toBeTruthy());
    expect(queryByRole("alert")).toBeNull();
    expect(queryByTestId("notifications-tab-channels")).toBeNull();
  });

  test("NotificationsView surfaces mutation errors, toggleUnreadOnly errors, channel load errors, and syncs across mounts", async () => {
    let mode: "ok" | "fail-channels" | "fail-mutation" | "fail-unread-toggle" = "fail-channels";
    let items = [makeItem({ id: "ntf_1", read: false })];
    const inboxQueries: URLSearchParams[] = [];
    const deliveryQueries: URLSearchParams[] = [];
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
        "http://localhost",
      );
      const method = (init?.method ?? "GET").toUpperCase();
      if (url.pathname.endsWith("/inbox") && method === "GET") {
        inboxQueries.push(url.searchParams);
        if (mode === "fail-unread-toggle" && url.searchParams.get("unreadOnly") === "true") {
          return Response.json({ message: "Filter failed" }, { status: 500 });
        }
        return Response.json({
          items,
          unreadCount: items.filter((i) => !i.read).length,
          totalCount: items.length,
          canManageChannels: true,
        });
      }
      if (url.pathname.endsWith("/channels") && method === "GET") {
        if (mode === "fail-channels") {
          return new Response("broken", { status: 502 });
        }
        return Response.json({ channels: [] });
      }
      if (url.pathname.endsWith("/deliveries") && method === "GET") {
        deliveryQueries.push(url.searchParams);
        return Response.json({ deliveries: [] });
      }
      if (url.pathname.endsWith("/read") && method === "POST") {
        if (mode === "fail-mutation") {
          return Response.json({ error: "Write rejected" }, { status: 400 });
        }
        items = items.map((i) => ({ ...i, read: true, readAt: 100 }));
        return Response.json({ item: items[0], unreadCount: 0 });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const view1 = rtl.within(
      rtl.render(<notificationsWeb.NotificationsView token="tok_1" orgId="org_1" />).container,
    );
    const view2 = rtl.within(
      rtl.render(<notificationsWeb.NotificationsView token="tok_1" orgId="org_1" />).container,
    );
    await rtl.waitFor(() => {
      expect(view1.getByRole("alert").textContent).toContain("Request failed (502)");
      expect(view2.getByRole("alert").textContent).toContain("Request failed (502)");
    });
    mode = "fail-mutation";
    rtl.fireEvent.click(view1.getByText("Mark read"));
    await rtl.waitFor(() =>
      expect(view1.getByRole("alert").textContent).toContain("Mark read failed: Write rejected"),
    );

    mode = "fail-unread-toggle";
    rtl.fireEvent.click(view1.getByLabelText("Unread only"));
    await rtl.waitFor(() =>
      expect(view1.getByRole("alert").textContent).toContain("Filter failed"),
    );

    mode = "ok";
    const before = inboxQueries.length;
    rtl.fireEvent.click(view1.getByLabelText("Unread only"));
    await rtl.waitFor(() => expect(inboxQueries[before]?.get("unreadOnly")).toBe("false"));
    rtl.fireEvent.click(view1.getByText("Mark read"));
    await rtl.waitFor(() =>
      expect(view2.getByTestId("notifications-unread-count").textContent).toBe("Unread: 0"),
    );

    // Exercise client query params directly
    const client = notificationsWeb.createNotificationsClient(() => "tok_1");
    await client.listInbox("org_1", {
      unreadOnly: false,
      eventType: "agent.message.created",
      projectId: "prj_1",
      limit: 10,
    });
    expect(Object.fromEntries(inboxQueries.at(-1) ?? [])).toMatchObject({
      unreadOnly: "false",
      eventType: "agent.message.created",
      projectId: "prj_1",
      limit: "10",
    });
    await client.listDeliveries("org_1", { channelId: "nch_1", limit: 5 });
    expect(Object.fromEntries(deliveryQueries.at(-1) ?? [])).toMatchObject({
      channelId: "nch_1",
      limit: "5",
    });
  });
});
