import { Badge, Button, Card, Input } from "@agentx/web-core/ui";
import { Plus, Send, Trash2, Webhook } from "lucide-react";
import { useRef, useState } from "react";
import type {
  NotificationChannel,
  NotificationDelivery,
  NotificationEventType,
} from "../schema.ts";

export interface WebhookChannelsSectionProps {
  channels: NotificationChannel[];
  deliveries: NotificationDelivery[];
  busy: boolean;
  onCreateChannel: (input: {
    name: string;
    url: string;
    secret: string;
    enabled: boolean;
    events: NotificationEventType[];
  }) => Promise<boolean>;
  onToggleChannel: (channel: NotificationChannel) => void;
  onTestChannel: (channelId: string) => void;
  onDeleteChannel: (channelId: string) => void;
}

export function WebhookChannelsSection({
  channels,
  deliveries,
  busy,
  onCreateChannel,
  onToggleChannel,
  onTestChannel,
  onDeleteChannel,
}: WebhookChannelsSectionProps) {
  const [name, setName] = useState("");
  const [url, setUrl] = useState("");
  const [secret, setSecret] = useState("");
  const [enabled, setEnabled] = useState(true);
  const [notifyMessages, setNotifyMessages] = useState(true);
  const [notifyInput, setNotifyInput] = useState(true);
  const draftRevisionRef = useRef(0);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const events: NotificationEventType[] = [];
    if (notifyMessages) events.push("agent.message.created");
    if (notifyInput) events.push("agent.input.request");
    if (events.length === 0) return;

    const submittedRevision = draftRevisionRef.current;
    const ok = await onCreateChannel({
      name: name.trim(),
      url: url.trim(),
      secret,
      enabled,
      events,
    });
    if (ok && draftRevisionRef.current === submittedRevision) {
      setName("");
      setUrl("");
      setSecret("");
      setEnabled(true);
      setNotifyMessages(true);
      setNotifyInput(true);
    }
  };

  return (
    <section data-testid="notifications-channels-panel" className="grid gap-4">
      <Card className="p-4">
        <form
          onSubmit={handleSubmit}
          data-testid="notifications-channel-form"
          className="grid gap-3"
        >
          <div className="flex items-center gap-2">
            <Webhook className="h-4 w-4 text-primary" />
            <strong className="font-display text-sm font-bold">Add Webhook Channel</strong>
          </div>

          <div className="grid gap-2">
            <Input
              type="text"
              placeholder="Channel name (e.g. Ops Webhook)"
              aria-label="Webhook name"
              value={name}
              onChange={(e) => {
                draftRevisionRef.current += 1;
                setName(e.target.value);
              }}
              required
            />
            <Input
              type="text"
              placeholder="Webhook URL (supports ${title} and ${body})"
              aria-label="Webhook URL"
              value={url}
              onChange={(e) => {
                draftRevisionRef.current += 1;
                setUrl(e.target.value);
              }}
              required={enabled}
            />
            <Input
              type="password"
              placeholder="Optional HMAC signing secret"
              aria-label="Webhook secret"
              value={secret}
              onChange={(e) => {
                draftRevisionRef.current += 1;
                setSecret(e.target.value);
              }}
            />
          </div>

          <div className="flex flex-wrap gap-4 text-xs font-medium text-foreground">
            <label className="inline-flex cursor-pointer items-center gap-1.5">
              <input
                type="checkbox"
                checked={enabled}
                onChange={(e) => {
                  draftRevisionRef.current += 1;
                  setEnabled(e.target.checked);
                }}
                className="h-4 w-4 rounded border-border accent-primary"
              />
              Enabled
            </label>
            <label className="inline-flex cursor-pointer items-center gap-1.5">
              <input
                type="checkbox"
                checked={notifyMessages}
                onChange={(e) => {
                  draftRevisionRef.current += 1;
                  setNotifyMessages(e.target.checked);
                }}
                className="h-4 w-4 rounded border-border accent-primary"
              />
              Agent replies
            </label>
            <label className="inline-flex cursor-pointer items-center gap-1.5">
              <input
                type="checkbox"
                checked={notifyInput}
                onChange={(e) => {
                  draftRevisionRef.current += 1;
                  setNotifyInput(e.target.checked);
                }}
                className="h-4 w-4 rounded border-border accent-primary"
              />
              Input requests
            </label>
          </div>

          <div>
            <Button
              type="submit"
              size="sm"
              disabled={busy || !name.trim() || (!notifyMessages && !notifyInput)}
            >
              <Plus className="h-3.5 w-3.5" />
              Create Channel
            </Button>
          </div>
        </form>
      </Card>

      <div className="grid gap-2">
        <strong className="font-display text-sm font-bold">
          Configured Channels ({channels.length})
        </strong>
        {channels.length === 0 ? (
          <Card className="p-4 text-xs text-muted-foreground">No webhook channels configured.</Card>
        ) : (
          channels.map((ch) => (
            <Card
              key={ch.id}
              data-testid={`notification-channel-${ch.id}`}
              className="flex-row flex-wrap items-center justify-between gap-3 p-3.5"
            >
              <div className="min-w-0 flex-1 space-y-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-semibold text-foreground">
                    {ch.name} ({ch.enabled ? "Enabled" : "Disabled"})
                  </span>
                  <Badge
                    variant={ch.secretConfigured ? "secondary" : "outline"}
                    className="text-[10px]"
                  >
                    Secret: {ch.secretConfigured ? "Configured" : "None"}
                  </Badge>
                </div>
                <div className="font-mono text-xs break-all text-muted-foreground">
                  {ch.url || "(no URL)"}
                </div>
                <div className="text-[11px] text-muted-foreground">
                  Events: {ch.events.join(", ")}
                </div>
              </div>
              <div className="flex shrink-0 items-center gap-1.5">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => onToggleChannel(ch)}
                  disabled={busy}
                >
                  {ch.enabled ? "Disable" : "Enable"}
                </Button>
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  onClick={() => onTestChannel(ch.id)}
                  disabled={busy}
                >
                  <Send className="h-3 w-3" />
                  Test
                </Button>
                <Button
                  type="button"
                  variant="destructive"
                  size="sm"
                  onClick={() => onDeleteChannel(ch.id)}
                  disabled={busy}
                >
                  <Trash2 className="h-3 w-3" />
                  Delete
                </Button>
              </div>
            </Card>
          ))
        )}
      </div>

      <div className="grid gap-2">
        <strong className="font-display text-sm font-bold">
          Recent Deliveries ({deliveries.length})
        </strong>
        {deliveries.length === 0 ? (
          <Card className="p-4 text-xs text-muted-foreground">No webhook deliveries yet.</Card>
        ) : (
          <div className="grid gap-1.5">
            {deliveries.map((d) => (
              <Card
                key={d.id}
                data-testid={`notification-delivery-${d.id}`}
                className="flex-row flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs"
              >
                <span>
                  <strong className="text-foreground">{d.channelName}</strong> · {d.eventType} ·{" "}
                  <span
                    className={
                      d.status === "failed"
                        ? "font-semibold text-destructive"
                        : "font-semibold text-emerald-600 dark:text-emerald-400"
                    }
                  >
                    {d.status}
                    {d.httpStatus ? ` (${d.httpStatus})` : ""}
                  </span>
                  {d.error ? ` — ${d.error}` : ""}
                </span>
                <code className="font-mono text-[11px] text-muted-foreground">{d.dedupeKey}</code>
              </Card>
            ))}
          </div>
        )}
      </div>
    </section>
  );
}
