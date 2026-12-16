import {
  Braces,
  Brain,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  CircleAlert,
  Sparkles,
  Wrench,
} from "lucide-react";
import { lazy, Suspense, useEffect, useRef, useState } from "react";
import type { ProcessItemDetail } from "../../api/types.ts";
import { Button } from "../../ui/button.tsx";
import { cn } from "../../ui/cn.ts";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "../../ui/collapsible.tsx";
import { ScrollArea } from "../../ui/scroll-area.tsx";
import {
  formatJSON,
  processEntryKey,
  processItemKey,
  rawProcessValue,
  shortID,
  toolFragmentNames,
  toolPreview,
} from "./processItemPreview.ts";
import {
  type DisplayProcessEntry,
  type DisplayProcessItem,
  type DisplayProcessToolFragment,
  type ExtendedProcessItem,
  mergeToolProcessPair,
  skillInvocation,
} from "./subagentGrouping.ts";

const MarkdownRenderer = lazy(() =>
  import("./MarkdownRenderer.tsx").then((m) => ({ default: m.MarkdownRenderer })),
);

export { processEntryKey, processItemKey };

export type FetchProcessItemFn = (messageId: string, index: number) => Promise<ProcessItemDetail>;

export function ProcessEntryRow({
  item,
  messageID,
  onFetchProcessItem,
}: {
  item: DisplayProcessEntry;
  messageID?: string;
  onFetchProcessItem?: FetchProcessItemFn;
}) {
  if ("items" in item && item.type === "tool_fragment") {
    return (
      <ToolFragmentRow item={item} messageID={messageID} onFetchProcessItem={onFetchProcessItem} />
    );
  }
  return <ProcessRow item={item} messageID={messageID} onFetchProcessItem={onFetchProcessItem} />;
}

export function ProcessRow({
  item,
  messageID,
  onFetchProcessItem,
}: {
  item: DisplayProcessItem;
  messageID?: string;
  onFetchProcessItem?: FetchProcessItemFn;
}) {
  if (item.type === "thinking") {
    return (
      <div className="space-y-1 text-xs text-muted-foreground">
        <div className="flex items-center gap-1.5 font-medium not-italic">
          <Brain className="h-3 w-3" />
          <span>Thinking</span>
        </div>
        {item.text && (
          <div className="rounded-md bg-muted/30 px-3 py-2 italic">
            <Suspense fallback={<p className="whitespace-pre-wrap">{item.text}</p>}>
              <MarkdownRenderer text={item.text} />
            </Suspense>
          </div>
        )}
      </div>
    );
  }
  return (
    <ToolProcessRow item={item} messageID={messageID} onFetchProcessItem={onFetchProcessItem} />
  );
}

function ToolFragmentRow({
  item,
  messageID,
  onFetchProcessItem,
}: {
  item: DisplayProcessToolFragment;
  messageID?: string;
  onFetchProcessItem?: FetchProcessItemFn;
}) {
  const [open, setOpen] = useState(false);
  const label = item.items.length === 1 ? "1 tool" : `${item.items.length} tools`;
  const names = toolFragmentNames(item.items);

  return (
    <Collapsible
      open={open}
      onOpenChange={setOpen}
      className="rounded-md border border-border/60 bg-muted/15 p-2.5 text-xs"
    >
      <CollapsibleTrigger className="flex w-full min-w-0 items-center gap-2 text-left text-muted-foreground hover:text-foreground">
        {open ? (
          <ChevronDown className="h-3 w-3 shrink-0" />
        ) : (
          <ChevronRight className="h-3 w-3 shrink-0" />
        )}
        <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-blue-500/10 text-blue-400">
          <Wrench className="h-3.5 w-3.5" />
        </span>
        <span className="font-medium text-foreground">Tools</span>
        <span className="rounded bg-muted px-1.5 py-0.5 text-[11px]">{label}</span>
        {names && <span className="min-w-0 truncate text-[11px]">{names}</span>}
      </CollapsibleTrigger>
      <CollapsibleContent className="space-y-2 pt-2">
        {item.items.map((tool, index) => (
          <ToolProcessRow
            key={processItemKey(tool, index)}
            item={tool}
            messageID={messageID}
            onFetchProcessItem={onFetchProcessItem}
          />
        ))}
      </CollapsibleContent>
    </Collapsible>
  );
}

