import type { NotificationItem } from "../schema.ts";

export interface InboxPanelProps {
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

export function InboxPanel({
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
}: InboxPanelProps) {
  return (
    <section data-testid="notifications-inbox-panel" style={{ display: "grid", gap: 12 }}>
      <div
        style={{
          display: "flex",
          flexWrap: "wrap",
          gap: 10,
          alignItems: "center",
          justifyContent: "space-between",
        }}
      >
        <div style={{ display: "flex", gap: 12, alignItems: "center" }}>
          <strong data-testid="notifications-unread-count">Unread: {unreadCount}</strong>
          <span style={{ color: "#6b7280", fontSize: 13 }} data-testid="notifications-total-count">
            Total: {totalCount}
          </span>
          <label style={{ display: "inline-flex", gap: 6, alignItems: "center", fontSize: 13 }}>
            <input
              type="checkbox"
              checked={unreadOnly}
              onChange={(e) => onToggleUnreadOnly(e.target.checked)}
              aria-label="Unread only"
            />
            Unread only
          </label>
        </div>

        <div style={{ display: "flex", gap: 8 }}>
          <button type="button" onClick={onRefresh} disabled={busy}>
            Refresh
          </button>
          <button
            type="button"
            onClick={onMarkAllRead}
            disabled={busy || unreadCount === 0}
            data-testid="notifications-mark-all-read"
          >
            Mark all read
          </button>
        </div>
      </div>

      {items.length === 0 ? (
        <div
          style={{
            padding: 16,
            border: "1px dashed #d1d5db",
            borderRadius: 6,
            color: "#6b7280",
          }}
        >
          {unreadOnly ? "No unread notifications." : "No notifications yet."}
        </div>
      ) : (
        <div style={{ display: "grid", gap: 8 }}>
          {items.map((item) => (
            <div
              key={item.id}
              data-testid={`notification-item-${item.id}`}
              data-read={item.read ? "true" : "false"}
              style={{
                border: "1px solid #e5e7eb",
                borderLeft: item.read ? "4px solid #d1d5db" : "4px solid #2563eb",
                borderRadius: 6,
                padding: 12,
                background: item.read ? "#fafafa" : "#ffffff",
                display: "flex",
                justifyContent: "space-between",
                gap: 12,
                alignItems: "flex-start",
              }}
            >
              <div style={{ display: "grid", gap: 4, minWidth: 0 }}>
                <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
                  <span style={{ fontWeight: item.read ? 500 : 700 }}>{item.title}</span>
                  <span
                    style={{
                      fontSize: 11,
                      padding: "2px 6px",
                      borderRadius: 4,
                      background: "#eef2ff",
                      color: "#3730a3",
                    }}
                  >
                    {item.eventType}
                  </span>
                  <span style={{ fontSize: 12, color: "#6b7280" }}>
                    {formatTime(item.createdAt)}
                  </span>
                </div>
                <div style={{ fontSize: 14, color: "#111827", wordBreak: "break-word" }}>
                  {item.body}
                </div>
              </div>

              <div style={{ flexShrink: 0 }}>
                {item.read ? (
                  <button type="button" onClick={() => onMarkUnread(item.id)} disabled={busy}>
                    Mark unread
                  </button>
                ) : (
                  <button type="button" onClick={() => onMarkRead(item.id)} disabled={busy}>
                    Mark read
                  </button>
                )}
              </div>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
