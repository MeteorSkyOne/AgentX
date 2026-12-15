import { definePlugin } from "@agentx/plugin-sdk";
import { NOTIFICATION_CREATED_CUSTOM_EVENT, NOTIFICATIONS_PLUGIN_ID } from "../schema.ts";
import { NotificationsDispatcher } from "./dispatcher.ts";
import { NOTIFICATIONS_MIGRATIONS } from "./migrations.ts";
import { createNotificationsRouter } from "./routes.ts";
import { NotificationsStore } from "./store.ts";
import {
  DEFAULT_WEBHOOK_TIMEOUT_MS,
  type FetchLike,
  type NotifierProvider,
  WebhookNotifierProvider,
} from "./webhook.ts";

export {
  NotificationsDispatcher,
  type NotificationsDispatcherOptions,
} from "./dispatcher.ts";
export { notificationsV1Migrator } from "./migrate-v1.ts";
export { NOTIFICATIONS_MIGRATIONS } from "./migrations.ts";
export {
  createNotificationsRouter,
  NotificationsHttpError,
  type NotificationsRoutes,
} from "./routes.ts";
export {
  ChannelLimitError,
  type ClaimedDelivery,
  NotificationsStore,
  type RecordAndClaimResult,
  type RecordNotificationInput,
  redactChannel,
  UnknownProviderError,
} from "./store.ts";
export {
  DEFAULT_WEBHOOK_TIMEOUT_MS,
  type FetchLike,
  hasWebhookURLPlaceholder,
  NotificationValidationError,
  type NotifierDeliveryContext,
  type NotifierDeliveryResult,
  type NotifierProvider,
  normalizeSnippet,
  renderWebhookURL,
  type StoredNotificationChannel,
  sanitizeDeliveryErrorMessage,
  serializeCompactWebhookPayload,
  signWebhookPayload,
  truncateCodePoints,
  validateWebhookURL,
  WEBHOOK_MESSAGE_BODY_LIMIT,
  WEBHOOK_PAYLOAD_BYTE_LIMIT,
  WEBHOOK_URL_BODY_LIMIT,
  WebhookDeliveryError,
  type WebhookInputRequestPayload,
  type WebhookNotificationPayload,
  WebhookNotifierProvider,
} from "./webhook.ts";

export interface NotificationsPluginOptions {
  now?: () => number;
  fetchImpl?: FetchLike;
  webhookTimeoutMs?: number;
  drainGraceMs?: number;
  providers?: readonly NotifierProvider[];
}

export function createNotificationsPlugin(options: NotificationsPluginOptions = {}) {
  return definePlugin({
    manifest: {
      id: NOTIFICATIONS_PLUGIN_ID,
      name: "Notifications",
      version: "2.0.0",
      description:
        "Org-scoped webhook channels, deduplicated notification inbox, per-user read state, and extensible notifier providers",
      inject: { required: ["httpRouterRegistry", "chat", "auth", "db"], optional: [] },
      permissions: [
        "http:routes",
        "chat:read",
        "agents:read",
        "db:tables",
        "events:subscribe",
        "events:emit",
      ],
      contributes: {
        uiSlots: ["nav.projectViews"],
      },
    },
    async setup(ctx) {
      const routers = ctx.service("httpRouterRegistry");
      const chat = ctx.service("chat");
      const auth = ctx.service("auth");
      const db = ctx.service("db");
      const now = options.now ?? (() => Date.now());

      const sql = db.forPlugin(ctx.pluginId);
      sql.migrate(NOTIFICATIONS_MIGRATIONS);

      const providerMap = new Map<string, NotifierProvider>();
      providerMap.set(
        "webhook",
        new WebhookNotifierProvider({ fetchImpl: options.fetchImpl, now }),
      );
      for (const extra of options.providers ?? []) {
        providerMap.set(extra.type, extra);
      }

      const store = new NotificationsStore(sql, providerMap);
      store.recoverInterruptedDeliveries(now());
      store.pruneRetention(now());

      const dispatcher = new NotificationsDispatcher({
        chat,
        store,
        logger: ctx.logger,
        now,
        webhookTimeoutMs: options.webhookTimeoutMs ?? DEFAULT_WEBHOOK_TIMEOUT_MS,
        drainGraceMs: options.drainGraceMs,
        emitNotificationCreated: (event) => {
          void Promise.resolve(
            ctx.events.emit("plugin.custom", {
              pluginId: ctx.pluginId,
              name: NOTIFICATION_CREATED_CUSTOM_EVENT,
              orgId: event.orgId,
              ...(event.conversationType ? { conversationType: event.conversationType } : {}),
              ...(event.conversationId ? { conversationId: event.conversationId } : {}),
              data: event,
            }),
          ).catch((err) => {
            ctx.logger.warn("notifications: failed to emit notification.created custom event", {
              notificationId: event.id,
              error: err instanceof Error ? err.message : String(err),
            });
          });
        },
      });

      ctx.onQuiesce(() => {
        dispatcher.quiesce();
      });
      ctx.onDrain(async () => {
        await dispatcher.drain();
      });

      await ctx.effect(() => dispatcher.arm());
      ctx.events.on("message.created", (payload) => {
        dispatcher.onMessageCreated(payload);
      });
      ctx.events.on("run.input_request", (payload) => {
        dispatcher.onRunInputRequest(payload);
      });

      const routes = createNotificationsRouter(auth, store, dispatcher, now);
      await ctx.effect(() => routers.register(ctx.pluginId, routes));
    },
  });
}

export const notificationsPlugin = createNotificationsPlugin();

export default notificationsPlugin;
