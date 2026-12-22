import type { Agent, AgentGoal, AgentPlan, Message } from "@agentx/protocol";
import {
  CheckCircle2,
  CircleAlert,
  Copy,
  Pencil,
  Reply,
  RotateCcw,
  Save,
  Trash2,
} from "lucide-react";
import { memo, useEffect, useMemo, useRef, useState } from "react";
import { useAuthStore } from "../../stores/authStore.ts";
import { usePreferencesStore } from "../../stores/preferencesStore.ts";
import { Avatar, AvatarFallback } from "../../ui/avatar.tsx";
import { Badge } from "../../ui/badge.tsx";
import { Button } from "../../ui/button.tsx";
import { copyTextToClipboard } from "../../ui/clipboard.ts";
import { Textarea } from "../../ui/textarea.tsx";
import { AgentAvatar } from "../AgentAvatar.tsx";
import { getSystemCommandName, isContextSeparatorMessage } from "./commandMetadata.ts";
import { MessageAttachments } from "./MessageAttachments.tsx";
import { messageBodyClassName } from "./markdownHelpers.ts";
import {
  type ContextUsageLike,
  contextUsageLabel,
  type MessageMetricsLike,
  messageMetricsParts,
  messageWorkingLabel,
} from "./messageMetrics.ts";
import { type FetchProcessItemFn, InterleavedMessageBody } from "./ProcessTimeline.tsx";
import { RunProgress } from "./RunProgress.tsx";
import {
  type ExtendedProcessItem,
  processFromMetadata,
  replyPlainText,
} from "./subagentGrouping.ts";
import {
  ContextSeparator,
  formatMessageTimestamp,
  groupTeamDiscussionMessages,
  MessageReferencePreview,
  TeamDiscussionItem,
} from "./TeamDiscussionItem.tsx";
import type { WorkspacePathTarget } from "./workspacePaths.ts";

export { formatMessageTimestamp, groupTeamDiscussionMessages, TeamDiscussionItem };

export interface MessageItemCallbacks {
  onUpdateMessage?: (messageID: string, body: string) => Promise<Message>;
  onDeleteMessage?: (message: Message) => Promise<void>;
  onReplyMessage?: (message: Message) => void;
  onRetryMessage?: (message: Message) => Promise<void>;
  onJumpToReplyMessage?: (messageID: string) => void;
  onFetchProcessItem?: FetchProcessItemFn;
  onOpenWorkspacePath?: (target: WorkspacePathTarget) => void;
}

export interface MessageItemProps extends MessageItemCallbacks {
  message: Message;
  display?: { text: string; process: ExtendedProcessItem[] };
  agentByID: ReadonlyMap<string, Agent>;
  messagesByID: ReadonlyMap<string, Message>;
  canRetry?: boolean;
  workspacePath?: string;
  workspaceId?: string;
  getToken: () => string | null;
  token?: string | null;
  orgId?: string | null;
  projectId?: string | null;
  baseUrl?: string;
  customFetch?: typeof fetch;
}

export const MessageItem = memo(function MessageItem(props: MessageItemProps) {
  if (isContextSeparatorMessage(props.message)) {
    return <ContextSeparator message={props.message} />;
  }
  return <ConversationMessageItem {...props} />;
});

