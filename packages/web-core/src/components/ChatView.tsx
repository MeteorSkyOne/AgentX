import type { Agent, ConversationType, Message } from "@agentx/protocol";
import { type InfiniteData, useMutation, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef } from "react";
import { createApiClient, type SendMessageOptions } from "../api/client.ts";
import { useAuthStore } from "../stores/authStore.ts";
import { useChatStore } from "../stores/chatStore.ts";
import {
  flattenMessagePages,
  type MessagePage,
  removeMessageFromPages,
  upsertMessageInPages,
} from "../stores/messagePages.ts";
import { useNavStore } from "../stores/navStore.ts";
import { usePreferencesStore } from "../stores/preferencesStore.ts";
import {
  selectQueueForConversation,
  selectRunsForConversation,
  useStreamStore,
} from "../stores/streamStore.ts";
import { subscribeWebAction, subscribeWebSessionReset } from "../stores/webEventHub.ts";
import { BackgroundTasksPanel } from "./chat/BackgroundTasks.tsx";
import { Composer } from "./chat/Composer.tsx";
import { getSystemCommandName, isSystemCommandMessage } from "./chat/commandMetadata.ts";
import { MessagePane } from "./chat/MessagePane.tsx";
import { useChatQueries } from "./chat/useChatQueries.ts";

export { flattenMessagePages };

