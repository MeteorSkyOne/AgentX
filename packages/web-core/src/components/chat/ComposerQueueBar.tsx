import type { Agent, Message } from "@agentx/protocol";
import { ArrowUp, Reply, X } from "lucide-react";
import type { ScopedQueuedPrompt } from "../../stores/streamMerge.ts";
import { Button } from "../../ui/button.tsx";

export function ComposerQueueAndTypingBar({
  typingAgents,
  queuedPrompts,
  mentionAgents,
  steeringQueueIDs,
  deletingQueueIDs,
  onSteer,
  onDelete,
}: {
  typingAgents?: Array<{ name: string }>;
  queuedPrompts: ScopedQueuedPrompt[];
  mentionAgents: Array<Pick<Agent, "id" | "name">>;
  steeringQueueIDs: ReadonlySet<string>;
  deletingQueueIDs: ReadonlySet<string>;
  onSteer?: (queueID: string) => void;
  onDelete?: (queueID: string) => void;
}) {
  const typingLabel =
    typingAgents && typingAgents.length > 0
      ? typingAgents.length === 1
        ? `${typingAgents[0]?.name ?? "Agent"} is typing`
        : `${typingAgents.map((a) => a.name).join(", ")} are typing`
      : null;

  if (!typingLabel && queuedPrompts.length === 0) return null;

  return (
    <div className="space-y-1 px-1 pb-2 text-xs text-muted-foreground">
      {typingLabel && <div className="py-1">{typingLabel}</div>}
      {queuedPrompts.length > 0 && (
        <div className="space-y-1">
          <div className="font-medium text-foreground">Message queue</div>
          <div className="flex flex-col gap-1">
            {queuedPrompts.map((item) => {
              const agent = mentionAgents.find((c) => c.id === item.agentId);
              const steering = steeringQueueIDs.has(item.queueId);
              const deleting = deletingQueueIDs.has(item.queueId);
              return (
                <div
                  key={item.queueId}
                  data-queue-id={item.queueId}
                  className="flex min-h-8 items-center gap-2 rounded-md border border-border bg-muted/35 px-2 py-1"
                >
                  <span className="shrink-0 font-medium text-foreground">
                    {agent?.name ?? item.agentId}
                  </span>
                  <span className="min-w-0 flex-1 truncate">
                    {item.body.replace(/\s+/g, " ").trim() || "(empty)"}
                  </span>
                  {item.canSteer && onSteer && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      className="h-6 w-6 shrink-0"
                      title="Steer into current turn"
                      aria-label="Steer into current turn"
                      disabled={steering}
                      onClick={() => onSteer(item.queueId)}
                    >
                      <ArrowUp className="h-3.5 w-3.5" />
                    </Button>
                  )}
                  {onDelete && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      className="h-6 w-6 shrink-0 text-muted-foreground hover:text-destructive"
                      title="Remove from queue"
                      aria-label="Remove from queue"
                      disabled={deleting || steering}
                      onClick={() => onDelete(item.queueId)}
                    >
                      <X className="h-3.5 w-3.5" />
                    </Button>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}

export function ComposerReplyBanner({
  replyToMessage,
  mentionAgents,
  onCancel,
}: {
  replyToMessage: Message;
  mentionAgents: Array<Pick<Agent, "id" | "name">>;
  onCancel?: () => void;
}) {
  const senderLabel =
    replyToMessage.senderType === "user"
      ? "You"
      : replyToMessage.senderType === "system"
        ? "System"
        : (mentionAgents.find((a) => a.id === replyToMessage.senderId)?.name ?? "Agent");

  return (
    <div className="mb-2 flex min-w-0 items-center gap-2 rounded-md border border-border bg-muted/40 px-2 py-1.5 text-xs">
      <Reply className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
      <span className="shrink-0 font-medium text-foreground">Replying to {senderLabel}</span>
      <span className="min-w-0 flex-1 truncate text-muted-foreground">
        {replyToMessage.body.replace(/\s+/g, " ").trim() || "(empty)"}
      </span>
      {onCancel && (
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="h-6 w-6 shrink-0"
          title="Cancel reply"
          aria-label="Cancel reply"
          onClick={onCancel}
        >
          <X className="h-3.5 w-3.5" />
        </Button>
      )}
    </div>
  );
}
