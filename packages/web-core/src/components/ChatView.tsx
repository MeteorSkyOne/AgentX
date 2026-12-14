import {
  type InfiniteData,
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createApiClient } from "../api/client.ts";
import { useAuthStore } from "../stores/authStore.ts";
import {
  computePrependScrollTop,
  flattenMessagePages,
  isNearBottom,
  MESSAGE_PAGE_SIZE,
  type MessagePage,
  shouldAutoLoadEarlier,
  sliceFetchedMessagePage,
  upsertMessageInPages,
} from "../stores/messagePages.ts";
import { useNavStore } from "../stores/navStore.ts";
import {
  selectQuestionsForConversation,
  selectQueueForConversation,
  selectRunsForConversation,
  useStreamStore,
} from "../stores/streamStore.ts";
import { BackgroundTasksPanel } from "./BackgroundTasksPanel.tsx";
import { MessageRow } from "./MessageRow.tsx";

export { flattenMessagePages };

interface PrependAnchor {
  convKey: string;
  scrollTop: number;
  scrollHeight: number;
  prevFirstId: string | undefined;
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
  const convKey = convId ? `${userId ?? ""}:${convType}:${convId}` : "";

  const scrollRef = useRef<HTMLDivElement | null>(null);
  const stickToBottomRef = useRef(true);
  const initialBottomAppliedRef = useRef("");
  const prependAnchorRef = useRef<PrependAnchor | null>(null);

  const messagesQuery = useInfiniteQuery({
    queryKey: ["messages", userId, convType, convId],
    enabled: Boolean(convId && token && userId),
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ pageParam }): Promise<MessagePage> => {
      if (!convId) return { items: [], nextBefore: undefined };
      const rows = await api.messages(convType, convId, {
        limit: MESSAGE_PAGE_SIZE + 1,
        before: pageParam,
      });
      return sliceFetchedMessagePage(rows, MESSAGE_PAGE_SIZE);
    },
    getNextPageParam: (lastPage) => lastPage.nextBefore,
  });

  // Recover active runs & pending InputRequests on mount, conversation switch, or WS reconnect.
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
    onSuccess: (createdMsg) => {
      setDraft("");
      stickToBottomRef.current = true;
      queryClient.setQueryData<InfiniteData<MessagePage>>(
        ["messages", userId, convType, convId],
        (old) => upsertMessageInPages(old, createdMsg),
      );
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

  const messages = useMemo(
    () => flattenMessagePages(messagesQuery.data?.pages),
    [messagesQuery.data?.pages],
  );
  const runs = useMemo(
    () => (convId ? selectRunsForConversation(allRuns, convType, convId) : []),
    [allRuns, convType, convId],
  );
  const pendingQuestions = useMemo(
    () => (convId ? selectQuestionsForConversation(allPendingQuestions, convType, convId) : []),
    [allPendingQuestions, convType, convId],
  );
  const queuedPrompts = useMemo(
    () => (convId ? selectQueueForConversation(allQueuedPrompts, convType, convId) : []),
    [allQueuedPrompts, convType, convId],
  );

  const firstMsgId = messages[0]?.id;
  const lastMsgId = messages[messages.length - 1]?.id;
  const streamFootprint = runs.reduce((acc, r) => acc + r.text.length + r.thinking.length, 0);

  const requestEarlierMessages = useCallback(() => {
    if (!convKey || !messagesQuery.hasNextPage || messagesQuery.isFetchingNextPage) return;
    const el = scrollRef.current;
    if (el) {
      prependAnchorRef.current = {
        convKey,
        scrollTop: el.scrollTop,
        scrollHeight: el.scrollHeight,
        prevFirstId: firstMsgId,
      };
    }
    void messagesQuery.fetchNextPage();
  }, [convKey, firstMsgId, messagesQuery]);

  // Reset scroll tracking on conversation switch.
  useEffect(() => {
    if (!convKey) return;
    stickToBottomRef.current = true;
    prependAnchorRef.current = null;
    if (initialBottomAppliedRef.current !== convKey) {
      initialBottomAppliedRef.current = "";
    }
  }, [convKey]);

  // Snap to latest message on initial load, preserve exact viewport anchor on prepend, and keep
  // following the bottom only while the user is already near the latest messages.
  // biome-ignore lint/correctness/useExhaustiveDependencies: scroll sync must react to lastMsgId/message count/stream growth
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el || !convKey || !messagesQuery.isFetched) return;

    const anchor = prependAnchorRef.current;
    if (anchor && anchor.convKey === convKey && firstMsgId !== anchor.prevFirstId) {
      el.scrollTop = computePrependScrollTop(
        anchor.scrollTop,
        anchor.scrollHeight,
        el.scrollHeight,
      );
      prependAnchorRef.current = null;
      return;
    }

    if (initialBottomAppliedRef.current !== convKey) {
      el.scrollTop = el.scrollHeight;
      initialBottomAppliedRef.current = convKey;
      stickToBottomRef.current = true;
      return;
    }

    if (stickToBottomRef.current) {
      el.scrollTop = el.scrollHeight;
    }
  }, [convKey, messagesQuery.isFetched, firstMsgId, lastMsgId, messages.length, streamFootprint]);

  // Clear unused prepend anchor if a fetch settles without adding earlier messages.
  useEffect(() => {
    if (!messagesQuery.isFetchingNextPage && prependAnchorRef.current) {
      prependAnchorRef.current = null;
    }
  }, [messagesQuery.isFetchingNextPage]);

  const handleScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el || !convKey) return;
    stickToBottomRef.current = isNearBottom(el);
    if (
      initialBottomAppliedRef.current === convKey &&
      messagesQuery.hasNextPage &&
      !messagesQuery.isFetchingNextPage &&
      shouldAutoLoadEarlier(el)
    ) {
      requestEarlierMessages();
    }
  }, [
    convKey,
    messagesQuery.hasNextPage,
    messagesQuery.isFetchingNextPage,
    requestEarlierMessages,
  ]);

  if (!convId) {
    return (
      <div style={{ padding: 24, color: "#666" }}>
        Select or create a project and channel to start chatting.
      </div>
    );
  }

  return (
    <div style={{ display: "flex", flexDirection: "column", height: "100%" }}>
      <div
        ref={scrollRef}
        data-testid="chat-scroll-container"
        onScroll={handleScroll}
        style={{ flex: 1, overflowY: "auto", padding: 16, display: "grid", gap: 10 }}
      >
        {messagesQuery.hasNextPage && (
          <button
            type="button"
            disabled={messagesQuery.isFetchingNextPage}
            onClick={requestEarlierMessages}
          >
            {messagesQuery.isFetchingNextPage ? "Loading..." : "Load earlier messages"}
          </button>
        )}

        {messages.map((msg) => (
          <MessageRow key={msg.id} msg={msg} token={token} orgId={orgId} projectId={projectId} />
        ))}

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
