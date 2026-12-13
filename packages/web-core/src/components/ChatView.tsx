import type { Message } from "@agentx/protocol";
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import { createApiClient } from "../api/client.ts";
import { useAuthStore } from "../stores/authStore.ts";
import { useNavStore } from "../stores/navStore.ts";
import {
  selectQuestionsForConversation,
  selectQueueForConversation,
  selectRunsForConversation,
  useStreamStore,
} from "../stores/streamStore.ts";
import { BackgroundTasksPanel } from "./BackgroundTasksPanel.tsx";
import { MessageBody } from "./MessageBody.tsx";

const PAGE_SIZE = 100;

export function flattenMessagePages(pages: Message[][] | undefined): Message[] {
  if (!pages || pages.length === 0) return [];
  const chronological = [...pages].reverse().flat();
  const seen = new Set<string>();
  const result: Message[] = [];
  for (const msg of chronological) {
    if (seen.has(msg.id)) continue;
    seen.add(msg.id);
    result.push(msg);
  }
  return result;
}

export function ChatView() {
  const token = useAuthStore((s) => s.token);
  const orgId = useAuthStore((s) => s.orgId);
  const userId = useAuthStore((s) => s.user?.id ?? null);
  const projectId = useNavStore((s) => s.projectId);
  const channelId = useNavStore((s) => s.channelId);
  const threadId = useNavStore((s) => s.threadId);
  const allRuns = useStreamStore((s) => s.runs);
  const allPendingQuestions = useStreamStore((s) => s.pendingQuestions);
  const allQueuedPrompts = useStreamStore((s) => s.queuedPrompts);
  const hydrateActiveRuns = useStreamStore((s) => s.hydrateActiveRuns);
  const hydratePendingQuestions = useStreamStore((s) => s.hydratePendingQuestions);
  const hydrateQueuedPrompts = useStreamStore((s) => s.hydrateQueuedPrompts);
  const resolveQuestion = useStreamStore((s) => s.resolveQuestion);
  const queryClient = useQueryClient();

  const [draft, setDraft] = useState("");
  const api = useMemo(() => createApiClient(() => token), [token]);

  const convType = threadId ? "thread" : "channel";
  const convId = threadId ?? channelId;

  const messagesQuery = useInfiniteQuery({
    queryKey: ["messages", userId, convType, convId],
    enabled: Boolean(convId && token && userId),
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) => {
      if (!convId) return Promise.resolve([] as Message[]);
      return api.messages(convType, convId, { limit: PAGE_SIZE, before: pageParam });
    },
    getNextPageParam: (lastPage) => (lastPage.length >= PAGE_SIZE ? lastPage[0]?.id : undefined),
  });

  // Recover active runs & pending InputRequests on mount, conversation switch, or WS reconnect.
  // Track dataUpdatedAt + conversation sequence number so empty [] -> [] snapshots STILL clear
  // runs/questions canceled while offline, while never clobbering newer live WS events.
  const activeRunsQuery = useQuery({
    queryKey: ["active-runs", userId, convType, convId],
    enabled: Boolean(convId && token && userId),
    queryFn: async () => {
      if (!convId) return { items: [], fetchedAtSeq: 0 };
      const fetchedAtSeq = useStreamStore.getState().getConversationSeq(convType, convId);
      const items = await api.activeRuns(convType, convId);
      return { items, fetchedAtSeq };
    },
  });

  useEffect(() => {
    if (convId && activeRunsQuery.data && activeRunsQuery.dataUpdatedAt > 0) {
      hydrateActiveRuns(
        convType,
        convId,
        activeRunsQuery.data.items,
        activeRunsQuery.data.fetchedAtSeq,
      );
    }
  }, [convType, convId, activeRunsQuery.data, activeRunsQuery.dataUpdatedAt, hydrateActiveRuns]);

  const pendingQuery = useQuery({
    queryKey: ["pending-input-requests", userId, convType, convId],
    enabled: Boolean(convId && token && userId),
    queryFn: async () => {
      if (!convId) return { items: [], fetchedAtSeq: 0 };
      const fetchedAtSeq = useStreamStore.getState().getConversationSeq(convType, convId);
      const items = await api.pendingInputRequests(convType, convId);
      return { items, fetchedAtSeq };
    },
  });

  useEffect(() => {
    if (convId && pendingQuery.data && pendingQuery.dataUpdatedAt > 0) {
      hydratePendingQuestions(
        convType,
        convId,
        pendingQuery.data.items,
        pendingQuery.data.fetchedAtSeq,
      );
    }
  }, [convType, convId, pendingQuery.data, pendingQuery.dataUpdatedAt, hydratePendingQuestions]);

  const queuedQuery = useQuery({
    queryKey: ["queued-prompts", userId, convType, convId],
    enabled: Boolean(convId && token && userId),
    queryFn: async () => {
      if (!convId) return { items: [], fetchedAtSeq: 0 };
      const fetchedAtSeq = useStreamStore.getState().getConversationSeq(convType, convId);
      const items = await api.queuedPrompts(convType, convId);
      return { items, fetchedAtSeq };
    },
  });

  useEffect(() => {
    if (convId && queuedQuery.data && queuedQuery.dataUpdatedAt > 0) {
      hydrateQueuedPrompts(convType, convId, queuedQuery.data.items, queuedQuery.data.fetchedAtSeq);
    }
  }, [convType, convId, queuedQuery.data, queuedQuery.dataUpdatedAt, hydrateQueuedPrompts]);

  const sendMutation = useMutation({
    mutationFn: (text: string) => {
      if (!convId) throw new Error("No active conversation");
      return api.sendMessage(convType, convId, text);
    },
    onSuccess: () => {
      setDraft("");
      void queryClient.invalidateQueries({ queryKey: ["messages", userId, convType, convId] });
    },
  });

  const cancelMutation = useMutation({
    mutationFn: (agentId: string) => {
      if (!convId) throw new Error("No active conversation");
      return api.cancelRun(convType, convId, agentId);
    },
  });

  const steerMutation = useMutation({
    mutationFn: (queueId: string) => {
      if (!convId) throw new Error("No active conversation");
      return api.steerQueuedPrompt(convType, convId, queueId);
    },
    onError: () => {
      void queryClient.invalidateQueries({
        queryKey: ["queued-prompts", userId, convType, convId],
      });
    },
  });

  const deleteQueueMutation = useMutation({
    mutationFn: (queueId: string) => {
      if (!convId) throw new Error("No active conversation");
      return api.deleteQueuedPrompt(convType, convId, queueId);
    },
    onError: () => {
      void queryClient.invalidateQueries({
        queryKey: ["queued-prompts", userId, convType, convId],
      });
    },
  });

  if (!convId) {
    return (
      <div style={{ padding: 24, color: "#666" }}>
        Select or create a project and channel to start chatting.
      </div>
    );
  }

  const messages = flattenMessagePages(messagesQuery.data?.pages);
  const runs = selectRunsForConversation(allRuns, convType, convId);
  const pendingQuestions = selectQuestionsForConversation(allPendingQuestions, convType, convId);
  const queuedPrompts = selectQueueForConversation(allQueuedPrompts, convType, convId);

  return (
    <div style={{ display: "flex", flexDirection: "column", height: "100%" }}>
      <div style={{ flex: 1, overflowY: "auto", padding: 16, display: "grid", gap: 10 }}>
        {messagesQuery.hasNextPage && (
          <button
            type="button"
            disabled={messagesQuery.isFetchingNextPage}
            onClick={() => void messagesQuery.fetchNextPage()}
          >
            {messagesQuery.isFetchingNextPage ? "Loading..." : "Load earlier messages"}
          </button>
        )}

        {messages.map((msg) => {
          const teamMeta = msg.metadata?.team as { phase?: string; turn?: number } | undefined;
          return (
            <div key={msg.id} style={{ padding: 10, borderRadius: 8, border: "1px solid #e5e7eb" }}>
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
        })}

        {runs.map((run) => (
          <div
            key={run.runId}
            data-agent-id={run.agentId}
            style={{ padding: 10, borderRadius: 8, border: "1px dashed #3b82f6" }}
          >
            <div style={{ display: "flex", justifyContent: "space-between", fontSize: 12 }}>
              <span style={{ color: "#2563eb" }}>
                Streaming ({run.agentId})
                {run.team?.phase ? ` · Team ${run.team.phase} #${run.team.turn}` : ""}...
              </span>
              <button
                type="button"
                aria-label={`Cancel ${run.agentId}`}
                onClick={() => cancelMutation.mutate(run.agentId)}
              >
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

        {queuedPrompts.map((item) => (
          <div
            key={item.queueId}
            data-queue-id={item.queueId}
            style={{
              padding: 10,
              borderRadius: 8,
              background: "#f9fafb",
              border: "1px solid #d1d5db",
              display: "flex",
              justifyContent: "space-between",
              alignItems: "center",
              gap: 8,
            }}
          >
            <div style={{ minWidth: 0 }}>
              <div style={{ fontSize: 11, color: "#6b7280" }}>Queued ({item.agentId})</div>
              <div style={{ whiteSpace: "pre-wrap" }}>{item.body}</div>
            </div>
            <div style={{ display: "flex", gap: 6 }}>
              {item.canSteer && (
                <button
                  type="button"
                  disabled={steerMutation.isPending}
                  onClick={() => steerMutation.mutate(item.queueId)}
                >
                  Steer
                </button>
              )}
              <button
                type="button"
                disabled={deleteQueueMutation.isPending}
                onClick={() => deleteQueueMutation.mutate(item.queueId)}
              >
                Remove
              </button>
            </div>
          </div>
        ))}
      </div>

      <BackgroundTasksPanel
        api={api}
        userId={userId}
        token={token}
        convType={convType}
        convId={convId}
      />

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
