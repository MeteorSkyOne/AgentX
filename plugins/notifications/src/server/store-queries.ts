import type { PluginSqlHandle } from "@agentx/plugin-sdk";
import {
  DEFAULT_DELIVERIES_LIMIT,
  MAX_DELIVERIES_LIMIT,
  type NotificationDelivery,
  type NotificationItem,
} from "../schema.ts";
import {
  type DeliveryRow,
  type InboxItemRow,
  toDelivery,
  toNotificationItem,
} from "./store-mappers.ts";

export function countUnreadNotifications(
  tx: Pick<PluginSqlHandle, "get">,
  orgId: string,
  userId: string,
): number {
  const row = tx.get<{ unread_count: number }>(
    `SELECT COUNT(*) AS unread_count
     FROM p_notifications_items i
     LEFT JOIN p_notifications_reads r ON r.notification_id = i.id AND r.user_id = ?
     WHERE i.org_id = ? AND r.read_at IS NULL`,
    userId,
    orgId,
  );
  return row?.unread_count ?? 0;
}

export function readNotificationItemAndUnread(
  tx: Pick<PluginSqlHandle, "get">,
  orgId: string,
  userId: string,
  notificationId: string,
): { item: NotificationItem; unreadCount: number } | null {
  const row = tx.get<InboxItemRow>(
    `SELECT i.*, r.read_at
     FROM p_notifications_items i
     LEFT JOIN p_notifications_reads r ON r.notification_id = i.id AND r.user_id = ?
     WHERE i.id = ? AND i.org_id = ?`,
    userId,
    notificationId,
    orgId,
  );
  if (!row) return null;
  return {
    item: toNotificationItem(row),
    unreadCount: countUnreadNotifications(tx, orgId, userId),
  };
}

export function markNotificationReadInStore(
  sql: PluginSqlHandle,
  params: { orgId: string; userId: string; notificationId: string; now: number },
): { item: NotificationItem; unreadCount: number } | null {
  return sql.transaction((tx) => {
    const existing = tx.get<{ id: string }>(
      `SELECT id FROM p_notifications_items WHERE id = ? AND org_id = ?`,
      params.notificationId,
      params.orgId,
    );
    if (!existing) return null;
    tx.run(
      `INSERT OR IGNORE INTO p_notifications_reads (user_id, notification_id, org_id, read_at)
       VALUES (?, ?, ?, ?)`,
      params.userId,
      params.notificationId,
      params.orgId,
      params.now,
    );
    return readNotificationItemAndUnread(tx, params.orgId, params.userId, params.notificationId);
  });
}

export function markNotificationUnreadInStore(
  sql: PluginSqlHandle,
  params: { orgId: string; userId: string; notificationId: string },
): { item: NotificationItem; unreadCount: number } | null {
  return sql.transaction((tx) => {
    const existing = tx.get<{ id: string }>(
      `SELECT id FROM p_notifications_items WHERE id = ? AND org_id = ?`,
      params.notificationId,
      params.orgId,
    );
    if (!existing) return null;
    tx.run(
      `DELETE FROM p_notifications_reads WHERE user_id = ? AND notification_id = ? AND org_id = ?`,
      params.userId,
      params.notificationId,
      params.orgId,
    );
    return readNotificationItemAndUnread(tx, params.orgId, params.userId, params.notificationId);
  });
}

export function markAllNotificationsReadInStore(
  sql: PluginSqlHandle,
  params: {
    orgId: string;
    userId: string;
    projectId?: string;
    beforeMs?: number;
    now: number;
  },
): { markedCount: number; unreadCount: number } {
  return sql.transaction((tx) => {
    const clauses = ["i.org_id = ?"];
    const args: Array<string | number> = [params.userId, params.now, params.orgId];
    if (params.projectId) {
      clauses.push("i.project_id = ?");
      args.push(params.projectId);
    }
    if (params.beforeMs !== undefined) {
      clauses.push("i.created_at <= ?");
      args.push(params.beforeMs);
    }
    args.push(params.userId);

    const res = tx.run(
      `INSERT OR IGNORE INTO p_notifications_reads (user_id, notification_id, org_id, read_at)
       SELECT ?, i.id, i.org_id, ?
       FROM p_notifications_items i
       WHERE ${clauses.join(" AND ")}
         AND NOT EXISTS (
           SELECT 1 FROM p_notifications_reads r
           WHERE r.user_id = ? AND r.notification_id = i.id
         )`,
      ...args,
    );
    return {
      markedCount: res.changes,
      unreadCount: countUnreadNotifications(tx, params.orgId, params.userId),
    };
  });
}

export function listNotificationDeliveriesInStore(
  sql: PluginSqlHandle,
  params: { orgId: string; channelId?: string; limit?: number },
): NotificationDelivery[] {
  const limit = Math.max(
    1,
    Math.min(params.limit ?? DEFAULT_DELIVERIES_LIMIT, MAX_DELIVERIES_LIMIT),
  );
  const where = ["d.org_id = ?"];
  const args: Array<string | number> = [params.orgId];
  if (params.channelId) {
    where.push("d.channel_id = ?");
    args.push(params.channelId);
  }
  args.push(limit);

  const rows = sql.all<DeliveryRow>(
    `SELECT
       d.id, d.org_id, d.notification_id, d.channel_id, c.name AS channel_name,
       d.dedupe_key, i.event_type, d.status, d.http_status, d.error, d.created_at, d.updated_at
     FROM p_notifications_deliveries d
     INNER JOIN p_notifications_channels c ON c.id = d.channel_id
     INNER JOIN p_notifications_items i ON i.id = d.notification_id
     WHERE ${where.join(" AND ")}
     ORDER BY d.created_at DESC, d.id DESC
     LIMIT ?`,
    ...args,
  );
  return rows.map(toDelivery);
}