export function ChatView({
  conversationLabel,
  mentionAgents: mentionAgentsProp,
}: {
  conversationLabel?: string;
  mentionAgents?: Agent[];
} = {}) {
  const token = useAuthStore((s) => s.token);
  const orgId = useAuthStore((s) => s.orgId);
  const userId = useAuthStore((s) => s.user?.id ?? null);
  const projectId = useNavStore((s) => s.projectId);
  const channelId = useNavStore((s) => s.channelId);
  const threadId = useNavStore((s) => s.threadId);
  const allQueuedPrompts = useStreamStore((s) => s.queuedPrompts);
  const resolveQuestion = useStreamStore((s) => s.resolveQuestion);
  const hideAvatars = usePreferencesStore((s) => s.preferences.hideAvatars);
  const queryClient = useQueryClient();

  const api = useMemo(() => createApiClient(() => token), [token]);
  const getToken = useCallback(() => useAuthStore.getState().token, []);

  const convType: ConversationType = threadId ? "thread" : "channel";
  const convId = threadId ?? channelId;
  const convKey = convId ? `${userId ?? ""}:${convType}:${convId}` : "";

  const typingAgentIdsKey = useStreamStore((s) => {
    if (!convId) return "";
    const active = selectRunsForConversation(s.runs, convType, convId).filter((r) => !r.error);
    if (active.length === 0) return "";
    return Array.from(new Set(active.map((r) => r.agentId))).join(",");
  });

  const replyToMessage = useChatStore((s) => (convKey ? (s.replyToByConv[convKey] ?? null) : null));
  const unreadDividerMessageId = useChatStore((s) =>
    convKey ? (s.unreadDividerByConv[convKey] ?? null) : null,
  );
  const setReplyTo = useChatStore((s) => s.setReplyTo);
  const clearReplyTo = useChatStore((s) => s.clearReplyTo);
  const setUnreadDivider = useChatStore((s) => s.setUnreadDivider);
  const markConversationRead = useChatStore((s) => s.markConversationRead);
  const clearChannelUnread = useChatStore((s) => s.clearChannelUnread);

  useEffect(() => {
    if (convType === "channel" && convId) {
      clearChannelUnread(convId);
    }
  }, [convType, convId, clearChannelUnread]);

  const { agentsList, boundAgents, activeWorkspace, messages, messagesQuery } = useChatQueries({
    api,
    token,
    orgId,
    userId,
    projectId,
    convType,
    convId,
  });
  const composerMentionAgents = mentionAgentsProp ?? boundAgents;

  const latestMessageId = messages[messages.length - 1]?.id ?? null;
  const latestMessageIdRef = useRef<string | null>(latestMessageId);
  latestMessageIdRef.current = latestMessageId;

  useEffect(() => {
    if (!convKey) return;
    return () => {
      setUnreadDivider(convKey, null);
      if (latestMessageIdRef.current) {
        markConversationRead(convKey, latestMessageIdRef.current);
      }
    };
  }, [convKey, setUnreadDivider, markConversationRead]);

  const typingAgents = useMemo(() => {
    if (!typingAgentIdsKey) return undefined;
    const byId = new Map(agentsList.map((a) => [a.id, a]));
    return typingAgentIdsKey.split(",").map((id) => ({ name: byId.get(id)?.name ?? id }));
  }, [agentsList, typingAgentIdsKey]);

  const queuedPrompts = useMemo(
    () => (convId ? selectQueueForConversation(allQueuedPrompts, convType, convId) : []),
    [allQueuedPrompts, convType, convId],
  );

  const syncedUnreadConvRef = useRef<string>("");
  useEffect(() => {
    if (!convKey) {
      syncedUnreadConvRef.current = "";
      return;
    }
    const lastMessage = messages[messages.length - 1];
    if (!lastMessage) return;
    if (syncedUnreadConvRef.current === convKey) return;
    syncedUnreadConvRef.current = convKey;

    const state = useChatStore.getState();
    const lastReadId = state.lastReadMessageIdByConv[convKey];
    if (lastReadId && lastReadId !== lastMessage.id) {
      const idx = messages.findIndex((m) => m.id === lastReadId);
      const firstUnseen = idx >= 0 ? messages[idx + 1] : undefined;
      if (firstUnseen) {
        setUnreadDivider(convKey, firstUnseen.id);
        return;
      }
    }
    if (!lastReadId) {
      markConversationRead(convKey, lastMessage.id);
    }
  }, [convKey, messages, markConversationRead, setUnreadDivider]);

  useEffect(() => {
    const unsub = subscribeWebSessionReset(() => {
      useChatStore.getState().reset();
    });
    return () => {
      void unsub();
    };
  }, []);

  useEffect(() => {
    if (!convKey) return;
    const unsub = subscribeWebAction("composer:quoteMessage", ({ messageId }) => {
      const target = messages.find((m) => m.id === messageId);
      if (target) setReplyTo(convKey, target);
    });
    return () => {
      void unsub();
    };
  }, [convKey, messages, setReplyTo]);

  const cancelMutation = useMutation({
    mutationFn: (agentId: string) => {
      if (!convId) throw new Error("No active conversation");
      return api.cancelRun(convType, convId, agentId);
    },
  });

  const hasNextPage = Boolean(messagesQuery.hasNextPage);
  const isFetchingNextPage = messagesQuery.isFetchingNextPage;
  const fetchNextPage = messagesQuery.fetchNextPage;

  const handleLoadOlder = useCallback(() => {
    if (!convKey || !hasNextPage || isFetchingNextPage) {
      return false;
    }
    void fetchNextPage();
    return true;
  }, [convKey, hasNextPage, isFetchingNextPage, fetchNextPage]);

  const handleSend = useCallback(
    async (body: string, opts?: SendMessageOptions): Promise<Message> => {
      if (!convId) throw new Error("No active conversation");
      const createdMsg = await api.sendMessage(convType, convId, body, opts);
      queryClient.setQueryData<InfiniteData<MessagePage>>(
        ["messages", userId, convType, convId],
        (old) => upsertMessageInPages(old, createdMsg),
      );
      if (convKey) {
        setUnreadDivider(convKey, null);
        markConversationRead(convKey, createdMsg.id);
      }
      if (isSystemCommandMessage(createdMsg)) {
        void queryClient.invalidateQueries({
          queryKey: ["conversation-context", userId, convType, convId],
        });
        const cmdName = getSystemCommandName(createdMsg);
        if (cmdName === "model" || cmdName === "effort" || !cmdName) {
          void queryClient.invalidateQueries({ queryKey: ["agents", userId, orgId] });
        }
        if (cmdName === "stop" || cmdName === "cancel") {
          void queryClient.invalidateQueries({
            queryKey: ["queued-prompts", userId, convType, convId],
          });
          void queryClient.invalidateQueries({
            queryKey: ["active-runs", userId, convType, convId],
          });
        }
      }
      return createdMsg;
    },
    [
      api,
      convId,
      convKey,
      convType,
      markConversationRead,
      orgId,
      queryClient,
      setUnreadDivider,
      userId,
    ],
  );

  const handleUpdateMessage = useCallback(
    async (messageId: string, body: string): Promise<Message> => {
      const updated = await api.updateMessage(messageId, body);
      useChatStore.getState().syncReplyTo(convKey, messageId, updated);
      queryClient.setQueryData<InfiniteData<MessagePage>>(
        ["messages", userId, convType, convId],
        (old) => upsertMessageInPages(old, updated, "update"),
      );
      return updated;
    },
    [api, convId, convKey, convType, queryClient, userId],
  );

  const handleDeleteMessage = useCallback(
    async (msg: Message): Promise<void> => {
      await api.deleteMessage(msg.id);
      useChatStore.getState().syncReplyTo(convKey, msg.id, null);
      queryClient.setQueryData<InfiniteData<MessagePage>>(
        ["messages", userId, convType, convId],
        (old) => removeMessageFromPages(old, msg.id),
      );
    },
    [api, convId, convKey, convType, queryClient, userId],
  );

  const handleRetryMessage = useCallback(
    async (msg: Message): Promise<void> => {
      if (!convId) return;
      await api.retryRun(convType, convId, msg.id);
    },
    [api, convId, convType],
  );

  const handleReplyMessage = useCallback(
    (msg: Message) => {
      if (convKey) setReplyTo(convKey, msg);
    },
    [convKey, setReplyTo],
  );

  const handleFetchProcessItem = useCallback(
    (msgId: string, idx: number) => api.processItemDetail(msgId, idx),
    [api],
  );

  const mutateCancel = cancelMutation.mutate;
  const handleCancelRun = useCallback((agentId: string) => mutateCancel(agentId), [mutateCancel]);

  const handleRespondToQuestion = useCallback(
    async (questionId: string, answer: string) => {
      if (!convId) return;
      await api.respondToQuestion(convType, convId, questionId, answer);
      resolveQuestion(questionId);
    },
    [api, convId, convType, resolveQuestion],
  );

  const handleStopSubagent = useCallback(
    async (subagentId: string) => {
      if (!convId) return;
      await api.stopSubagent(convType, convId, { subagentId });
    },
    [api, convId, convType],
  );

  const lastMessageId = messages[messages.length - 1]?.id ?? null;
  const handleReachedBottom = useCallback(() => {
    if (!convKey || !lastMessageId) return;
    markConversationRead(convKey, lastMessageId);
  }, [convKey, lastMessageId, markConversationRead]);

  const handleFetchSkills = useCallback(
    (type: ConversationType, id: string) => api.conversationSkills(type, id),
    [api],
  );

  const handleCancelReplyTo = useCallback(() => {
    if (convKey) clearReplyTo(convKey);
  }, [clearReplyTo, convKey]);

  const handleSteerQueuedPrompt = useCallback(
    async (queueId: string) => {
      if (!convId) return;
      try {
        await api.steerQueuedPrompt(convType, convId, queueId);
      } catch (err) {
        void queryClient.invalidateQueries({
          queryKey: ["queued-prompts", userId, convType, convId],
        });
        throw err;
      }
    },
    [api, convId, convType, queryClient, userId],
  );

  const handleDeleteQueuedPrompt = useCallback(
    async (queueId: string) => {
      if (!convId) return;
      try {
        await api.deleteQueuedPrompt(convType, convId, queueId);
      } catch (err) {
        void queryClient.invalidateQueries({
          queryKey: ["queued-prompts", userId, convType, convId],
        });
        throw err;
      }
    },
    [api, convId, convType, queryClient, userId],
  );

  const conversation = useMemo(
    () => (convId ? { type: convType, id: convId, label: conversationLabel ?? convId } : undefined),
    [convType, convId, conversationLabel],
  );

  if (!convId) {
    return (
      <div className="flex h-full items-center justify-center p-6 text-sm text-muted-foreground">
        Select or create a project and channel to start chatting.
      </div>
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      <MessagePane
        conversationKey={convKey}
        convType={convType}
        convId={convId}
        messages={messages}
        isLoading={messagesQuery.isLoading}
        isLoadingOlder={isFetchingNextPage}
        hasOlderMessages={hasNextPage}
        unreadDividerMessageId={unreadDividerMessageId}
        agents={agentsList}
        hideAvatars={hideAvatars}
        workspacePath={activeWorkspace?.path}
        workspaceId={activeWorkspace?.id}
        getToken={getToken}
        token={token}
        orgId={orgId}
        projectId={projectId}
        onLoadOlder={handleLoadOlder}
        onUpdateMessage={handleUpdateMessage}
        onDeleteMessage={handleDeleteMessage}
        onReplyMessage={handleReplyMessage}
        onRetryMessage={handleRetryMessage}
        onFetchProcessItem={handleFetchProcessItem}
        onCancelRun={handleCancelRun}
        onRespondToQuestion={handleRespondToQuestion}
        onStopSubagent={handleStopSubagent}
        onReachedBottom={handleReachedBottom}
      />

      <BackgroundTasksPanel
        api={api}
        userId={userId}
        token={token}
        convType={convType}
        convId={convId}
      />

      <Composer
        conversation={conversation}
        draftKey={convKey}
        typingAgents={typingAgents}
        queuedPrompts={queuedPrompts}
        mentionAgents={composerMentionAgents}
        replyToMessage={replyToMessage}
        fetchSkills={handleFetchSkills}
        onCancelReplyTo={handleCancelReplyTo}
        onSteerQueuedPrompt={handleSteerQueuedPrompt}
        onDeleteQueuedPrompt={handleDeleteQueuedPrompt}
        onSend={handleSend}
      />
    </div>
  );
}
