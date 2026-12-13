import type { PluginSqlHandle } from "@agentx/plugin-sdk";
import type { ConversationType } from "@agentx/protocol";
import { newId } from "@agentx/protocol";
import {
  DEFAULT_DELIVERIES_LIMIT,
  DEFAULT_INBOX_LIMIT,
  MAX_DELIVERIES_LIMIT,
  MAX_INBOX_LIMIT,
  type NotificationChannel,
  type NotificationDelivery,
  type NotificationEventType,
  type NotificationInboxResponse,
  type NotificationItem,
} from "../schema.ts";
import {
  type CreateChannelStoreInput,
  createNotificationChannel,
  deleteNotificationChannel,
  getStoredNotificationChannel,
  listNotificationChannels,
  type UpdateChannelStoreInput,
  updateNotificationChannel,
} from "./channel-store.ts";
import {
  type ChannelRow,
  type DeliveryRow,
  type InboxItemRow,
  toDelivery,
  toNotificationItem,
  toStoredChannel,
} from "./store-mappers.ts";
import type { NotifierProvider, StoredNotificationChannel } from "./webhook.ts";

export { ChannelLimitError, redactChannel, UnknownProviderError } from "./store-mappers.ts";

interface CountRow {
  total_count: number;
  unread_count: number;
}

export interface RecordNotificationInput {
  orgId: string;
  dedupeKey: string;
  eventType: NotificationEventType;
  title: string;
  body: string;
  conversationType: ConversationType | null;
  conversationId: string | null;
  projectId: string | null;
  agentId: string | null;
  messageId: string | null;
  runId: string | null;
  questionId: string | null;
  createdAt: number;
}

export interface ClaimedDelivery {
  deliveryId: string;
  channel: StoredNotificationChannel;
}

export interface RecordAndClaimResult {
  created: boolean;
  notificationId: string | null;
  claimedDeliveries: ClaimedDelivery[];
}

export class NotificationsStore {
  private readonly sql: PluginSqlHandle;
  private readonly providers: ReadonlyMap<string, NotifierProvider>;

  constructor(sql: PluginSqlHandle, providers: ReadonlyMap<string, NotifierProvider>) {
    this.sql = sql;
    this.providers = providers;
  }

  get isClosed(): boolean {
    return this.sql.isClosed;
  }

  getProvider(type: string): NotifierProvider | undefined {
    return this.providers.get(type);
  }

  recoverInterruptedDeliveries(now: number): number {
    if (this.sql.isClosed) return 0;
    const res = this.sql.run(
      `UPDATE p_notifications_deliveries
       SET status = 'failed',
           error = 'interrupted by server restart or plugin reload',
           updated_at = ?
       WHERE status = 'pending'`,
      now,
    );
    return res.changes;
  }

  recordSuppressedTrigger(orgId: string, messageId: string, now: number): void {
    if (this.sql.isClosed) return;
    this.sql.run(
      `INSERT OR IGNORE INTO p_notifications_suppressed_triggers (message_id, org_id, created_at)
       VALUES (?, ?, ?)`,
      messageId,
      orgId,
      now,
    );
    // Prune entries older than 7 days to keep table bounded
    this.sql.run(
      `DELETE FROM p_notifications_suppressed_triggers WHERE created_at < ?`,
      now - 7 * 24 * 60 * 60 * 1000,
    );
  }

  isSuppressedTrigger(orgId: string, messageId: string): boolean {
    if (this.sql.isClosed) return false;
    const row = this.sql.get<{ message_id: string }>(
      `SELECT message_id FROM p_notifications_suppressed_triggers
       WHERE message_id = ? AND org_id = ?`,
      messageId,
      orgId,
    );
    return Boolean(row);
  }

  listChannels(orgId: string): NotificationChannel[] {
    return listNotificationChannels(this.sql, orgId);
  }

  getStoredChannel(orgId: string, channelId: string): StoredNotificationChannel | null {
    return getStoredNotificationChannel(this.sql, orgId, channelId);
  }

  createChannel(input: CreateChannelStoreInput): NotificationChannel {
    return createNotificationChannel(this.sql, this.providers, input);
  }

  updateChannel(input: UpdateChannelStoreInput): NotificationChannel | null {
    return updateNotificationChannel(this.sql, this.providers, input);
  }

  deleteChannel(orgId: string, channelId: string): boolean {
    return deleteNotificationChannel(this.sql, orgId, channelId);
  }

