import type { Agent } from "@agentx/protocol";
import { BookOpen, FileText, Image as ImageIcon, Terminal, X } from "lucide-react";
import { useEffect, useRef } from "react";
import type { UploadProgress } from "../../api/types.ts";
import { Button } from "../../ui/button.tsx";
import { cn } from "../../ui/cn.ts";
import { ScrollArea } from "../../ui/scroll-area.tsx";
import { type SlashCommandDefinition, slashCommandKey } from "./composerParsing.ts";
import { type DraftAttachment, formatBytes, isImageFile } from "./useDraftAttachments.ts";

export function CommandAutocompleteMenu({
  commands,
  selectedIndex,
  showAgentBadge,
  onSelect,
}: {
  commands: SlashCommandDefinition[];
  selectedIndex: number;
  showAgentBadge: boolean;
  onSelect: (command: SlashCommandDefinition) => void;
}) {
  const activeItemRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    void selectedIndex;
    activeItemRef.current?.scrollIntoView?.({ block: "nearest" });
  }, [selectedIndex]);

  return (
    <div
      className="absolute bottom-full left-0 z-20 mb-2 w-[min(22rem,calc(100vw-1.5rem))] overflow-hidden rounded-xl border-2 border-border bg-popover shadow-chunk"
      data-testid="composer-command-menu"
    >
      <ScrollArea
        className="max-h-64"
        viewportClassName="max-h-64 overscroll-contain [&>div]:!block [&>div]:!min-w-0 [&>div]:!w-full [&>div]:!max-w-full"
        scrollBarClassName="py-1"
      >
        {commands.map((command, index) => (
          <button
            key={slashCommandKey(command)}
            ref={index === selectedIndex ? activeItemRef : undefined}
            type="button"
            className={cn(
              "flex w-full items-center gap-3 px-3 py-2 text-left text-sm",
              index === selectedIndex ? "bg-accent text-accent-foreground" : "hover:bg-accent/60",
            )}
            onMouseDown={(event) => {
              event.preventDefault();
              onSelect(command);
            }}
          >
            {command.kind === "skill" ? (
              <BookOpen className="h-4 w-4 shrink-0 text-muted-foreground" />
            ) : (
              <Terminal className="h-4 w-4 shrink-0 text-muted-foreground" />
            )}
            <span className="min-w-0 flex-1">
              <span className="flex min-w-0 items-center gap-2">
                <span className="truncate font-medium">/{command.name}</span>
                {command.kind === "skill" && command.agentHandle && showAgentBadge ? (
                  <span className="shrink-0 rounded border border-border bg-background/70 px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
                    @{command.agentHandle}
                  </span>
                ) : null}
              </span>
              <span className="block truncate text-xs text-muted-foreground">
                {command.description}
              </span>
            </span>
          </button>
        ))}
      </ScrollArea>
    </div>
  );
}

export function MentionAutocompleteMenu({
  agents,
  selectedIndex,
  onSelect,
}: {
  agents: Pick<Agent, "id" | "name" | "handle">[];
  selectedIndex: number;
  onSelect: (agent: Pick<Agent, "id" | "name" | "handle">) => void;
}) {
  const activeItemRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    void selectedIndex;
    activeItemRef.current?.scrollIntoView?.({ block: "nearest" });
  }, [selectedIndex]);

  return (
    <div
      className="absolute bottom-full left-0 z-20 mb-2 w-[min(18rem,calc(100vw-1.5rem))] overflow-hidden rounded-xl border-2 border-border bg-popover shadow-chunk"
      data-testid="composer-mention-menu"
    >
      <ScrollArea
        className="max-h-60"
        viewportClassName="max-h-60 overscroll-contain [&>div]:!block [&>div]:!min-w-0 [&>div]:!w-full [&>div]:!max-w-full"
        scrollBarClassName="py-1"
      >
        {agents.map((agent, index) => (
          <button
            key={agent.id}
            ref={index === selectedIndex ? activeItemRef : undefined}
            type="button"
            className={cn(
              "flex w-full items-center justify-between gap-3 px-3 py-2 text-left text-sm",
              index === selectedIndex ? "bg-accent text-accent-foreground" : "hover:bg-accent/60",
            )}
            onMouseDown={(event) => {
              event.preventDefault();
              onSelect(agent);
            }}
          >
            <span className="truncate font-medium">{agent.name}</span>
            <span className="shrink-0 text-xs text-muted-foreground">@{agent.handle}</span>
          </button>
        ))}
      </ScrollArea>
    </div>
  );
}

export function DraftAttachmentPreviews({
  attachments,
  onRemove,
  disabled = false,
}: {
  attachments: DraftAttachment[];
  onRemove: (attachmentID: string) => void;
  disabled?: boolean;
}) {
  if (attachments.length === 0) return null;
  return (
    <div className="mb-2 flex max-h-28 flex-wrap gap-2 overflow-y-auto">
      {attachments.map((attachment) => (
        <div
          key={attachment.id}
          className="flex h-10 max-w-full items-center gap-2 rounded-md border border-border bg-muted/35 px-2 text-xs"
        >
          {attachment.previewURL ? (
            <img
              src={attachment.previewURL}
              alt={attachment.file.name || "attachment"}
              className="h-7 w-7 rounded object-cover"
            />
          ) : isImageFile(attachment.file) ? (
            <ImageIcon className="h-4 w-4 shrink-0 text-muted-foreground" />
          ) : (
            <FileText className="h-4 w-4 shrink-0 text-muted-foreground" />
          )}
          <span className="min-w-0 max-w-48 truncate font-medium">
            {attachment.file.name || "attachment"}
          </span>
          <span className="shrink-0 text-muted-foreground">
            {formatBytes(attachment.file.size)}
          </span>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="h-6 w-6 shrink-0"
            title="Remove attachment"
            aria-label="Remove attachment"
            disabled={disabled}
            onClick={() => onRemove(attachment.id)}
          >
            <X className="h-3.5 w-3.5" />
          </Button>
        </div>
      ))}
    </div>
  );
}

export function UploadProgressBar({ progress }: { progress: UploadProgress | null }) {
  if (!progress) return null;
  const determinate = progress.total > 0;
  const processing = determinate && progress.percent >= 100;
  const label = processing
    ? "Processing upload…"
    : determinate
      ? `Uploading ${formatBytes(progress.loaded)} of ${formatBytes(progress.total)}`
      : "Uploading…";

  return (
    <div className="mb-2 space-y-1">
      <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
        <span className="truncate" aria-live="polite">
          {label}
        </span>
        {determinate && !processing ? (
          <span className="shrink-0 tabular-nums">{progress.percent}%</span>
        ) : null}
      </div>
      <div
        className="h-1.5 w-full overflow-hidden rounded-full bg-muted"
        role="progressbar"
        aria-label="Upload progress"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={determinate ? progress.percent : undefined}
      >
        <div
          className={cn(
            "h-full rounded-full bg-primary transition-[width] duration-150",
            determinate ? "" : "w-full animate-pulse",
          )}
          style={determinate ? { width: `${progress.percent}%` } : undefined}
        />
      </div>
    </div>
  );
}
