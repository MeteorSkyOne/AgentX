import type { Disposer } from "@agentx/plugin-sdk";
import type { UiSlotId } from "@agentx/protocol";
import type { ComponentType } from "react";
import { NOTIFICATION_CREATED_CUSTOM_EVENT, NOTIFICATIONS_PLUGIN_ID } from "../schema.ts";
import {
  type BrowserNotificationEventEnvelope,
  type BrowserNotificationRuntime,
  createBrowserNotificationController,
} from "./browser.ts";
import type { NotificationsViewProps } from "./NotificationsView.tsx";

export const notificationsWebManifest = {
  pluginId: NOTIFICATIONS_PLUGIN_ID,
  slot: "nav.projectViews" as const,
  viewId: "notifications",
  label: "Notifications",
  icon: "Bell",
  badgeKey: "notifications.unread",
  order: 40,
};

export interface WebPluginHostRegistrar {
  registerSlot(
    slotId: UiSlotId,
    entry: {
      id: string;
      pluginId: string;
      label: string;
      icon?: string;
      badgeKey?: string;
      order?: number;
      component: ComponentType<NotificationsViewProps>;
    },
  ): Disposer;
  onEvent?(listener: (event: BrowserNotificationEventEnvelope) => void): Disposer;
  onSessionReset?(listener: () => void): Disposer;
}

export interface NotificationsBadgeBridge {
  getBadge(key: string): number | string | undefined;
  setBadge(key: string, value: number | string | undefined): void;
}

export function isNotificationCreatedEvent(event: BrowserNotificationEventEnvelope): boolean {
  if (event.type !== "plugin.custom" || !event.payload || typeof event.payload !== "object") {
    return false;
  }
  const rec = event.payload as Record<string, unknown>;
  return rec.pluginId === NOTIFICATIONS_PLUGIN_ID && rec.name === NOTIFICATION_CREATED_CUSTOM_EVENT;
}

const PlaceholderView: ComponentType<NotificationsViewProps> = () => null;

export function createNotificationsWebRegistrar(
  viewComponent: ComponentType<NotificationsViewProps>,
  badgeBridge?: NotificationsBadgeBridge,
) {
  return function register(
    host: WebPluginHostRegistrar,
    runtime?: BrowserNotificationRuntime,
  ): Disposer {
    const disposeNavSlot = host.registerSlot(notificationsWebManifest.slot, {
      id: notificationsWebManifest.viewId,
      pluginId: notificationsWebManifest.pluginId,
      label: notificationsWebManifest.label,
      icon: notificationsWebManifest.icon,
      badgeKey: notificationsWebManifest.badgeKey,
      order: notificationsWebManifest.order,
      component: viewComponent,
    });

    const disposeSettingsSlot = host.registerSlot("settings.sections", {
      id: "notifications",
      pluginId: notificationsWebManifest.pluginId,
      label: "Notifications",
      icon: "Bell",
      order: 20,
      component: viewComponent,
    });

    const controller = createBrowserNotificationController(runtime);
    const disposeEvent = host.onEvent?.((event) => {
      controller.handleEvent(event);
      if (badgeBridge && isNotificationCreatedEvent(event)) {
        const current = badgeBridge.getBadge(notificationsWebManifest.badgeKey);
        const next = typeof current === "number" ? current + 1 : 1;
        badgeBridge.setBadge(notificationsWebManifest.badgeKey, next);
      }
    });
    const disposeReset = host.onSessionReset?.(() => {
      controller.reset();
      badgeBridge?.setBadge(notificationsWebManifest.badgeKey, undefined);
    });

    return () => {
      void disposeReset?.();
      void disposeEvent?.();
      controller.reset();
      badgeBridge?.setBadge(notificationsWebManifest.badgeKey, undefined);
      void disposeSettingsSlot();
      void disposeNavSlot();
    };
  };
}

export const registerNotificationsWebPluginHeadless =
  createNotificationsWebRegistrar(PlaceholderView);