function ToolProcessRow({
  item,
  messageID,
  onFetchProcessItem,
}: {
  item: DisplayProcessItem;
  messageID?: string;
  onFetchProcessItem?: FetchProcessItemFn;
}) {
  const [detail, setDetail] = useState<DisplayProcessItem | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);
  const canLazyLoad =
    Boolean(messageID) &&
    Boolean(onFetchProcessItem) &&
    item.hasDetails === true &&
    typeof item.processIndex === "number";
  const activeItem = detail ?? item;
  const resultItem =
    activeItem.result ?? (activeItem.type === "tool_result" ? activeItem : undefined);
  const isResultOnly = activeItem.type === "tool_result" && !activeItem.result;
  const hasResult = Boolean(resultItem);
  const status = resultItem?.status ?? activeItem.status;
  const isError = status === "error";
  const [open, setOpen] = useState(!hasResult && !canLazyLoad);
  const raw = rawProcessValue(activeItem);
  const preview = toolPreview(activeItem);
  const skill = skillInvocation(activeItem);

  const fetchInFlightRef = useRef(false);

  useEffect(() => {
    void messageID;
    void item.processIndex;
    setDetail(null);
    setDetailError(null);
    setDetailLoading(false);
    fetchInFlightRef.current = false;
  }, [messageID, item.processIndex]);

  useEffect(() => {
    const processIndex = item.processIndex;
    if (
      !open ||
      !canLazyLoad ||
      !messageID ||
      !onFetchProcessItem ||
      typeof processIndex !== "number" ||
      detail ||
      detailError ||
      fetchInFlightRef.current
    ) {
      return;
    }
    let cancelled = false;
    fetchInFlightRef.current = true;
    setDetailLoading(true);
    void onFetchProcessItem(messageID, processIndex)
      .then((loaded) => {
        if (!cancelled) {
          const base = loaded.item as unknown as ExtendedProcessItem;
          setDetail(
            loaded.result
              ? mergeToolProcessPair(base, loaded.result as unknown as ExtendedProcessItem)
              : base,
          );
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setDetailError(err instanceof Error ? err.message : "Tool details failed");
        }
      })
      .finally(() => {
        fetchInFlightRef.current = false;
        if (!cancelled) setDetailLoading(false);
      });
    return () => {
      cancelled = true;
      fetchInFlightRef.current = false;
    };
  }, [canLazyLoad, detail, detailError, item.processIndex, messageID, onFetchProcessItem, open]);

  return (
    <Collapsible
      open={open}
      onOpenChange={setOpen}
      className="rounded-md border border-border/60 bg-background/35 p-2.5 text-xs"
    >
      <CollapsibleTrigger className="flex w-full flex-wrap items-center gap-2 text-left">
        {open ? (
          <ChevronDown className="h-3 w-3 text-muted-foreground" />
        ) : (
          <ChevronRight className="h-3 w-3 text-muted-foreground" />
        )}
        <span
          className={cn(
            "flex h-5 w-5 items-center justify-center rounded-full",
            isError
              ? "bg-destructive/10 text-destructive"
              : hasResult
                ? "bg-emerald-500/10 text-emerald-400"
                : "bg-blue-500/10 text-blue-400",
          )}
        >
          {isError ? (
            <CircleAlert className="h-3.5 w-3.5" />
          ) : hasResult ? (
            <CheckCircle2 className="h-3.5 w-3.5" />
          ) : (
            <Wrench className="h-3.5 w-3.5" />
          )}
        </span>
        {skill ? (
          <>
            <span className="font-medium text-foreground">Skill</span>
            <span className="flex items-center gap-1 rounded bg-violet-500/10 px-1.5 py-0.5 font-mono text-violet-400">
              <Sparkles className="h-3 w-3" />
              {`/${skill.name}`}
            </span>
            {skill.args && (
              <span className="min-w-0 truncate text-muted-foreground">{skill.args}</span>
            )}
          </>
        ) : (
          <>
            <span className="font-medium text-foreground">
              {activeItem.result ? "Tool" : isResultOnly ? "Tool result" : "Tool call"}
            </span>
            {activeItem.toolName && (
              <span className="rounded bg-muted px-1.5 py-0.5 text-muted-foreground">
                {activeItem.toolName}
              </span>
            )}
          </>
        )}
        {status && (
          <span
            className={cn(
              "rounded px-1.5 py-0.5",
              isError ? "bg-destructive/10 text-destructive" : "bg-muted text-muted-foreground",
            )}
          >
            {status}
          </span>
        )}
        {activeItem.toolCallId && (
          <span className="font-mono text-[10px] text-muted-foreground">
            {shortID(activeItem.toolCallId)}
          </span>
        )}
      </CollapsibleTrigger>
      <CollapsibleContent className="space-y-2 pt-2">
        {detailLoading && (
          <div className="rounded-md bg-muted/30 px-3 py-2 text-[11px] text-muted-foreground">
            Loading tool details...
          </div>
        )}
        {detailError && (
          <div className="flex flex-wrap items-center gap-2 rounded-md bg-destructive/10 px-3 py-2 text-[11px] text-destructive">
            <span>{detailError}</span>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-6 px-2 text-[11px]"
              onClick={() => {
                setDetailError(null);
                setDetail(null);
                setOpen(true);
              }}
            >
              Retry
            </Button>
          </div>
        )}
        {preview.title && <div className="font-medium text-muted-foreground">{preview.title}</div>}
        {preview.command && (
          <ScrollArea
            orientation="horizontal"
            className="w-full max-w-full rounded-md bg-sidebar/80"
          >
            <pre className="min-w-max px-3 py-2 font-mono text-[12px] leading-relaxed text-foreground">
              {preview.command}
            </pre>
          </ScrollArea>
        )}
        {preview.body && (
          <ScrollArea className="max-h-64 rounded-md bg-sidebar/80" viewportClassName="max-h-64">
            <pre className="whitespace-pre-wrap px-3 py-2 font-mono text-[12px] leading-relaxed text-muted-foreground">
              {preview.body}
            </pre>
          </ScrollArea>
        )}
        {preview.params.length > 0 && (
          <div className="grid gap-1.5">
            {preview.params.map(([key, value]) => (
              <div
                key={key}
                className="grid grid-cols-[6rem_1fr] gap-2 rounded bg-muted/25 px-2 py-1"
              >
                <span className="truncate text-muted-foreground">{key}</span>
                <span className="min-w-0 truncate font-mono text-[11px] text-foreground">
                  {value}
                </span>
              </div>
            ))}
          </div>
        )}
        {raw !== undefined && (
          <details className="group">
            <summary className="flex cursor-pointer list-none items-center gap-1.5 text-[11px] text-muted-foreground hover:text-foreground">
              <Braces className="h-3 w-3" />
              <span>Details</span>
            </summary>
            <ScrollArea
              orientation="both"
              className="mt-1 max-h-80 rounded-md bg-sidebar"
              viewportClassName="max-h-80"
            >
              <pre className="min-w-max p-3 text-[11px] leading-relaxed text-muted-foreground">
                {formatJSON(raw)}
              </pre>
            </ScrollArea>
          </details>
        )}
      </CollapsibleContent>
    </Collapsible>
  );
}
