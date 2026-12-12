import type { Message } from "@agentx/protocol";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import { createApiClient } from "../api/client.ts";
import { useAuthStore } from "../stores/authStore.ts";
import { useNavStore } from "../stores/navStore.ts";
import {
  selectQuestionsForConversation,
  selectRunsForConversation,
  useStreamStore,
} from "../stores/streamStore.ts";

export function ChatView() {
  const token = useAuthStore((s) => s.token);
  const channelId = useNavStore((s) => s.channelId);
  const threadId = useNavStore((s) => s.threadId);
  const allRuns = useStreamStore((s) => s.runs);
  const allPendingQuestions = useStreamStore((s) => s.pendingQuestions);
  const hydratePendingQuestions = useStreamStore((s) => s.hydratePendingQuestions);
  const resolveQuestion = useStreamStore((s) => s.resolveQuestion);
  const queryClient = useQueryClient();

  const [draft, setDraft] = useState("");
  const [olderState, setOlderState] = useState<{
    convKey: string;
    items: Message[];
    hasMore: boolean;
  }>({ convKey: "", items: [], hasMore: true });
  const api = useMemo(() => createApiClient(() => token), [token]);

  const convType = threadId ? "thread" : "channel";
  const convId = threadId ?? channelId;
  const convKey = `${convType}:${convId ?? ""}`;
  const olderMessages = olderState.convKey === convKey ? olderState.items : [];
  const hasMoreOlder = olderState.convKey === convKey ? olderState.hasMore : true;

  const messagesQuery = useQuery({
    queryKey: ["messages", convType, convId],
    enabled: Boolean(convId && token),
    queryFn: () => {
      if (!convId) return Promise.resolve([]);
      return api.messages(convType, convId, { limit: 100 });
    },
  });

  // Recover pending InputRequests on page load / conversation switch
  const pendingQuery = useQuery({
    queryKey: ["pending-input-requests", convType, convId],
    enabled: Boolean(convId && token),
    queryFn: () => {
      if (!convId) return Promise.resolve([]);
      return api.pendingInputRequests(convType, convId);
    },
  });

  useEffect(() => {
    if (convId && pendingQuery.data) {
      hydratePendingQuestions(convType, convId, pendingQuery.data);
    }
  }, [convType, convId, pendingQuery.data, hydratePendingQuestions]);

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

  const cancelMutation = useMutation({
    mutationFn: () => {
      if (!convId) throw new Error("No active conversation");
      return api.cancelRun(convType, convId);
    },
  });

  if (!convId) {
    return (
      <div style={{ padding: 24, color: "#666" }}>
        Select or create a project and channel to start chatting.
      </div>
    );
  }

  const latestMessages = messagesQuery.data ?? [];
  const combined = [...olderMessages, ...latestMessages];
  const seenIds = new Set<string>();
  const messages = combined.filter((m) => {
    if (seenIds.has(m.id)) return false;
    seenIds.add(m.id);
    return true;
  });

  const runs = selectRunsForConversation(allRuns, convType, convId);
  const pendingQuestions = selectQuestionsForConversation(allPendingQuestions, convType, convId);

  return (
    <div style={{ display: "flex", flexDirection: "column", height: "100%" }}>
      <div style={{ flex: 1, overflowY: "auto", padding: 16, display: "grid", gap: 10 }}>
        {messages.length >= 100 && hasMoreOlder && (
          <button
            type="button"
            onClick={async () => {
              const oldest = messages[0];
              if (!oldest) return;
              const page = await api.messages(convType, convId, { limit: 100, before: oldest.id });
              if (page.length === 0) {
                setOlderState({ convKey, items: olderMessages, hasMore: false });
              } else {
                setOlderState({ convKey, items: [...page, ...olderMessages], hasMore: true });
              }
            }}
          >
            Load earlier messages
          </button>
        )}

        {messages.map((msg) => (
          <div key={msg.id} style={{ padding: 10, borderRadius: 8, border: "1px solid #e5e7eb" }}>
            <div style={{ fontSize: 12, color: "#6b7280", marginBottom: 4 }}>
              {msg.senderType}: {msg.senderId}
            </div>
            <div style={{ whiteSpace: "pre-wrap" }}>{msg.body}</div>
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
        ))}

        {runs.map((run) => (
          <div
            key={run.runId}
            style={{ padding: 10, borderRadius: 8, border: "1px dashed #3b82f6" }}
          >
            <div style={{ display: "flex", justifyContent: "space-between", fontSize: 12 }}>
              <span style={{ color: "#2563eb" }}>Streaming ({run.agentId})...</span>
              <button type="button" onClick={() => cancelMutation.mutate()}>
                Cancel
              </button>
            </div>
            {run.thinking && (
              <div style={{ fontSize: 12, color: "#6b7280", fontStyle: "italic" }}>
                {run.thinking}
              </div>
            )}
            <div style={{ whiteSpace: "pre-wrap" }}>{run.text}</div>
          </div>
        ))}

        {pendingQuestions.map((q) => (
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
