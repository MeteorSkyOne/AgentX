import { Badge, Button, Card, cn } from "@agentx/web-core/ui";
import { CheckCheck, Inbox, RefreshCw } from "lucide-react";
import type { NotificationItem } from "../schema.ts";

export interface NotificationInboxProps {
  items: NotificationItem[];
  unreadCount: number;
  totalCount: number;
  unreadOnly: boolean;
  busy: boolean;
  onToggleUnreadOnly: (next: boolean) => void;
  onRefresh: () => void;
  onMarkAllRead: () => void;
  onMarkRead: (id: string) => void;
  onMarkUnread: (id: string) => void;
}

function formatTime(ms: number): string {
  try {
    return new Date(ms).toLocaleString();
  } catch {
    return String(ms);
  }
}

export function NotificationInbox({
  items,
  unreadCount,
  totalCount,
  unreadOnly,
  busy,
  onToggleUnreadOnly,
  onRefresh,
  onMarkAllRead,
  onMarkRead,
  onMarkUnread,
}: NotificationInboxProps) {
  return (
    <section data-testid="notifications-inbox-panel" className="grid gap-3">
      <Card className="flex-row flex-wrap items-center justify-between gap-3 p-3">
        <div className="flex flex-wrap items-center gap-3 text-xs">
          <Badge
            variant={unreadCount > 0 ? "default" : "secondary"}
            data-testid="notifications-unread-count"
          >
            Unread: {unreadCount}
          </Badge>
          <span
            className="font-medium text-muted-foreground"
            data-testid="notifications-total-count"
          >
            Total: {totalCount}
          </span>
          <label className="inline-flex cursor-pointer items-center gap-1.5 text-xs font-medium text-foreground">
            <input
              type="checkbox"
              checked={unreadOnly}
              onChange={(e) => onToggleUnreadOnly(e.target.checked)}
              aria-label="Unread only"
              className="h-4 w-4 rounded border-border accent-primary"
            />
            Unread only
          </label>
        </div>

        <div className="flex items-center gap-2">
          <Button type="button" variant="outline" size="sm" onClick={onRefresh} disabled={busy}>
            <RefreshCw className="h-3.5 w-3.5" />
            Refresh
          </Button>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            onClick={onMarkAllRead}
            disabled={busy || unreadCount === 0}
            data-testid="notifications-mark-all-read"
          >
            <CheckCheck className="h-3.5 w-3.5" />
            Mark all read
          </Button>
        </div>
      </Card>

      {items.length === 0 ? (
        <Card className="items-center justify-center gap-2 border-dashed py-8 text-center text-sm text-muted-foreground">
          <Inbox className="h-8 w-8 opacity-60" />
          <span>{unreadOnly ? "No unread notifications." : "No notifications yet."}</span>
        </Card>
      ) : (
        <div className="grid gap-2">
          {items.map((item) => (
            <Card
              key={item.id}
              data-testid={`notification-item-${item.id}`}
              data-read={item.read ? "true" : "false"}
              className={cn(
                "flex-row items-start justify-between gap-3 border-l-4 p-3.5",
                item.read ? "border-l-border bg-muted/35" : "border-l-primary bg-card",
              )}
            >
              <div className="grid min-w-0 gap-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className={cn("text-sm", item.read ? "font-medium" : "font-bold")}>
                    {item.title}
                  </span>
                  <Badge variant="outline" className="text-[10px]">
                    {item.eventType}
                  </Badge>
                  <span className="text-[11px] text-muted-foreground">
                    {formatTime(item.createdAt)}
                  </span>
                </div>
                <p className="text-sm break-words text-foreground/90">{item.body}</p>
              </div>

              <div className="shrink-0">
                {item.read ? (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={() => onMarkUnread(item.id)}
                    disabled={busy}
                  >
                    Mark unread
                  </Button>
                ) : (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => onMarkRead(item.id)}
                    disabled={busy}
                  >
                    Mark read
                  </Button>
                )}
              </div>
            </Card>
          ))}
        </div>
      )}
    </section>
  );
}
