import { Badge, Button, Card } from "@agentx/web-core/ui";
import { Bell, BellRing } from "lucide-react";
import type { BrowserNotificationPermission } from "./browser.ts";

export interface BrowserNotificationsCardProps {
  permission: BrowserNotificationPermission;
  onEnable: () => Promise<void> | void;
}

export function BrowserNotificationsCard({ permission, onEnable }: BrowserNotificationsCardProps) {
  const variant =
    permission === "granted" ? "default" : permission === "denied" ? "destructive" : "secondary";

  return (
    <Card
      data-testid="notifications-browser-permission"
      className="flex-row flex-wrap items-center justify-between gap-3 p-3.5"
    >
      <div className="flex items-start gap-2.5">
        <div className="mt-0.5 rounded-lg border border-border bg-muted p-1.5 text-primary">
          {permission === "granted" ? (
            <BellRing className="h-4 w-4" />
          ) : (
            <Bell className="h-4 w-4" />
          )}
        </div>
        <div>
          <div className="flex items-center gap-2">
            <strong className="font-display text-sm font-bold text-foreground">
              Browser Notifications
            </strong>
            <Badge variant={variant} className="text-[10px]">
              Permission: {permission}
            </Badge>
          </div>
          <p className="text-xs text-muted-foreground">
            Receive desktop alerts for agent replies and input requests while the tab is inactive.
          </p>
        </div>
      </div>

      <Button
        type="button"
        variant="outline"
        size="sm"
        disabled={permission !== "default"}
        onClick={() => void onEnable()}
      >
        Enable Browser Alerts
      </Button>
    </Card>
  );
}
