import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  NotificationChannel,
  NotificationDelivery,
  NotificationEventType,
  NotificationItem,
} from "../schema.ts";
import { browserNotificationPermission, requestBrowserNotificationPermission } from "./browser.ts";
import { ChannelSettingsPanel } from "./ChannelSettingsPanel.tsx";
import { createNotificationsClient } from "./client.ts";
import { InboxPanel } from "./InboxPanel.tsx";
import {
  enqueueNotificationsWrite,
  notifyNotificationsMutationSettled,
  subscribeNotificationsMutationSettled,
  syncNotificationsAuthScope,
} from "./queue.ts";

export interface NotificationsViewProps {
  token?: string | null;
  orgId?: string | null;
  projectId?: string | null;
}

type ActiveTab = "inbox" | "channels";
type InboxFetchStatus = "manageable" | "readonly" | "stale";

let nextMountId = 1;

export function NotificationsView({ token = null, orgId = null }: NotificationsViewProps) {
  const [tab, setTab] = useState<ActiveTab>("inbox");
  const [unreadOnly, setUnreadOnly] = useState(false);
  const [items, setItems] = useState<NotificationItem[]>([]);
  const [unreadCount, setUnreadCount] = useState(0);
  const [totalCount, setTotalCount] = useState(0);
  const [manageableOwnerKey, setManageableOwnerKey] = useState<string | null>(null);
  const [channels, setChannels] = useState<NotificationChannel[]>([]);
  const [deliveries, setDeliveries] = useState<NotificationDelivery[]>([]);
  const [browserPerm, setBrowserPerm] = useState(() => browserNotificationPermission());
  const [busy, setBusy] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);

  const mountIdRef = useRef(0);
  if (mountIdRef.current === 0) {
    mountIdRef.current = nextMountId++;
  }
  const ownerKey = token && orgId ? `${token}\0${orgId}` : "";
  const ownerKeyRef = useRef(ownerKey);
  ownerKeyRef.current = ownerKey;

  const canManageChannels = Boolean(ownerKey) && manageableOwnerKey === ownerKey;
  const manageableOwnerKeyRef = useRef<string | null>(manageableOwnerKey);
  manageableOwnerKeyRef.current = manageableOwnerKey;

  const unreadOnlyRef = useRef(unreadOnly);
  unreadOnlyRef.current = unreadOnly;

  const inboxSeqRef = useRef(0);
  const channelsSeqRef = useRef(0);
  const mutationGenRef = useRef(0);

  const client = useMemo(() => createNotificationsClient(() => token), [token]);

  const fetchInbox = useCallback(
    async (targetUnreadOnly?: boolean): Promise<InboxFetchStatus> => {
      if (!token || !orgId) return "stale";
      const effectiveUnread = targetUnreadOnly ?? unreadOnlyRef.current;
      const expectedOwner = `${token}\0${orgId}`;
      const seq = ++inboxSeqRef.current;
      const startGen = mutationGenRef.current;
      const data = await client.listInbox(orgId, { unreadOnly: effectiveUnread });
      if (
        ownerKeyRef.current !== expectedOwner ||
        inboxSeqRef.current !== seq ||
        mutationGenRef.current !== startGen
      ) {
        return "stale";
      }
      const manageable = data.canManageChannels === true;
      const nextManageableOwner = manageable ? expectedOwner : null;
      manageableOwnerKeyRef.current = nextManageableOwner;
      setItems(data.items);
      setUnreadCount(data.unreadCount);
      setTotalCount(data.totalCount);
      setManageableOwnerKey(nextManageableOwner);
      if (!manageable) {
        setTab("inbox");
        setChannels([]);
        setDeliveries([]);
      }
      return manageable ? "manageable" : "readonly";
    },
    [client, orgId, token],
  );

  const fetchChannelsAndDeliveries = useCallback(async (): Promise<void> => {
    if (!token || !orgId) return;
    const expectedOwner = `${token}\0${orgId}`;
    const seq = ++channelsSeqRef.current;
    const startGen = mutationGenRef.current;
    const [chList, dlvList] = await Promise.all([
      client.listChannels(orgId),
      client.listDeliveries(orgId),
    ]);
    if (
      ownerKeyRef.current !== expectedOwner ||
      channelsSeqRef.current !== seq ||
      mutationGenRef.current !== startGen
    ) {
      return;
    }
    setChannels(chList);
    setDeliveries(dlvList);
  }, [client, orgId, token]);

  const refreshAll = useCallback(async () => {
    if (!token || !orgId) return;
    const expectedOwner = `${token}\0${orgId}`;
    setErrorMessage(null);
    try {
      const status = await fetchInbox();
      if (
        ownerKeyRef.current === expectedOwner &&
        (status === "manageable" ||
          (status === "stale" && manageableOwnerKeyRef.current === expectedOwner))
      ) {
        await fetchChannelsAndDeliveries();
      }
    } catch (err) {
      if (ownerKeyRef.current === expectedOwner) {
        setErrorMessage(err instanceof Error ? err.message : "Failed to load notifications");
      }
    }
  }, [fetchChannelsAndDeliveries, fetchInbox, orgId, token]);

  useEffect(() => {
    syncNotificationsAuthScope(token);
    inboxSeqRef.current += 1;
    channelsSeqRef.current += 1;
    manageableOwnerKeyRef.current = null;
    setTab("inbox");
    setManageableOwnerKey(null);
    setItems([]);
    setUnreadCount(0);
    setTotalCount(0);
    setChannels([]);
    setDeliveries([]);
    setBrowserPerm(browserNotificationPermission());
    setErrorMessage(null);
    setStatusMessage(null);

    if (!token || !orgId) return;
    const expectedOwner = `${token}\0${orgId}`;
    void fetchInbox().catch((err) => {
      if (ownerKeyRef.current === expectedOwner) {
        setErrorMessage(err instanceof Error ? err.message : "Failed to load notifications");
      }
    });

    return subscribeNotificationsMutationSettled(token, orgId, (originMountId) => {
      if (originMountId !== mountIdRef.current) {
        void refreshAll();
      }
    });
  }, [orgId, token, fetchInbox, refreshAll]);

  useEffect(() => {
    if (!token || !orgId || !canManageChannels) return;
    const expectedOwner = `${token}\0${orgId}`;
    void fetchChannelsAndDeliveries().catch((err) => {
      if (ownerKeyRef.current === expectedOwner) {
        setErrorMessage(
          err instanceof Error ? err.message : "Failed to load notification channels",
        );
      }
    });
  }, [canManageChannels, fetchChannelsAndDeliveries, orgId, token]);

  const runMutation = useCallback(
    async <T,>(
      label: string,
      writeFn: () => Promise<T>,
      afterSuccess?: (res: T) => string | null,
    ): Promise<boolean> => {
      if (!token || !orgId) return false;
      const expectedOwner = `${token}\0${orgId}`;
      setBusy(true);
      setErrorMessage(null);
      setStatusMessage(null);

      let writeRes: T;
      try {
        writeRes = await enqueueNotificationsWrite(token, orgId, writeFn);
      } catch (err) {
        if (ownerKeyRef.current === expectedOwner) {
          setErrorMessage(`${label} failed: ${err instanceof Error ? err.message : String(err)}`);
          setBusy(false);
        }
        return false;
      }

      if (ownerKeyRef.current === expectedOwner) {
        mutationGenRef.current += 1;
      }
      notifyNotificationsMutationSettled(token, orgId, mountIdRef.current);

      const message = afterSuccess ? afterSuccess(writeRes) : null;
      if (ownerKeyRef.current === expectedOwner && message) {
        setStatusMessage(message);
      }

      try {
        const status = await fetchInbox();
        if (
          ownerKeyRef.current === expectedOwner &&
          (status === "manageable" ||
            (status === "stale" && manageableOwnerKeyRef.current === expectedOwner))
        ) {
          await fetchChannelsAndDeliveries();
        }
      } catch (err) {
        if (ownerKeyRef.current === expectedOwner) {
          setErrorMessage(
            `${label} succeeded, but refreshing notifications failed: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      } finally {
        if (ownerKeyRef.current === expectedOwner) {
          setBusy(false);
        }
      }
      return true;
    },
    [fetchChannelsAndDeliveries, fetchInbox, orgId, token],
  );

  if (!token || !orgId) {
    return (
      <div data-testid="notifications-view" style={{ padding: 16, color: "#6b7280" }}>
        Select an organization to view notifications.
      </div>
    );
  }

  return (
    <div
      data-testid="notifications-view"
      style={{ padding: 16, display: "grid", gap: 14, maxWidth: 920 }}
    >
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
        <h2 style={{ margin: 0 }}>Notifications</h2>
        <div style={{ display: "flex", gap: 8 }}>
          <button
            type="button"
            onClick={() => setTab("inbox")}
            style={{ fontWeight: tab === "inbox" ? 700 : 400 }}
            data-testid="notifications-tab-inbox"
          >
            Inbox ({unreadCount})
          </button>
          {canManageChannels ? (
            <button
              type="button"
              onClick={() => setTab("channels")}
              style={{ fontWeight: tab === "channels" ? 700 : 400 }}
              data-testid="notifications-tab-channels"
            >
              Channels ({channels.length})
            </button>
          ) : null}
        </div>
      </div>

      <div
        data-testid="notifications-browser-permission"
        style={{
          border: "1px solid #e5e7eb",
          borderRadius: 6,
          padding: 12,
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
        }}
      >
        <div>
          <strong>Browser Notifications</strong>
          <div style={{ fontSize: 12, color: "#6b7280" }}>Permission: {browserPerm}</div>
        </div>
        <button
          type="button"
          disabled={browserPerm !== "default"}
          onClick={async () => {
            const next = await requestBrowserNotificationPermission();
            setBrowserPerm(next);
          }}
        >
          Enable Browser Alerts
        </button>
      </div>

      {errorMessage ? (
        <div
          role="alert"
          style={{
            padding: 10,
            borderRadius: 6,
            background: "#fef2f2",
            color: "#991b1b",
            border: "1px solid #fecaca",
          }}
        >
          {errorMessage}
        </div>
      ) : null}

      {statusMessage ? (
        <div
          role="status"
          style={{
            padding: 10,
            borderRadius: 6,
            background: "#ecfdf5",
            color: "#065f46",
            border: "1px solid #a7f3d0",
          }}
        >
          {statusMessage}
        </div>
      ) : null}

      {tab === "inbox" ? (
        <InboxPanel
          items={items}
          unreadCount={unreadCount}
          totalCount={totalCount}
          unreadOnly={unreadOnly}
          busy={busy}
          onToggleUnreadOnly={(next) => {
            unreadOnlyRef.current = next;
            setUnreadOnly(next);
            void fetchInbox(next).catch((err) => {
              setErrorMessage(err instanceof Error ? err.message : "Failed to load inbox");
            });
          }}
          onRefresh={() => {
            void refreshAll();
          }}
          onMarkAllRead={() => {
            void runMutation("Mark all read", () => client.markAllRead(orgId, {}));
          }}
          onMarkRead={(id) => {
            void runMutation("Mark read", () => client.markRead(orgId, id));
          }}
          onMarkUnread={(id) => {
            void runMutation("Mark unread", () => client.markUnread(orgId, id));
          }}
        />
      ) : (
        <ChannelSettingsPanel
          channels={channels}
          deliveries={deliveries}
          busy={busy}
          onCreateChannel={(input: {
            name: string;
            url: string;
            secret: string;
            enabled: boolean;
            events: NotificationEventType[];
          }) =>
            runMutation(
              "Create channel",
              () => client.createChannel(orgId, input),
              (ch) => `Created channel "${ch.name}"`,
            )
          }
          onToggleChannel={(ch) => {
            void runMutation("Update channel", () =>
              client.updateChannel(orgId, ch.id, { enabled: !ch.enabled }),
            );
          }}
          onTestChannel={(channelId) => {
            void runMutation(
              "Test webhook",
              () => client.testChannel(orgId, channelId),
              (res) => `Test webhook delivered (HTTP ${res.statusCode})`,
            );
          }}
          onDeleteChannel={(channelId) => {
            void runMutation("Delete channel", () => client.deleteChannel(orgId, channelId));
          }}
        />
      )}
    </div>
  );
}
