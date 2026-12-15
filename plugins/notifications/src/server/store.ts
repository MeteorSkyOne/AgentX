import type { PluginSqlHandle } from "@agentx/plugin-sdk";
import type { ConversationType } from "@agentx/protocol";
import { newId } from "@agentx/protocol";
import {
  DEFAULT_INBOX_LIMIT,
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
  type InboxItemRow,
  toNotificationItem,
  toStoredChannel,
} from "./store-mappers.ts";
import {
  countUnreadNotifications,
  listNotificationDeliveriesInStore,
  markAllNotificationsReadInStore,
  markNotificationReadInStore,
  markNotificationUnreadInStore,
} from "./store-queries.ts";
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

import { pruneNotificationsRetention, type RetentionPruneOptions } from "./retention.ts";

const AUTO_PRUNE_INTERVAL_MS = 60 * 60 * 1000;
const AUTO_PRUNE_WRITES_THRESHOLD = 100;

export class NotificationsStore {
  private readonly sql: PluginSqlHandle;
  private readonly providers: ReadonlyMap<string, NotifierProvider>;
  private lastPrunedAt = 0;
  private writesSincePrune = 0;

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

  recordNotificationAndClaimDeliveriesWithPrune(
    input: RecordNotificationInput,
  ): RecordAndClaimResult {
    const result = this.recordNotificationAndClaimDeliveries(input);
    if (result.created) {
      this.writesSincePrune += 1;
      if (
        this.writesSincePrune >= AUTO_PRUNE_WRITES_THRESHOLD ||
        input.createdAt - this.lastPrunedAt >= AUTO_PRUNE_INTERVAL_MS
      ) {
        try {
          this.pruneRetention(input.createdAt);
        } catch {
          // Best-effort retention pruning should not fail notification delivery
        }
      }
    }
    return result;
  }

  pruneRetention(
    now: number,
    options: RetentionPruneOptions = {},
  ): { deletedItems: number; deletedDeliveries: number } {
    const outcome = pruneNotificationsRetention(this.sql, now, options);
    this.lastPrunedAt = now;
    this.writesSincePrune = 0;
    return outcome;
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

  getUnreadCount(orgId: string, userId: string): number {
    return countUnreadNotifications(this.sql, orgId, userId);
  }

  markRead(params: {
    orgId: string;
    userId: string;
    notificationId: string;
    now: number;
  }): { item: NotificationItem; unreadCount: number } | null {
    return markNotificationReadInStore(this.sql, params);
  }

  markUnread(params: {
    orgId: string;
    userId: string;
    notificationId: string;
  }): { item: NotificationItem; unreadCount: number } | null {
    return markNotificationUnreadInStore(this.sql, params);
  }

  markAllRead(params: {
    orgId: string;
    userId: string;
    projectId?: string;
    beforeMs?: number;
    now: number;
  }): { markedCount: number; unreadCount: number } {
    return markAllNotificationsReadInStore(this.sql, params);
  }

  listDeliveries(params: {
    orgId: string;
    channelId?: string;
    limit?: number;
  }): NotificationDelivery[] {
    return listNotificationDeliveriesInStore(this.sql, params);
  }
}
