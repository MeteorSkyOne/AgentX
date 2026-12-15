import { Bot, CheckCircle2, ChevronDown, ChevronRight, Square } from "lucide-react";
import { useMemo, useState } from "react";
import { cn } from "../../ui/cn.ts";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "../../ui/collapsible.tsx";
import { type FetchProcessItemFn, ProcessRow } from "./ProcessItemCard.tsx";
import { processItemKey } from "./processItemPreview.ts";
import { mergeToolProcessItems, type SubagentGroup } from "./subagentGrouping.ts";

export function StopSubagentButton({
  toolCallID,
  onStopSubagent,
}: {
  toolCallID: string;
  onStopSubagent: (toolCallID: string) => Promise<void>;
}) {
  const [stopping, setStopping] = useState(false);
  return (
    <button
      type="button"
      title="Stop subagent"
      disabled={stopping}
      className={cn(
        "inline-flex shrink-0 items-center gap-1 rounded bg-destructive/10 px-1.5 py-0.5 text-[11px] font-medium text-destructive transition-colors hover:bg-destructive/20",
        stopping && "opacity-50",
      )}
      onClick={(event) => {
        event.preventDefault();
        event.stopPropagation();
        setStopping(true);
        void onStopSubagent(toolCallID).catch(() => setStopping(false));
      }}
    >
      <Square className="h-2.5 w-2.5 fill-current" />
      <span>{stopping ? "stopping…" : "stop"}</span>
    </button>
  );
}

export function SubagentSection({
  group,
  messageID,
  onFetchProcessItem,
  onStopSubagent,
}: {
  group: SubagentGroup;
  messageID?: string;
  onFetchProcessItem?: FetchProcessItemFn;
  onStopSubagent?: (toolCallID: string) => Promise<void>;
}) {
  const [open, setOpen] = useState(false);
  const displayItems = useMemo(() => mergeToolProcessItems(group.items), [group.items]);
  const toolCount = displayItems.filter((item) => item.type !== "thinking").length;
  const label = toolCount === 1 ? "1 tool" : `${toolCount} tools`;

  return (
    <Collapsible
      open={open}
      onOpenChange={setOpen}
      className="rounded-md border border-border/60 bg-muted/15 p-2.5 text-xs"
    >
      <div className="flex w-full min-w-0 items-center gap-2">
        <CollapsibleTrigger className="flex min-w-0 flex-1 items-center gap-2 text-left text-muted-foreground hover:text-foreground">
          {open ? (
            <ChevronDown className="h-3 w-3 shrink-0" />
          ) : (
            <ChevronRight className="h-3 w-3 shrink-0" />
          )}
          <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-purple-500/10 text-purple-400">
            <Bot className={cn("h-3.5 w-3.5", group.active && "animate-pulse")} />
          </span>
          <span className="font-medium text-foreground">Subagent</span>
          <span className="min-w-0 truncate text-[11px]">{group.description}</span>
          {group.active ? (
            <span className="ml-auto flex shrink-0 items-center gap-1 rounded bg-blue-500/10 px-1.5 py-0.5 text-[11px] text-blue-400">
              running
            </span>
          ) : (
            <span className="ml-auto flex shrink-0 items-center gap-1 rounded bg-muted px-1.5 py-0.5 text-[11px]">
              <CheckCircle2 className="h-2.5 w-2.5 text-emerald-400" />
              done
            </span>
          )}
          <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-[11px]">{label}</span>
        </CollapsibleTrigger>
        {group.active && onStopSubagent && (
          <StopSubagentButton toolCallID={group.parentToolCallID} onStopSubagent={onStopSubagent} />
        )}
      </div>
      <CollapsibleContent className="space-y-2 pt-2">
        {displayItems.map((item, index) => (
          <ProcessRow
            key={processItemKey(item, index)}
            item={item}
            messageID={messageID}
            onFetchProcessItem={onFetchProcessItem}
          />
        ))}
      </CollapsibleContent>
    </Collapsible>
  );
}
