import type { Agent, ConversationType, Message } from "@agentx/protocol";
import { ChevronsDown, MessageSquare } from "lucide-react";
import { Fragment, useMemo } from "react";
import type { ActiveStreamRun, ScopedPendingQuestion } from "../../stores/streamMerge.ts";
import { Button } from "../../ui/button.tsx";
import { buildConversationTimeline } from "./conversationTimeline.ts";
import {
  groupTeamDiscussionMessages,
  MessageItem,
  type MessageItemCallbacks,
  TeamDiscussionItem,
} from "./MessageItems.tsx";
import { buildMentionLabels, MentionLabelsContext } from "./markdownHelpers.ts";
import { isNearViewportBottom, useLiveConversationStream } from "./messagePaneHelpers.ts";
import { StreamingItem } from "./ProcessTimeline.tsx";
import { QuestionPrompt } from "./QuestionPrompt.tsx";
import { useMessagePaneScroll } from "./useMessagePaneScroll.ts";

export { isNearViewportBottom };

export interface MessagePaneProps extends MessageItemCallbacks {
  conversationKey: string;
  convType?: ConversationType;
  convId?: string;
  messages: Message[];
  isLoading: boolean;
  isLoadingOlder: boolean;
  hasOlderMessages: boolean;
  unreadDividerMessageId?: string | null;
  streaming?: ActiveStreamRun[];
  pendingQuestions?: ScopedPendingQuestion[];
  agents: Agent[];
  hideAvatars?: boolean;
  workspacePath?: string;
  workspaceId?: string;
  getToken: () => string | null;
  token?: string | null;
  orgId?: string | null;
  projectId?: string | null;
  baseUrl?: string;
  customFetch?: typeof fetch;
  onLoadOlder: () => boolean;
  onCancelRun?: (agentId: string) => void;
  onRespondToQuestion?: (questionId: string, answer: string) => void | Promise<void>;
  onStopSubagent?: (toolCallID: string) => Promise<void>;
  onReachedBottom?: () => void;
}

