import { Button } from "@agentx/web-core/ui";
import { Bell } from "lucide-react";
import type { NotificationEventType } from "../schema.ts";
import { BrowserNotificationsCard } from "./BrowserNotificationsCard.tsx";
import { NotificationInbox } from "./NotificationInbox.tsx";
import { useNotificationsController } from "./useNotificationsController.ts";
import { WebhookChannelsSection } from "./WebhookChannelsSection.tsx";

export interface NotificationsViewProps {
  token?: string | null;
  orgId?: string | null;
  projectId?: string | null;
}

export function NotificationsView({ token = null, orgId = null }: NotificationsViewProps) {
  const ctrl = useNotificationsController(token, orgId);

  if (!token || !orgId) {
    return (
      <div
        data-testid="notifications-view"
        className="flex h-full flex-col items-center justify-center gap-3 bg-background p-6 text-sm text-muted-foreground"
      >
        <Bell className="h-9 w-9 opacity-60" />
        <span>Select an organization to view notifications.</span>
      </div>
    );
  }

  return (
    <div
      data-testid="notifications-view"
      className="mx-auto grid max-w-4xl gap-4 bg-background p-4 text-foreground md:p-5"
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="font-display text-lg font-bold">Notifications</h2>
          <p className="text-xs text-muted-foreground">
            Agent alerts, unread inbox tracking, and organization webhook channels.
          </p>
        </div>

        <div className="inline-flex rounded-xl border-2 border-border bg-muted/50 p-0.5">
          <Button
            type="button"
            variant={ctrl.tab === "inbox" ? "secondary" : "ghost"}
            size="sm"
            className="h-8 rounded-lg px-3 text-xs"
            onClick={() => ctrl.setTab("inbox")}
            data-testid="notifications-tab-inbox"
          >
            Inbox ({ctrl.unreadCount})
          </Button>
          {ctrl.canManageChannels ? (
            <Button
              type="button"
              variant={ctrl.tab === "channels" ? "secondary" : "ghost"}
              size="sm"
              className="h-8 rounded-lg px-3 text-xs"
              onClick={() => ctrl.setTab("channels")}
              data-testid="notifications-tab-channels"
            >
              Channels ({ctrl.channels.length})
            </Button>
          ) : null}
        </div>
      </div>

      <BrowserNotificationsCard permission={ctrl.browserPerm} onEnable={ctrl.enableBrowserAlerts} />

      {ctrl.errorMessage ? (
        <div
          role="alert"
          className="rounded-xl border-2 border-destructive/40 bg-destructive/10 px-3 py-2 text-xs font-semibold text-destructive"
        >
          {ctrl.errorMessage}
        </div>
      ) : null}

      {ctrl.statusMessage ? (
        <div
          role="status"
          className="rounded-xl border-2 border-emerald-500/40 bg-emerald-500/10 px-3 py-2 text-xs font-semibold text-emerald-700 dark:text-emerald-300"
        >
          {ctrl.statusMessage}
        </div>
      ) : null}

      {ctrl.tab === "inbox" ? (
        <NotificationInbox
          items={ctrl.items}
          unreadCount={ctrl.unreadCount}
          totalCount={ctrl.totalCount}
          unreadOnly={ctrl.unreadOnly}
          busy={ctrl.busy}
          onToggleUnreadOnly={ctrl.toggleUnreadOnly}
          onRefresh={() => {
            void ctrl.refreshAll();
          }}
          onMarkAllRead={() => {
            void ctrl.runMutation("Mark all read", () => ctrl.client.markAllRead(orgId, {}));
          }}
          onMarkRead={(id) => {
            void ctrl.runMutation("Mark read", () => ctrl.client.markRead(orgId, id));
          }}
          onMarkUnread={(id) => {
            void ctrl.runMutation("Mark unread", () => ctrl.client.markUnread(orgId, id));
          }}
        />
      ) : (
        <WebhookChannelsSection
          channels={ctrl.channels}
          deliveries={ctrl.deliveries}
          busy={ctrl.busy}
          onCreateChannel={(input: {
            name: string;
            url: string;
            secret: string;
            enabled: boolean;
            events: NotificationEventType[];
          }) =>
            ctrl.runMutation(
              "Create channel",
              () => ctrl.client.createChannel(orgId, input),
              (ch) => `Created channel "${ch.name}"`,
            )
          }
          onToggleChannel={(ch) => {
            void ctrl.runMutation("Update channel", () =>
              ctrl.client.updateChannel(orgId, ch.id, { enabled: !ch.enabled }),
            );
          }}
          onTestChannel={(channelId) => {
            void ctrl.runMutation(
              "Test webhook",
              () => ctrl.client.testChannel(orgId, channelId),
              (res) => `Test webhook delivered (HTTP ${res.statusCode})`,
            );
          }}
          onDeleteChannel={(channelId) => {
            void ctrl.runMutation("Delete channel", () =>
              ctrl.client.deleteChannel(orgId, channelId),
            );
          }}
        />
      )}
    </div>
  );
}
