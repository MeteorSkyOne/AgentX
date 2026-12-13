import { z } from "zod";

const ConversationTypeSchema = z.enum(["channel", "thread", "dm"]);
const NonEmptyIdSchema = z.string().min(1);
const TimestampMsSchema = z.number().int().nonnegative();

export const NOTIFICATIONS_PLUGIN_ID = "notifications";
export const NOTIFICATION_CREATED_CUSTOM_EVENT = "notification.created";

export const NOTIFICATION_EVENT_TYPES = ["agent.message.created", "agent.input.request"] as const;
export const NotificationEventTypeSchema = z.enum(NOTIFICATION_EVENT_TYPES);
export type NotificationEventType = z.infer<typeof NotificationEventTypeSchema>;

export const NOTIFICATION_DELIVERY_STATUSES = ["pending", "delivered", "failed"] as const;
export const NotificationDeliveryStatusSchema = z.enum(NOTIFICATION_DELIVERY_STATUSES);
export type NotificationDeliveryStatus = z.infer<typeof NotificationDeliveryStatusSchema>;

export const MAX_CHANNELS_PER_ORG = 50;
export const MAX_WEBHOOK_URL_LENGTH = 2048;
export const MAX_WEBHOOK_SECRET_LENGTH = 512;
export const DEFAULT_INBOX_LIMIT = 50;
export const MAX_INBOX_LIMIT = 200;
export const DEFAULT_DELIVERIES_LIMIT = 50;
export const MAX_DELIVERIES_LIMIT = 200;

export const NotificationChannelSchema = z.object({
  id: NonEmptyIdSchema,
  orgId: NonEmptyIdSchema,
  type: z.string().min(1),
  name: z.string().min(1),
  enabled: z.boolean(),
  events: z.array(NotificationEventTypeSchema),
  url: z.string(),
  secretConfigured: z.boolean(),
  createdBy: z.string(),
  createdAt: TimestampMsSchema,
  updatedAt: TimestampMsSchema,
});
export type NotificationChannel = z.infer<typeof NotificationChannelSchema>;

export const CreateNotificationChannelInputSchema = z.object({
  type: z.string().trim().min(1).max(64).default("webhook"),
  name: z.string().trim().min(1).max(120),
  enabled: z.boolean().default(true),
  url: z.string().trim().max(MAX_WEBHOOK_URL_LENGTH).optional(),
  secret: z.string().max(MAX_WEBHOOK_SECRET_LENGTH).optional(),
  events: z
    .array(NotificationEventTypeSchema)
    .min(1)
    .default(["agent.message.created", "agent.input.request"]),
  config: z.record(z.unknown()).optional(),
});
export type CreateNotificationChannelInput = z.infer<typeof CreateNotificationChannelInputSchema>;

export const UpdateNotificationChannelInputSchema = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  enabled: z.boolean().optional(),
  url: z.string().trim().max(MAX_WEBHOOK_URL_LENGTH).optional(),
  secret: z.string().max(MAX_WEBHOOK_SECRET_LENGTH).nullable().optional(),
  events: z.array(NotificationEventTypeSchema).min(1).optional(),
  config: z.record(z.unknown()).optional(),
});
export type UpdateNotificationChannelInput = z.infer<typeof UpdateNotificationChannelInputSchema>;

export const NotificationItemSchema = z.object({
  id: NonEmptyIdSchema,
  orgId: NonEmptyIdSchema,
  dedupeKey: z.string().min(1),
  eventType: NotificationEventTypeSchema,
  title: z.string(),
  body: z.string(),
  conversationType: ConversationTypeSchema.nullable(),
  conversationId: z.string().nullable(),
  projectId: z.string().nullable(),
  agentId: z.string().nullable(),
  messageId: z.string().nullable(),
  runId: z.string().nullable(),
  questionId: z.string().nullable(),
  createdAt: TimestampMsSchema,
  read: z.boolean(),
  readAt: TimestampMsSchema.nullable(),
});
export type NotificationItem = z.infer<typeof NotificationItemSchema>;

export const NotificationInboxResponseSchema = z.object({
  items: z.array(NotificationItemSchema),
  unreadCount: z.number().int().nonnegative(),
  totalCount: z.number().int().nonnegative(),
  canManageChannels: z.boolean().optional(),
});
export type NotificationInboxResponse = z.infer<typeof NotificationInboxResponseSchema>;

export const MarkReadAllInputSchema = z.object({
  projectId: NonEmptyIdSchema.optional(),
  beforeMs: TimestampMsSchema.optional(),
});
export type MarkReadAllInput = z.infer<typeof MarkReadAllInputSchema>;

export const NotificationDeliverySchema = z.object({
  id: NonEmptyIdSchema,
  orgId: NonEmptyIdSchema,
  notificationId: NonEmptyIdSchema,
  channelId: NonEmptyIdSchema,
  channelName: z.string(),
  dedupeKey: z.string(),
  eventType: NotificationEventTypeSchema,
  status: NotificationDeliveryStatusSchema,
  httpStatus: z.number().int().nullable(),
  error: z.string(),
  createdAt: TimestampMsSchema,
  updatedAt: TimestampMsSchema,
});
export type NotificationDelivery = z.infer<typeof NotificationDeliverySchema>;

export const TestNotificationChannelResponseSchema = z.object({
  ok: z.literal(true),
  deliveryId: NonEmptyIdSchema,
  statusCode: z.number().int(),
});
export type TestNotificationChannelResponse = z.infer<typeof TestNotificationChannelResponseSchema>;

export const NotificationCreatedEventDataSchema = z.object({
  id: NonEmptyIdSchema,
  orgId: NonEmptyIdSchema,
  dedupeKey: z.string().min(1),
  eventType: NotificationEventTypeSchema,
  title: z.string(),
  body: z.string(),
  conversationType: ConversationTypeSchema.nullable(),
  conversationId: z.string().nullable(),
  projectId: z.string().nullable(),
  agentId: z.string().nullable(),
  messageId: z.string().nullable(),
  runId: z.string().nullable(),
  questionId: z.string().nullable(),
  createdAt: TimestampMsSchema,
});
export type NotificationCreatedEventData = z.infer<typeof NotificationCreatedEventDataSchema>;

export function isNotificationSuppressed(metadata: Record<string, unknown> | undefined): boolean {
  if (!metadata) return false;
  return metadata.suppressNotifications === true || metadata.suppress_notifications === true;
}

export function isTeamDiscussionMetadata(metadata: Record<string, unknown> | undefined): boolean {
  if (!metadata) return false;
  const team = metadata.team;
  if (!team || typeof team !== "object" || Array.isArray(team)) return false;
  const rec = team as Record<string, unknown>;
  const sessionId =
    typeof rec.sessionId === "string"
      ? rec.sessionId.trim()
      : typeof rec.session_id === "string"
        ? rec.session_id.trim()
        : "";
  const phase = typeof rec.phase === "string" ? rec.phase.trim() : "";
  return sessionId.length > 0 && phase !== "summary";
}
