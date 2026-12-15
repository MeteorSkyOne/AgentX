import type { Agent, Message, MessageReplyPreview, TeamMetadata } from "@agentx/protocol";
import { ChevronDown, ChevronRight, MessageSquare, Reply } from "lucide-react";
import { memo, useContext, useState } from "react";
import { Badge } from "../../ui/badge.tsx";
import { cn } from "../../ui/cn.ts";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "../../ui/collapsible.tsx";
import type { MessageRenderItem } from "./conversationTimeline.ts";
import { MessageItem, type MessageItemCallbacks } from "./MessageItems.tsx";
import { displayMentionLabels, MentionLabelsContext } from "./markdownHelpers.ts";

export function formatMessageTimestamp(timestampMs: number): string {
  const date = new Date(timestampMs);
  if (!Number.isFinite(date.getTime())) return String(timestampMs);
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  return `${date.getFullYear()}/${date.getMonth() + 1}/${date.getDate()} ${hh}:${mm}`;
}

export function groupTeamDiscussionMessages(messages: Message[]): MessageRenderItem[] {
  const items: MessageRenderItem[] = [];
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index];
    if (!message) continue;
    const team = message.metadata?.team as TeamMetadata | undefined;
    if (!team?.sessionId || team.phase === "summary") {
      items.push({ type: "message", message });
      continue;
    }
    const grouped: Message[] = [message];
    let nextIndex = index + 1;
    while (nextIndex < messages.length) {
      const next = messages[nextIndex];
      const nextTeam = next?.metadata?.team as TeamMetadata | undefined;
      if (
        !next ||
        !nextTeam?.sessionId ||
        nextTeam.phase === "summary" ||
        nextTeam.sessionId !== team.sessionId
      ) {
        break;
      }
      grouped.push(next);
      nextIndex += 1;
    }
    items.push({ type: "team", sessionID: team.sessionId, messages: grouped });
    index = nextIndex - 1;
  }
  return items;
}

export const TeamDiscussionItem = memo(function TeamDiscussionItem({
  messages,
  agentByID,
  messagesByID,
  workspacePath,
  workspaceId,
  getToken,
  token,
  orgId,
  projectId,
  baseUrl,
  customFetch,
  ...callbacks
}: MessageItemCallbacks & {
  messages: Message[];
  agentByID: ReadonlyMap<string, Agent>;
  messagesByID: ReadonlyMap<string, Message>;
  workspacePath?: string;
  workspaceId?: string;
  getToken: () => string | null;
  token?: string | null;
  orgId?: string | null;
  projectId?: string | null;
  baseUrl?: string;
  customFetch?: typeof fetch;
}) {
  const [open, setOpen] = useState(false);
  const participants = Array.from(
    new Set(
      messages
        .map((m) => agentByID.get(m.senderId)?.name)
        .filter((name): name is string => Boolean(name)),
    ),
  );
  const title =
    participants.length > 0 ? `Team discussion · ${participants.join(", ")}` : "Team discussion";

  return (
    <Collapsible
      open={open}
      onOpenChange={setOpen}
      className="min-w-0 border-l-2 border-border pl-2"
    >
      <CollapsibleTrigger asChild>
        <button
          type="button"
          className="flex w-full min-w-0 items-center gap-2 rounded-md px-2 py-2 text-left text-sm text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground"
        >
          {open ? (
            <ChevronDown className="h-4 w-4 shrink-0" />
          ) : (
            <ChevronRight className="h-4 w-4 shrink-0" />
          )}
          <MessageSquare className="h-4 w-4 shrink-0" />
          <span className="min-w-0 flex-1 truncate">{title}</span>
          <Badge variant="outline" className="shrink-0 text-[11px]">
            {messages.length}
          </Badge>
        </button>
      </CollapsibleTrigger>
      <CollapsibleContent className="space-y-3 pt-2">
        {messages.map((message) => (
          <MessageItem
            key={message.id}
            message={message}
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
            {...callbacks}
          />
        ))}
      </CollapsibleContent>
    </Collapsible>
  );
});

export function MessageReferencePreview({
  replyToId,
  target,
  preview,
  agentByID,
  onOpen,
}: {
  replyToId: string;
  target?: Message;
  preview?: MessageReplyPreview | null;
  agentByID: ReadonlyMap<string, Agent>;
  onOpen?: (messageID: string) => void;
}) {
  const mentionLabels = useContext(MentionLabelsContext);
  const deleted = Boolean(preview?.deleted);
  const label = deleted
    ? "Referenced message"
    : target
      ? target.senderType === "user"
        ? "You"
        : target.senderType === "system"
          ? "System"
          : (agentByID.get(target.senderId)?.name ?? "Agent")
      : preview
        ? preview.senderType === "user"
          ? "You"
          : preview.senderType === "system"
            ? "System"
            : (preview.senderName ?? agentByID.get(preview.senderId)?.name ?? "Agent")
        : "Referenced message";
  const body = deleted
    ? "Referenced message deleted"
    : target
      ? displayMentionLabels(target.body, mentionLabels).replace(/\s+/g, " ").trim() ||
        (target.attachments.length > 0 ? `${target.attachments.length} attachment(s)` : "(empty)")
      : preview
        ? displayMentionLabels(preview.body, mentionLabels).replace(/\s+/g, " ").trim() || "(empty)"
        : "Referenced message unavailable";
  const className =
    "flex min-w-0 max-w-full items-center gap-2 rounded-md border border-border bg-muted/35 px-2 py-1.5 text-left text-xs text-muted-foreground";
  const content = (
    <>
      <Reply className="h-3.5 w-3.5 shrink-0" />
      <span className="shrink-0 font-medium text-foreground">{label}</span>
      <span className="min-w-0 flex-1 truncate">{body}</span>
    </>
  );

  if (!deleted && target && onOpen) {
    return (
      <button
        type="button"
        className={cn(className, "transition-colors hover:bg-muted/70 hover:text-foreground")}
        title="Open referenced message"
        aria-label="Open referenced message"
        onClick={() => onOpen(replyToId)}
      >
        {content}
      </button>
    );
  }
  return <div className={className}>{content}</div>;
}

export function ContextSeparator({ message }: { message: Message }) {
  const mentionLabels = useContext(MentionLabelsContext);
  return (
    <div
      className="flex items-center gap-3 py-2"
      data-message-id={message.id}
      data-testid="context-separator"
    >
      <div className="h-px flex-1 bg-border" />
      <div className="flex min-w-0 shrink items-center gap-2 rounded-full border bg-background px-3 py-1 text-xs text-muted-foreground shadow-sm">
        <span className="truncate font-medium">
          {displayMentionLabels(message.body, mentionLabels)}
        </span>
        <span className="shrink-0 text-[11px]">{formatMessageTimestamp(message.createdAt)}</span>
      </div>
      <div className="h-px flex-1 bg-border" />
    </div>
  );
}