  recordNotificationAndClaimDeliveries(input: RecordNotificationInput): RecordAndClaimResult {
    return this.sql.transaction((tx) => {
      const notificationId = newId("ntf");
      const insertItem = tx.run(
        `INSERT OR IGNORE INTO p_notifications_items (
          id, org_id, dedupe_key, event_type, title, body,
          conversation_type, conversation_id, project_id,
          agent_id, message_id, run_id, question_id, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        notificationId,
        input.orgId,
        input.dedupeKey,
        input.eventType,
        input.title,
        input.body,
        input.conversationType,
        input.conversationId,
        input.projectId,
        input.agentId,
        input.messageId,
        input.runId,
        input.questionId,
        input.createdAt,
      );
      if (insertItem.changes === 0) {
        return { created: false, notificationId: null, claimedDeliveries: [] };
      }

      const channels = tx
        .all<ChannelRow>(
          `SELECT * FROM p_notifications_channels
           WHERE org_id = ? AND enabled = 1
           ORDER BY created_at ASC, id ASC`,
          input.orgId,
        )
        .map(toStoredChannel);

      const claimedDeliveries: ClaimedDelivery[] = [];
      for (const channel of channels) {
        if (!channel.events.includes(input.eventType)) continue;
        const deliveryId = newId("dlv");
        const claim = tx.run(
          `INSERT OR IGNORE INTO p_notifications_deliveries (
            id, org_id, notification_id, channel_id, dedupe_key,
            status, http_status, error, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, 'pending', NULL, '', ?, ?)`,
          deliveryId,
          input.orgId,
          notificationId,
          channel.id,
          input.dedupeKey,
          input.createdAt,
          input.createdAt,
        );
        if (claim.changes === 1) {
          claimedDeliveries.push({ deliveryId, channel });
        }
      }

      return { created: true, notificationId, claimedDeliveries };
    });
  }

  finishDelivery(input: {
    deliveryId: string;
    status: "delivered" | "failed";
    httpStatus: number | null;
    error: string;
    now: number;
  }): boolean {
    if (this.sql.isClosed) return false;
    const res = this.sql.run(
      `UPDATE p_notifications_deliveries
       SET status = ?, http_status = ?, error = ?, updated_at = ?
       WHERE id = ? AND status = 'pending'`,
      input.status,
      input.httpStatus,
      input.error,
      input.now,
      input.deliveryId,
    );
    return res.changes > 0;
  }

  listInbox(params: {
    orgId: string;
    userId: string;
    unreadOnly?: boolean;
    eventType?: NotificationEventType;
    projectId?: string;
    limit?: number;
  }): NotificationInboxResponse {
    const limit = Math.max(1, Math.min(params.limit ?? DEFAULT_INBOX_LIMIT, MAX_INBOX_LIMIT));
    const baseWhere: string[] = ["i.org_id = ?"];
    const baseArgs: Array<string | number> = [params.orgId];

    if (params.eventType) {
      baseWhere.push("i.event_type = ?");
      baseArgs.push(params.eventType);
    }
    if (params.projectId) {
      baseWhere.push("i.project_id = ?");
      baseArgs.push(params.projectId);
    }

    const baseWhereSql = baseWhere.join(" AND ");
    const counts = this.sql.get<CountRow>(
      `SELECT
         COUNT(*) AS total_count,
         COALESCE(SUM(CASE WHEN r.read_at IS NULL THEN 1 ELSE 0 END), 0) AS unread_count
       FROM p_notifications_items i
       LEFT JOIN p_notifications_reads r
         ON r.notification_id = i.id AND r.user_id = ?
       WHERE ${baseWhereSql}`,
      params.userId,
      ...baseArgs,
    );

    const itemWhereSql = params.unreadOnly ? `${baseWhereSql} AND r.read_at IS NULL` : baseWhereSql;
    const rows = this.sql.all<InboxItemRow>(
      `SELECT i.*, r.read_at
       FROM p_notifications_items i
       LEFT JOIN p_notifications_reads r
         ON r.notification_id = i.id AND r.user_id = ?
       WHERE ${itemWhereSql}
       ORDER BY i.created_at DESC, i.id DESC
       LIMIT ?`,
      params.userId,
      ...baseArgs,
      limit,
    );

    return {
      items: rows.map(toNotificationItem),
      unreadCount: counts?.unread_count ?? 0,
      totalCount: counts?.total_count ?? 0,
    };
  }

  private countUnread(tx: Pick<PluginSqlHandle, "get">, orgId: string, userId: string): number {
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

  getUnreadCount(orgId: string, userId: string): number {
    return this.countUnread(this.sql, orgId, userId);
  }

  private readItemAndUnreadCount(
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
    return { item: toNotificationItem(row), unreadCount: this.countUnread(tx, orgId, userId) };
  }

  markRead(params: {
    orgId: string;
    userId: string;
    notificationId: string;
    now: number;
  }): { item: NotificationItem; unreadCount: number } | null {
    return this.sql.transaction((tx) => {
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
      return this.readItemAndUnreadCount(tx, params.orgId, params.userId, params.notificationId);
    });
  }

  markUnread(params: {
    orgId: string;
    userId: string;
    notificationId: string;
  }): { item: NotificationItem; unreadCount: number } | null {
    return this.sql.transaction((tx) => {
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
      return this.readItemAndUnreadCount(tx, params.orgId, params.userId, params.notificationId);
    });
  }

  markAllRead(params: {
    orgId: string;
    userId: string;
    projectId?: string;
    beforeMs?: number;
    now: number;
  }): { markedCount: number; unreadCount: number } {
    return this.sql.transaction((tx) => {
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
        unreadCount: this.countUnread(tx, params.orgId, params.userId),
      };
    });
  }

  listDeliveries(params: {
    orgId: string;
    channelId?: string;
    limit?: number;
  }): NotificationDelivery[] {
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

    const rows = this.sql.all<DeliveryRow>(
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
}
