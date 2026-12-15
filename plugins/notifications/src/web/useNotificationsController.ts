import { useSlotStore } from "@agentx/web-core";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { NotificationChannel, NotificationDelivery, NotificationItem } from "../schema.ts";
import { browserNotificationPermission, requestBrowserNotificationPermission } from "./browser.ts";
import { createNotificationsClient } from "./client.ts";
import {
  enqueueNotificationsWrite,
  notifyNotificationsMutationSettled,
  subscribeNotificationsMutationSettled,
  syncNotificationsAuthScope,
} from "./queue.ts";

export type NotificationsActiveTab = "inbox" | "channels";
type InboxFetchStatus = "manageable" | "readonly" | "stale";

let nextMountId = 1;

export function publishUnreadBadge(count: number): void {
  useSlotStore.getState().setBadge("notifications.unread", count > 0 ? count : undefined);
}

export function useNotificationsController(token: string | null, orgId: string | null) {
  const [tab, setTab] = useState<NotificationsActiveTab>("inbox");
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
  if (mountIdRef.current === 0) mountIdRef.current = nextMountId++;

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
      publishUnreadBadge(data.unreadCount);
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

    if (!token || !orgId) {
      publishUnreadBadge(0);
      return;
    }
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
    async <T>(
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

  const enableBrowserAlerts = useCallback(async () => {
    const next = await requestBrowserNotificationPermission();
    setBrowserPerm(next);
  }, []);

  const toggleUnreadOnly = useCallback(
    (next: boolean) => {
      unreadOnlyRef.current = next;
      setUnreadOnly(next);
      void fetchInbox(next).catch((err) => {
        setErrorMessage(err instanceof Error ? err.message : "Failed to load inbox");
      });
    },
    [fetchInbox],
  );

  return {
    client,
    tab,
    setTab,
    unreadOnly,
    items,
    unreadCount,
    totalCount,
    canManageChannels,
    channels,
    deliveries,
    browserPerm,
    busy,
    errorMessage,
    statusMessage,
    enableBrowserAlerts,
    toggleUnreadOnly,
    refreshAll,
    runMutation,
  };
}
