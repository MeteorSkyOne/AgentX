import type { Disposer } from "@agentx/plugin-sdk";
import { useSlotStore } from "@agentx/web-core";
import type { BrowserNotificationRuntime } from "./browser.ts";
import { NotificationsView } from "./NotificationsView.tsx";
import { createNotificationsWebRegistrar, type WebPluginHostRegistrar } from "./register.ts";

export {
  BrowserNotificationsCard,
  type BrowserNotificationsCardProps,
} from "./BrowserNotificationsCard.tsx";
export {
  type BrowserNotificationController,
  type BrowserNotificationEventEnvelope,
  type BrowserNotificationPermission,
  type BrowserNotificationRuntime,
  browserNotificationPermission,
  createBrowserNotificationController,
  isPageInactive,
  requestBrowserNotificationPermission,
  shouldShowBrowserInputRequestNotification,
  shouldShowBrowserMessageNotification,
  showAgentInputRequestBrowserNotification,
  showAgentMessageBrowserNotification,
} from "./browser.ts";
export { ChannelSettingsPanel, type ChannelSettingsPanelProps } from "./ChannelSettingsPanel.tsx";
export {
  createNotificationsClient,
  NotificationsApiError,
  type NotificationsClient,
} from "./client.ts";
export { InboxPanel, type InboxPanelProps } from "./InboxPanel.tsx";
export { NotificationInbox, type NotificationInboxProps } from "./NotificationInbox.tsx";
export { NotificationsView, type NotificationsViewProps } from "./NotificationsView.tsx";
export { notificationsWebManifest, type WebPluginHostRegistrar } from "./register.ts";
export {
  WebhookChannelsSection,
  type WebhookChannelsSectionProps,
} from "./WebhookChannelsSection.tsx";

const registerWithUi = createNotificationsWebRegistrar(NotificationsView, {
  getBadge: (key) => useSlotStore.getState().badges[key],
  setBadge: (key, value) => useSlotStore.getState().setBadge(key, value),
});

export function registerNotificationsWebPlugin(
  host: WebPluginHostRegistrar,
  runtime?: BrowserNotificationRuntime,
): Disposer {
  return registerWithUi(host, runtime);
}
