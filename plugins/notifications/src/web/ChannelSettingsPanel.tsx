import { useRef, useState } from "react";
import type {
  NotificationChannel,
  NotificationDelivery,
  NotificationEventType,
} from "../schema.ts";
import { browserNotificationPermission, requestBrowserNotificationPermission } from "./browser.ts";

export interface ChannelSettingsPanelProps {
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

export function ChannelSettingsPanel({
  channels,
  deliveries,
  busy,
  onCreateChannel,
  onToggleChannel,
  onTestChannel,
  onDeleteChannel,
}: ChannelSettingsPanelProps) {
  const [name, setName] = useState("");
  const [url, setUrl] = useState("");
  const [secret, setSecret] = useState("");
  const [enabled, setEnabled] = useState(true);
  const [notifyMessages, setNotifyMessages] = useState(true);
  const [notifyInput, setNotifyInput] = useState(true);
  const [browserPerm, setBrowserPerm] = useState(() => browserNotificationPermission());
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
    <section data-testid="notifications-channels-panel" style={{ display: "grid", gap: 16 }}>
      <div
        style={{
          border: "1px solid #e5e7eb",
          borderRadius: 6,
          padding: 12,
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
        }}
      >
        <div>
          <strong>Browser Notifications</strong>
          <div style={{ fontSize: 12, color: "#6b7280" }}>Permission: {browserPerm}</div>
        </div>
        <button
          type="button"
          disabled={browserPerm !== "default"}
          onClick={async () => {
            const next = await requestBrowserNotificationPermission();
            setBrowserPerm(next);
          }}
        >
          Enable Browser Alerts
        </button>
      </div>

      <form
        onSubmit={handleSubmit}
        data-testid="notifications-channel-form"
        style={{
          border: "1px solid #e5e7eb",
          borderRadius: 6,
          padding: 12,
          display: "grid",
          gap: 8,
        }}
      >
        <strong>Add Webhook Channel</strong>
        <div style={{ display: "grid", gap: 6 }}>
          <input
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
          <input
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
          <input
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

        <div style={{ display: "flex", gap: 14, flexWrap: "wrap", fontSize: 13 }}>
          <label style={{ display: "inline-flex", gap: 4, alignItems: "center" }}>
            <input
              type="checkbox"
              checked={enabled}
              onChange={(e) => {
                draftRevisionRef.current += 1;
                setEnabled(e.target.checked);
              }}
            />
            Enabled
          </label>
          <label style={{ display: "inline-flex", gap: 4, alignItems: "center" }}>
            <input
              type="checkbox"
              checked={notifyMessages}
              onChange={(e) => {
                draftRevisionRef.current += 1;
                setNotifyMessages(e.target.checked);
              }}
            />
            Agent replies
          </label>
          <label style={{ display: "inline-flex", gap: 4, alignItems: "center" }}>
            <input
              type="checkbox"
              checked={notifyInput}
              onChange={(e) => {
                draftRevisionRef.current += 1;
                setNotifyInput(e.target.checked);
              }}
            />
            Input requests
          </label>
        </div>

        <div>
          <button
            type="submit"
            disabled={busy || !name.trim() || (!notifyMessages && !notifyInput)}
          >
            Create Channel
          </button>
        </div>
      </form>

      <div style={{ display: "grid", gap: 8 }}>
        <strong>Configured Channels ({channels.length})</strong>
        {channels.length === 0 ? (
          <div style={{ color: "#6b7280", fontSize: 13 }}>No webhook channels configured.</div>
        ) : (
          channels.map((ch) => (
            <div
              key={ch.id}
              data-testid={`notification-channel-${ch.id}`}
              style={{
                border: "1px solid #e5e7eb",
                borderRadius: 6,
                padding: 10,
                display: "flex",
                justifyContent: "space-between",
                gap: 12,
                alignItems: "center",
              }}
            >
              <div style={{ minWidth: 0 }}>
                <div style={{ fontWeight: 600 }}>
                  {ch.name} ({ch.enabled ? "Enabled" : "Disabled"})
                </div>
                <div style={{ fontSize: 12, color: "#4b5563", wordBreak: "break-all" }}>
                  {ch.url || "(no URL)"}
                </div>
                <div style={{ fontSize: 12, color: "#6b7280" }}>
                  Events: {ch.events.join(", ")} · Secret:{" "}
                  {ch.secretConfigured ? "Configured" : "None"}
                </div>
              </div>
              <div style={{ display: "flex", gap: 6, flexShrink: 0 }}>
                <button type="button" onClick={() => onToggleChannel(ch)} disabled={busy}>
                  {ch.enabled ? "Disable" : "Enable"}
                </button>
                <button type="button" onClick={() => onTestChannel(ch.id)} disabled={busy}>
                  Test
                </button>
                <button type="button" onClick={() => onDeleteChannel(ch.id)} disabled={busy}>
                  Delete
                </button>
              </div>
            </div>
          ))
        )}
      </div>

      <div style={{ display: "grid", gap: 6 }}>
        <strong>Recent Deliveries ({deliveries.length})</strong>
        {deliveries.length === 0 ? (
          <div style={{ color: "#6b7280", fontSize: 13 }}>No webhook deliveries yet.</div>
        ) : (
          <div style={{ display: "grid", gap: 4 }}>
            {deliveries.map((d) => (
              <div
                key={d.id}
                data-testid={`notification-delivery-${d.id}`}
                style={{
                  fontSize: 12,
                  padding: "6px 8px",
                  border: "1px solid #e5e7eb",
                  borderRadius: 4,
                  display: "flex",
                  justifyContent: "space-between",
                  gap: 8,
                }}
              >
                <span>
                  <strong>{d.channelName}</strong> · {d.eventType} · {d.status}
                  {d.httpStatus ? ` (${d.httpStatus})` : ""}
                  {d.error ? ` — ${d.error}` : ""}
                </span>
                <span style={{ color: "#6b7280" }}>{d.dedupeKey}</span>
              </div>
            ))}
          </div>
        )}
      </div>
    </section>
  );
}
