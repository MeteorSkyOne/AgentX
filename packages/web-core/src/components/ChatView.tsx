import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { createApiClient } from "../api/client.ts";
import { useAuthStore } from "../stores/authStore.ts";
import { useNavStore } from "../stores/navStore.ts";
import { useStreamStore } from "../stores/streamStore.ts";

export function ChatView() {
  const token = useAuthStore((s) => s.token);
  const channelId = useNavStore((s) => s.channelId);
  const threadId = useNavStore((s) => s.threadId);
  const runs = useStreamStore((s) => s.runs);
  const pendingQuestions = useStreamStore((s) => s.pendingQuestions);
  const resolveQuestion = useStreamStore((s) => s.resolveQuestion);
  const queryClient = useQueryClient();

  const [draft, setDraft] = useState("");
  const api = createApiClient(() => token);

  const convType = threadId ? "thread" : "channel";
  const convId = threadId ?? channelId;

  const messagesQuery = useQuery({
    queryKey: ["messages", convType, convId],
    enabled: Boolean(convId && token),
    queryFn: () => {
      if (!convId) return Promise.resolve([]);
      return api.messages(convType, convId);
    },
  });

  const sendMutation = useMutation({
    mutationFn: (text: string) => {
      if (!convId) throw new Error("No active conversation");
      return api.sendMessage(convType, convId, text);
    },
    onSuccess: () => {
      setDraft("");
      void queryClient.invalidateQueries({ queryKey: ["messages", convType, convId] });
    },
  });

  if (!convId) {
    return <div style={{ padding: 24, color: "#666" }}>Select a channel to start chatting.</div>;
  }

  return (
    <div style={{ display: "flex", flexDirection: "column", height: "100%" }}>
      <div style={{ flex: 1, overflowY: "auto", padding: 16, display: "grid", gap: 10 }}>
        {(messagesQuery.data ?? []).map((msg) => (
          <div key={msg.id} style={{ padding: 10, borderRadius: 8, border: "1px solid #e5e7eb" }}>
            <div style={{ fontSize: 12, color: "#6b7280", marginBottom: 4 }}>
              {msg.senderType}: {msg.senderId}
            </div>
            <div style={{ whiteSpace: "pre-wrap" }}>{msg.body}</div>
          </div>
        ))}

        {Object.values(runs).map((run) => (
          <div
            key={run.runId}
            style={{ padding: 10, borderRadius: 8, border: "1px dashed #3b82f6" }}
          >
            <div style={{ fontSize: 12, color: "#2563eb" }}>Streaming ({run.agentId})...</div>
            {run.thinking && (
              <div style={{ fontSize: 12, color: "#6b7280", fontStyle: "italic" }}>
                {run.thinking}
              </div>
            )}
            <div style={{ whiteSpace: "pre-wrap" }}>{run.text}</div>
          </div>
        ))}

        {Object.values(pendingQuestions).map((q) => (
          <div
            key={q.questionId}
            style={{
              padding: 12,
              borderRadius: 8,
              background: "#fef3c7",
              border: "1px solid #f59e0b",
            }}
          >
            <strong>{q.question}</strong>
            <div style={{ display: "flex", gap: 8, marginTop: 8 }}>
              {(q.options.length > 0 ? q.options : [{ label: "allow" }, { label: "deny" }]).map(
                (opt) => (
                  <button
                    key={opt.label}
                    type="button"
                    onClick={async () => {
                      await api.respondToQuestion(convType, convId, q.questionId, opt.label);
                      resolveQuestion(q.questionId);
                    }}
                  >
                    {opt.label}
                  </button>
                ),
              )}
            </div>
          </div>
        ))}
      </div>

      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (draft.trim()) sendMutation.mutate(draft);
        }}
        style={{ display: "flex", gap: 8, padding: 12, borderTop: "1px solid #e5e7eb" }}
      >
        <input
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          placeholder="Message or /command..."
          style={{ flex: 1, padding: 10 }}
        />
        <button type="submit" disabled={sendMutation.isPending}>
          Send
        </button>
      </form>
    </div>
  );
}
