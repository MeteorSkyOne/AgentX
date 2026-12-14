import type { Message } from "@agentx/protocol";
import { memo } from "react";
import { MessageBody } from "./MessageBody.tsx";

export interface MessageRowProps {
  msg: Message;
  token: string | null;
  orgId: string | null;
  projectId: string | null;
}

/** Memoized message row so composer keystrokes and streaming deltas never re-render older history. */
export const MessageRow = memo(function MessageRow({
  msg,
  token,
  orgId,
  projectId,
}: MessageRowProps) {
  const teamMeta = msg.metadata?.team as { phase?: string; turn?: number } | undefined;
  return (
    <div
      data-message-id={msg.id}
      style={{ padding: 10, borderRadius: 8, border: "1px solid #e5e7eb" }}
    >
      <div
        style={{
          display: "flex",
          gap: 8,
          alignItems: "center",
          fontSize: 12,
          color: "#6b7280",
          marginBottom: 4,
        }}
      >
        <span>
          {msg.senderType}: {msg.senderId}
        </span>
        {teamMeta?.phase && (
          <span
            style={{
              fontSize: 11,
              padding: "1px 6px",
              borderRadius: 4,
              background: "#eff6ff",
              color: "#1d4ed8",
            }}
          >
            Team · {teamMeta.phase}
            {teamMeta.turn ? ` #${teamMeta.turn}` : ""}
          </span>
        )}
      </div>
      <MessageBody body={msg.body} token={token} orgId={orgId} projectId={projectId} />
      {msg.attachments.length > 0 && (
        <div style={{ display: "flex", gap: 6, marginTop: 6, flexWrap: "wrap" }}>
          {msg.attachments.map((att) => (
            <span
              key={att.id}
              style={{
                fontSize: 11,
                padding: "2px 6px",
                borderRadius: 4,
                background: "#f3f4f6",
              }}
            >
              {att.filename} ({att.sizeBytes}B)
            </span>
          ))}
        </div>
      )}
    </div>
  );
});