function ConversationMessageItem({
  message,
  display,
  agentByID,
  messagesByID,
  canRetry = false,
  workspacePath,
  workspaceId,
  getToken,
  token = null,
  orgId = null,
  projectId = null,
  baseUrl,
  customFetch,
  onUpdateMessage,
  onDeleteMessage,
  onReplyMessage,
  onRetryMessage,
  onJumpToReplyMessage,
  onFetchProcessItem,
  onOpenWorkspacePath,
}: MessageItemProps) {
  const preferences = usePreferencesStore((s) => s.preferences);
  const [editing, setEditing] = useState(false);
  const [draftBody, setDraftBody] = useState(message.body);
  const [pending, setPending] = useState(false);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const userId = useAuthStore((s) => s.user?.id);
  const role = useAuthStore((s) => s.orgRole);
  const isAuthor = message.senderType === "user" && (!userId || userId === message.senderId);
  const canDelete = isAuthor || role === "owner" || role === "admin";
  const isBot = message.senderType === "agent";
  const isSystem = message.senderType === "system";
  const systemCommandName = isSystem ? getSystemCommandName(message) : null;
  const agent = isBot ? agentByID.get(message.senderId) : undefined;
  const label = isBot
    ? (agent?.name ?? message.senderId)
    : isSystem
      ? "System"
      : isAuthor
        ? "You"
        : message.senderId;
  const initial = label.charAt(0).toUpperCase();
  const process = useMemo(
    () => display?.process ?? (isBot ? processFromMetadata(message.metadata) : []),
    [display?.process, isBot, message.metadata],
  );
  const errorText =
    typeof message.metadata?.error === "string" && message.metadata.error.trim() !== ""
      ? message.metadata.error
      : null;
  const metrics = message.metadata?.metrics as MessageMetricsLike | undefined;
  const usageField = message.metadata?.usage as { context?: ContextUsageLike } | undefined;
  const contextUsage = (message.metadata?.contextUsage ??
    message.metadata?.context_usage ??
    usageField?.context) as ContextUsageLike | undefined;
  const goal = message.metadata?.goal as AgentGoal | undefined;
  const plan = message.metadata?.plan as AgentPlan | undefined;
  const metricsParts = isBot ? messageMetricsParts(metrics, preferences) : [];
  const workingLabel = isBot ? messageWorkingLabel(metrics) : null;
  const contextLabel = isBot ? contextUsageLabel(contextUsage) : null;
  const footerMetricsParts = [workingLabel, ...metricsParts, contextLabel].filter(
    (part): part is string => Boolean(part),
  );
  // For agents this link identifies the triggering turn for retry, not a user-selected quote.
  const quoteId = isBot ? undefined : (message.replyToId ?? message.replyTo?.id);

  useEffect(() => {
    if (!editing) setDraftBody(message.body);
    setCopied(false);
  }, [editing, message.body]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
    };
  }, []);

  async function copyMessage() {
    setError(null);
    try {
      const body = isBot
        ? replyPlainText(message.body, processFromMetadata(message.metadata))
        : message.body;
      await copyTextToClipboard(body);
      setCopied(true);
      if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => setCopied(false), 1500);
    } catch (err) {
      setCopied(false);
      setError(err instanceof Error ? err.message : "Copy message failed");
    }
  }

  async function save() {
    if (!onUpdateMessage) return;
    const body = draftBody.trim();
    if (!body && message.attachments.length === 0) return;
    setPending(true);
    setError(null);
    try {
      await onUpdateMessage(message.id, body);
      setEditing(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Update message failed");
    } finally {
      setPending(false);
    }
  }

  async function remove() {
    if (!onDeleteMessage) return;
    if (typeof window !== "undefined" && typeof window.confirm === "function") {
      if (!window.confirm("Delete this message?")) return;
    }
    setPending(true);
    setError(null);
    try {
      await onDeleteMessage(message);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Delete message failed");
    } finally {
      setPending(false);
    }
  }

  async function retry() {
    if (!onRetryMessage) return;
    setPending(true);
    setError(null);
    try {
      await onRetryMessage(message);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Retry failed");
    } finally {
      setPending(false);
    }
  }

  const showRetry = isBot && canRetry && Boolean(onRetryMessage);

  return (
    <div
      className="group flex min-w-0 max-w-full gap-3 rounded-md px-1 py-1 transition-colors hover:bg-muted/50 md:gap-4 md:px-2"
      data-message-id={message.id}
    >
      {!preferences.hideAvatars &&
        (isBot && agent ? (
          <AgentAvatar agentID={agent.id} kind={agent.kind} size="md" className="shrink-0" />
        ) : (
          <Avatar className="h-10 w-10 shrink-0 border-2 border-border">
            <AvatarFallback className="bg-secondary text-sm font-bold">{initial}</AvatarFallback>
          </Avatar>
        ))}

      <div className="min-w-0 flex-1 select-text space-y-1">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-semibold">{label}</span>
          {isBot && (
            <Badge variant="secondary" className="text-xs">
              BOT
            </Badge>
          )}
          {isSystem && (
            <Badge variant="outline" className="text-xs text-muted-foreground">
              {systemCommandName ? `/${systemCommandName}` : "SYSTEM"}
            </Badge>
          )}
          <span
            className="text-xs text-muted-foreground"
            title={new Date(message.createdAt).toLocaleString()}
          >
            {formatMessageTimestamp(message.createdAt)}
          </span>
          {!editing && (
            <div className="ml-auto flex items-center gap-1 opacity-100 transition-opacity focus-within:opacity-100 md:opacity-0 md:group-hover:opacity-100">
              {showRetry && (
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  className="h-7 w-7"
                  title="Retry"
                  aria-label="Retry"
                  disabled={pending}
                  onClick={() => void retry()}
                >
                  <RotateCcw className="h-3.5 w-3.5" />
                </Button>
              )}
              {onReplyMessage && (
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  className="h-7 w-7"
                  title="Reply"
                  aria-label="Reply"
                  disabled={pending}
                  onClick={() => onReplyMessage(message)}
                >
                  <Reply className="h-3.5 w-3.5" />
                </Button>
              )}
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="h-7 w-7"
                title={copied ? "Copied" : "Copy message"}
                aria-label={copied ? "Message copied" : "Copy message"}
                disabled={pending}
                onClick={() => void copyMessage()}
              >
                {copied ? (
                  <CheckCircle2 className="h-3.5 w-3.5" />
                ) : (
                  <Copy className="h-3.5 w-3.5" />
                )}
              </Button>
              {onUpdateMessage && isAuthor && (
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  className="h-7 w-7"
                  title="Edit message"
                  aria-label="Edit message"
                  disabled={pending}
                  onClick={() => {
                    setDraftBody(message.body);
                    setError(null);
                    setEditing(true);
                  }}
                >
                  <Pencil className="h-3.5 w-3.5" />
                </Button>
              )}
              {onDeleteMessage && canDelete && (
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  className="h-7 w-7 text-muted-foreground hover:text-destructive"
                  title="Delete message"
                  aria-label="Delete message"
                  disabled={pending}
                  onClick={() => void remove()}
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </Button>
              )}
            </div>
          )}
        </div>

        {quoteId && (
          <MessageReferencePreview
            replyToId={quoteId}
            target={messagesByID.get(quoteId)}
            preview={message.replyTo}
            agentByID={agentByID}
            onOpen={onJumpToReplyMessage}
          />
        )}

        {editing ? (
          <div className="space-y-2">
            <Textarea
              value={draftBody}
              onChange={(e) => setDraftBody(e.target.value)}
              aria-label="Message body"
              rows={Math.min(8, Math.max(3, draftBody.split("\n").length))}
              className="resize-y"
            />
            {error && <p className="text-sm text-destructive">{error}</p>}
            <div className="flex items-center gap-2">
              <Button
                type="button"
                size="sm"
                className="gap-2"
                onClick={() => void save()}
                disabled={pending || (!draftBody.trim() && message.attachments.length === 0)}
              >
                <Save className="h-4 w-4" />
                Save
              </Button>
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => {
                  setDraftBody(message.body);
                  setError(null);
                  setEditing(false);
                }}
                disabled={pending}
              >
                Cancel
              </Button>
            </div>
          </div>
        ) : (
          <>
            {error && <p className="text-sm text-destructive">{error}</p>}
            <InterleavedMessageBody
              text={display?.text ?? message.body}
              processItems={process}
              messageID={message.id}
              workspacePath={workspacePath}
              workspaceId={workspaceId}
              onOpenWorkspacePath={onOpenWorkspacePath}
              onFetchProcessItem={onFetchProcessItem}
              className={
                isSystem
                  ? `${messageBodyClassName} [&_p]:whitespace-pre-wrap`
                  : messageBodyClassName
              }
              token={token}
              orgId={orgId}
              projectId={projectId}
            />
            {errorText && (
              <div
                role="alert"
                className="flex items-start gap-2 rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive"
              >
                <CircleAlert className="mt-0.5 h-4 w-4 shrink-0" />
                <span className="min-w-0 whitespace-pre-wrap break-words">{errorText}</span>
              </div>
            )}
            {isBot && <RunProgress goal={goal} plan={plan} />}
            <MessageAttachments
              attachments={message.attachments}
              getToken={getToken}
              baseUrl={baseUrl}
              customFetch={customFetch}
            />
            {footerMetricsParts.length > 0 && (
              <div className="flex flex-wrap items-center gap-1.5 text-[11px] font-medium text-muted-foreground">
                {footerMetricsParts.map((part, index) => (
                  <span key={part} className="flex items-center gap-1.5">
                    {index > 0 && <span className="text-muted-foreground/60">·</span>}
                    <span>{part}</span>
                  </span>
                ))}
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
}