export function MessagePane({
  conversationKey,
  convType,
  convId,
  messages,
  isLoading,
  isLoadingOlder,
  hasOlderMessages,
  unreadDividerMessageId = null,
  streaming,
  pendingQuestions,
  agents,
  hideAvatars = false,
  workspacePath,
  workspaceId,
  getToken,
  token = null,
  orgId = null,
  projectId = null,
  baseUrl,
  customFetch,
  onLoadOlder,
  onCancelRun,
  onRespondToQuestion,
  onStopSubagent,
  onReachedBottom,
  onUpdateMessage,
  onDeleteMessage,
  onReplyMessage,
  onRetryMessage,
  onFetchProcessItem,
  onOpenWorkspacePath,
}: MessagePaneProps) {
  const { liveStreaming, liveQuestions } = useLiveConversationStream({
    convType,
    convId,
    streaming,
    pendingQuestions,
  });

  const agentByID = useMemo(() => new Map(agents.map((agent) => [agent.id, agent])), [agents]);
  const messagesByID = useMemo(
    () => new Map(messages.map((message) => [message.id, message])),
    [messages],
  );
  const messageItems = useMemo(() => groupTeamDiscussionMessages(messages), [messages]);
  const timeline = useMemo(
    () => buildConversationTimeline(messageItems, liveStreaming),
    [messageItems, liveStreaming],
  );
  const mentionLabels = useMemo(() => buildMentionLabels(agents), [agents]);

  const lastMessage = messages.length > 0 ? messages[messages.length - 1] : undefined;
  const retryableMessageID =
    onRetryMessage &&
    liveStreaming.filter((r) => !r.error).length === 0 &&
    lastMessage?.senderType === "agent" &&
    lastMessage.metadata.backgroundTurn !== true &&
    !lastMessage.replyTo?.deleted &&
    (!lastMessage.replyTo || lastMessage.replyTo.senderType === "user")
      ? lastMessage.id
      : undefined;
  const hasRenderableItems =
    messages.length > 0 || liveStreaming.length > 0 || liveQuestions.length > 0;
  const showInitialLoading = isLoading && !hasRenderableItems;

  const streamFootprint = liveStreaming.reduce(
    (acc, r) => acc + r.text.length + r.thinking.length,
    0,
  );

  const {
    bottomRef,
    viewportRef,
    isAtBottom,
    triggerLoadOlder,
    handleScroll,
    scrollToBottom,
    jumpToMessage,
  } = useMessagePaneScroll({
    conversationKey,
    firstMsgId: messages[0]?.id,
    lastMsgId: lastMessage?.id,
    messageCount: messages.length,
    streamFootprint,
    isLoading,
    isLoadingOlder,
    hasOlderMessages,
    firstMessageId: messages[0]?.id,
    onLoadOlder,
    onReachedBottom,
  });

  if (showInitialLoading) {
    return (
      <section className="flex min-h-0 flex-1 items-center justify-center">
        <span className="text-sm text-muted-foreground">Loading messages...</span>
      </section>
    );
  }

  if (!hasRenderableItems) {
    return (
      <section className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3">
        <MessageSquare className="h-12 w-12 text-muted-foreground" />
        <span className="text-sm text-muted-foreground">No messages yet</span>
      </section>
    );
  }

  return (
    <MentionLabelsContext.Provider value={mentionLabels}>
      <div className="relative min-h-0 min-w-0 flex-1">
        <section
          ref={viewportRef}
          data-testid="chat-scroll-container"
          aria-label="Messages"
          onScroll={handleScroll}
          className="h-full min-h-0 min-w-0 overflow-y-auto [scrollbar-width:thin] [scrollbar-color:color-mix(in_oklch,var(--muted-foreground)_25%,transparent)_transparent]"
        >
          <div className="min-w-0 max-w-full p-3 md:p-4">
            <div className="min-w-0 max-w-full space-y-4">
              {hasOlderMessages && (
                <div className="flex justify-center">
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={isLoadingOlder}
                    onClick={triggerLoadOlder}
                  >
                    {isLoadingOlder ? "Loading..." : "Load earlier messages"}
                  </Button>
                </div>
              )}

              {timeline.map((item) => {
                if (item.type === "process") {
                  const agent = item.senderID
                    ? agentByID.get(item.senderID)
                    : agentByID.get(item.agentID ?? "");
                  return (
                    <div key={item.key} className="min-w-0 space-y-1 px-2">
                      <span className="font-semibold">{agent?.name ?? "Agent"}</span>
                      <MessageItem
                        message={{
                          id: item.key,
                          orgId: orgId ?? "",
                          conversationType: "channel",
                          conversationId: "",
                          senderType: "agent",
                          senderId: item.senderID ?? item.agentID ?? "",
                          kind: "text",
                          body: item.text,
                          metadata: {},
                          replyToId: null,
                          attachments: [],
                          createdAt: Date.now(),
                          updatedAt: Date.now(),
                        }}
                        display={{ text: item.text, process: item.process }}
                        agentByID={agentByID}
                        messagesByID={messagesByID}
                        workspacePath={workspacePath}
                        workspaceId={workspaceId}
                        getToken={getToken}
                        token={token}
                        orgId={orgId}
                        projectId={projectId}
                        baseUrl={baseUrl}
                        customFetch={customFetch}
                        onFetchProcessItem={onFetchProcessItem}
                        onOpenWorkspacePath={onOpenWorkspacePath}
                      />
                    </div>
                  );
                }

                if (item.type === "stream") {
                  const agent = agentByID.get(item.item.agentId);
                  return (
                    <StreamingItem
                      key={item.item.runId}
                      item={item.item}
                      agentName={agent?.name}
                      agentKind={agent?.kind}
                      hideAvatar={hideAvatars}
                      workspacePath={workspacePath}
                      workspaceId={workspaceId}
                      onOpenWorkspacePath={onOpenWorkspacePath}
                      onCancel={onCancelRun}
                      onStopSubagent={onStopSubagent}
                      token={token}
                      orgId={orgId}
                      projectId={projectId}
                    />
                  );
                }

                if (item.type === "team") {
                  return (
                    <TeamDiscussionItem
                      key={`team:${item.sessionID}`}
                      messages={item.messages}
                      agentByID={agentByID}
                      messagesByID={messagesByID}
                      workspacePath={workspacePath}
                      workspaceId={workspaceId}
                      getToken={getToken}
                      token={token}
                      orgId={orgId}
                      projectId={projectId}
                      baseUrl={baseUrl}
                      customFetch={customFetch}
                      onJumpToReplyMessage={jumpToMessage}
                      onUpdateMessage={onUpdateMessage}
                      onDeleteMessage={onDeleteMessage}
                      onReplyMessage={onReplyMessage}
                      onRetryMessage={onRetryMessage}
                      onFetchProcessItem={onFetchProcessItem}
                      onOpenWorkspacePath={onOpenWorkspacePath}
                    />
                  );
                }

                const message = item.message;
                const showUnread = Boolean(
                  unreadDividerMessageId && message.id === unreadDividerMessageId,
                );
                return (
                  <Fragment key={message.id}>
                    {showUnread && (
                      <div className="flex items-center gap-3 py-1" data-testid="unread-divider">
                        <div className="h-px flex-1 bg-primary/50" />
                        <span className="rounded-full bg-primary/15 px-2.5 py-0.5 text-[11px] font-semibold text-primary">
                          Unread
                        </span>
                        <div className="h-px flex-1 bg-primary/50" />
                      </div>
                    )}
                    <MessageItem
                      message={message}
                      display={item.display}
                      agentByID={agentByID}
                      messagesByID={messagesByID}
                      canRetry={message.id === retryableMessageID}
                      workspacePath={workspacePath}
                      workspaceId={workspaceId}
                      getToken={getToken}
                      token={token}
                      orgId={orgId}
                      projectId={projectId}
                      baseUrl={baseUrl}
                      customFetch={customFetch}
                      onJumpToReplyMessage={jumpToMessage}
                      onUpdateMessage={onUpdateMessage}
                      onDeleteMessage={onDeleteMessage}
                      onReplyMessage={onReplyMessage}
                      onRetryMessage={onRetryMessage}
                      onFetchProcessItem={onFetchProcessItem}
                      onOpenWorkspacePath={onOpenWorkspacePath}
                    />
                  </Fragment>
                );
              })}

              {liveQuestions.map((q) => {
                const agent = agentByID.get(q.agentId);
                return (
                  <QuestionPrompt
                    key={q.questionId}
                    question={q}
                    agentName={agent?.name}
                    agentKind={agent?.kind}
                    agentID={q.agentId}
                    hideAvatar={hideAvatars}
                    onSubmit={(answer) =>
                      onRespondToQuestion ? onRespondToQuestion(q.questionId, answer) : undefined
                    }
                  />
                );
              })}
              <div ref={bottomRef} />
            </div>
          </div>
        </section>

        {!isAtBottom && (
          <Button
            type="button"
            size="icon"
            variant="secondary"
            className="absolute right-4 bottom-4 z-10 h-9 w-9 rounded-full border-2 border-border shadow-chunk-sm"
            title="Scroll to bottom"
            aria-label="Scroll to bottom"
            onClick={scrollToBottom}
          >
            <ChevronsDown className="h-4 w-4" />
          </Button>
        )}
      </div>
    </MentionLabelsContext.Provider>
  );
}
