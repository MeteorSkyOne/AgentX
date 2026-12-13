import type { ConversationType } from "@agentx/protocol";
import {
  MAX_CHANNELS_PER_ORG,
  type NotificationChannel,
  type NotificationDelivery,
  type NotificationDeliveryStatus,
  type NotificationEventType,
  type NotificationItem,
} from "../schema.ts";
import type { StoredNotificationChannel } from "./webhook.ts";

export class ChannelLimitError extends Error {
  constructor(
    message = `Maximum of ${MAX_CHANNELS_PER_ORG} notification channels per organization reached`,
  ) {
    super(message);
    this.name = "ChannelLimitError";
  }
}

export class UnknownProviderError extends Error {
  constructor(type: string) {
    super(`Unsupported notification provider type: ${type}`);
    this.name = "UnknownProviderError";
  }
}

export interface ChannelRow {
  id: string;
  org_id: string;
  type: string;
  name: string;
  enabled: number;
  config_json: string;
  events_json: string;
  created_by: string;
  created_at: number;
  updated_at: number;
}

export interface InboxItemRow {
  id: string;
  org_id: string;
  dedupe_key: string;
  event_type: string;
  title: string;
  body: string;
  conversation_type: string | null;
  conversation_id: string | null;
  project_id: string | null;
  agent_id: string | null;
  message_id: string | null;
  run_id: string | null;
  question_id: string | null;
  created_at: number;
  read_at: number | null;
}

export interface DeliveryRow {
  id: string;
  org_id: string;
  notification_id: string;
  channel_id: string;
  channel_name: string;
  dedupe_key: string;
  event_type: string;
  status: string;
  http_status: number | null;
  error: string;
  created_at: number;
  updated_at: number;
}

export function parseJsonRecord(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // ignore malformed JSON
  }
  return {};
}

export function parseNotificationEvents(raw: string): NotificationEventType[] {
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return parsed.filter(
        (v): v is NotificationEventType =>
          v === "agent.message.created" || v === "agent.input.request",
      );
    }
  } catch {
    // ignore malformed JSON
  }
  return [];
}

export function toStoredChannel(row: ChannelRow): StoredNotificationChannel {
  return {
    id: row.id,
    orgId: row.org_id,
    type: row.type,
    name: row.name,
    enabled: row.enabled === 1,
    events: parseNotificationEvents(row.events_json),
    config: parseJsonRecord(row.config_json),
    createdBy: row.created_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function redactChannel(channel: StoredNotificationChannel): NotificationChannel {
  const url = typeof channel.config.url === "string" ? channel.config.url : "";
  const secret = typeof channel.config.secret === "string" ? channel.config.secret : "";
  return {
    id: channel.id,
    orgId: channel.orgId,
    type: channel.type,
    name: channel.name,
    enabled: channel.enabled,
    events: channel.events,
    url,
    secretConfigured: secret.length > 0,
    createdBy: channel.createdBy,
    createdAt: channel.createdAt,
    updatedAt: channel.updatedAt,
  };
}

export function toNotificationItem(row: InboxItemRow): NotificationItem {
  return {
    id: row.id,
    orgId: row.org_id,
    dedupeKey: row.dedupe_key,
    eventType: row.event_type as NotificationEventType,
    title: row.title,
    body: row.body,
    conversationType: (row.conversation_type as ConversationType | null) ?? null,
    conversationId: row.conversation_id ?? null,
    projectId: row.project_id ?? null,
    agentId: row.agent_id ?? null,
    messageId: row.message_id ?? null,
    runId: row.run_id ?? null,
    questionId: row.question_id ?? null,
    createdAt: row.created_at,
    read: row.read_at !== null,
    readAt: row.read_at ?? null,
  };
}

export function toDelivery(row: DeliveryRow): NotificationDelivery {
  return {
    id: row.id,
    orgId: row.org_id,
    notificationId: row.notification_id,
    channelId: row.channel_id,
    channelName: row.channel_name,
    dedupeKey: row.dedupe_key,
    eventType: row.event_type as NotificationEventType,
    status: row.status as NotificationDeliveryStatus,
    httpStatus: row.http_status ?? null,
    error: row.error ?? "",
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}
