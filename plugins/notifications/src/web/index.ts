import type { Disposer } from "@agentx/plugin-sdk";
import type { UiSlotId } from "@agentx/protocol";
import type { ComponentType } from "react";
import { NOTIFICATIONS_PLUGIN_ID } from "../schema.ts";
import { NotificationsView, type NotificationsViewProps } from "./NotificationsView.tsx";

export {
  type BrowserNotificationPermission,
  type BrowserNotificationRuntime,
  browserNotificationPermission,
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
export { NotificationsView, type NotificationsViewProps } from "./NotificationsView.tsx";

export const notificationsWebManifest = {
  pluginId: NOTIFICATIONS_PLUGIN_ID,
  slot: "nav.projectViews" as const,
  viewId: "notifications",
  label: "Notifications",
  order: 40,
};

export interface WebPluginHostRegistrar {
  registerSlot(
    slotId: UiSlotId,
    entry: {
      id: string;
      pluginId: string;
      label: string;
      order?: number;
      component: ComponentType<NotificationsViewProps>;
    },
  ): Disposer;
}

export function registerNotificationsWebPlugin(host: WebPluginHostRegistrar): Disposer {
  return host.registerSlot(notificationsWebManifest.slot, {
    id: notificationsWebManifest.viewId,
    pluginId: notificationsWebManifest.pluginId,
    label: notificationsWebManifest.label,
    order: notificationsWebManifest.order,
    component: NotificationsView,
  });
}
