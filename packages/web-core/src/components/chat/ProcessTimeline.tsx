import { Bot, Brain, CheckCircle2, ChevronDown, ChevronRight, CircleAlert, X } from "lucide-react";
import { Fragment, lazy, Suspense, useContext, useEffect, useMemo, useState } from "react";
import type { ActiveStreamRun } from "../../stores/streamMerge.ts";
import { Avatar, AvatarFallback } from "../../ui/avatar.tsx";
import { Badge } from "../../ui/badge.tsx";
import { Button } from "../../ui/button.tsx";
import { cn } from "../../ui/cn.ts";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "../../ui/collapsible.tsx";
import { AgentAvatar, agentKindColor } from "../AgentAvatar.tsx";
import {
  displayMentionLabels,
  MentionLabelsContext,
  messageBodyClassName,
} from "./markdownHelpers.ts";
import { workingDurationLabel } from "./messageMetrics.ts";
import { type FetchProcessItemFn, ProcessEntryRow, processEntryKey } from "./ProcessItemCard.tsx";
import { RunProgress } from "./RunProgress.tsx";
import { StopSubagentButton, SubagentSection } from "./SubagentSection.tsx";
import {
  type ExtendedProcessItem,
  getSubagentSummary,
  groupProcessFragments,
  mergeToolProcessItems,
  partitionSubagentItems,
  processFromStreaming,
  type SubagentGroup,
  type SubagentInfo,
  splitByProcessBreaks,
} from "./subagentGrouping.ts";
import type { WorkspacePathTarget } from "./workspacePaths.ts";

const MarkdownRenderer = lazy(() =>
  import("./MarkdownRenderer.tsx").then((m) => ({ default: m.MarkdownRenderer })),
);

export { type FetchProcessItemFn, StopSubagentButton };

export function ProcessBlock({
  items,
  subagentGroups = [],
  defaultOpen = false,
  messageID,
  onFetchProcessItem,
  onStopSubagent,
}: {
  items: ExtendedProcessItem[];
  subagentGroups?: SubagentGroup[];
  defaultOpen?: boolean;
  messageID?: string;
  onFetchProcessItem?: FetchProcessItemFn;
  onStopSubagent?: (toolCallID: string) => Promise<void>;
}) {
  const [open, setOpen] = useState(defaultOpen);
  const displayItems = useMemo(() => groupProcessFragments(mergeToolProcessItems(items)), [items]);
  if (displayItems.length === 0 && subagentGroups.length === 0) return null;

  return (
    <Collapsible open={open} onOpenChange={setOpen}>
      <CollapsibleTrigger className="flex items-center gap-1.5 py-1 text-xs text-muted-foreground hover:text-foreground">
        {open ? <ChevronDown className="h-3 w-3" /> : <ChevronRight className="h-3 w-3" />}
        <Brain className="h-3 w-3" />
        <span>Process</span>
        <span className="text-[10px] text-muted-foreground/70">
          {displayItems.length + subagentGroups.length}
        </span>
      </CollapsibleTrigger>
      <CollapsibleContent>
        <div className="space-y-2 border-l border-border/60 py-1 pl-3">
          {displayItems.map((item, index) => (
            <ProcessEntryRow
              key={processEntryKey(item, index)}
              item={item}
              messageID={messageID}
              onFetchProcessItem={onFetchProcessItem}
            />
          ))}
          {subagentGroups.map((group) => (
            <SubagentSection
              key={group.parentToolCallID}
              group={group}
              messageID={messageID}
              onFetchProcessItem={onFetchProcessItem}
              onStopSubagent={onStopSubagent}
            />
          ))}
        </div>
      </CollapsibleContent>
    </Collapsible>
  );
}

export function InterleavedMessageBody({
  text,
  processItems,
  messageID,
  workspacePath,
  workspaceId,
  onOpenWorkspacePath,
  onFetchProcessItem,
  className = messageBodyClassName,
  defaultProcessOpen = false,
  onStopSubagent,
  token = null,
  orgId = null,
  projectId = null,
}: {
  text: string;
  processItems: ExtendedProcessItem[];
  messageID?: string;
  workspacePath?: string;
  workspaceId?: string;
  onOpenWorkspacePath?: (target: WorkspacePathTarget) => void;
  onFetchProcessItem?: FetchProcessItemFn;
  className?: string;
  defaultProcessOpen?: boolean;
  onStopSubagent?: (toolCallID: string) => Promise<void>;
  token?: string | null;
  orgId?: string | null;
  projectId?: string | null;
}) {
  const mentionLabels = useContext(MentionLabelsContext);
  const { mainItems, subagentGroups, mainCounts } = partitionSubagentItems(processItems);
  const segments = splitByProcessBreaks(text, mainItems, mainCounts, subagentGroups);

  const renderMarkdown = (content: string) => (
    <div className={className} data-testid="message-body">
      <Suspense
        fallback={
          <p className="whitespace-pre-wrap">{displayMentionLabels(content, mentionLabels)}</p>
        }
      >
        <MarkdownRenderer
          text={content}
          workspacePath={workspacePath}
          workspaceId={workspaceId}
          onOpenWorkspacePath={onOpenWorkspacePath}
          mentionLabels={mentionLabels}
          token={token}
          orgId={orgId}
          projectId={projectId}
        />
      </Suspense>
    </div>
  );

  if (!segments) {
    return (
      <>
        {(mainItems.length > 0 || subagentGroups.length > 0) && (
          <ProcessBlock
            items={mainItems}
            subagentGroups={subagentGroups}
            defaultOpen={defaultProcessOpen}
            messageID={messageID}
            onFetchProcessItem={onFetchProcessItem}
            onStopSubagent={onStopSubagent}
          />
        )}
        {(text ?? "").trim() !== "" && renderMarkdown(text ?? "")}
      </>
    );
  }

  const segSeen = new Map<string, number>();
  return (
    <>
      {segments.map((segment) => {
        const base = `${segment.text.slice(0, 16)}:${segment.processItems.length}`;
        const count = (segSeen.get(base) ?? 0) + 1;
        segSeen.set(base, count);
        return (
          <Fragment key={`${base}#${count}`}>
            {segment.text.trim() !== "" && renderMarkdown(segment.text)}
            {(segment.processItems.length > 0 || segment.subagentGroups.length > 0) && (
              <ProcessBlock
                items={segment.processItems}
                subagentGroups={segment.subagentGroups}
                defaultOpen={defaultProcessOpen}
                messageID={messageID}
                onFetchProcessItem={onFetchProcessItem}
                onStopSubagent={onStopSubagent}
              />
            )}
          </Fragment>
        );
      })}
    </>
  );
}

export function StreamingItem({
  item,
  agentName,
  agentKind,
  hideAvatar,
  workspacePath,
  workspaceId,
  onOpenWorkspacePath,
  onCancel,
  onStopSubagent,
  token = null,
  orgId = null,
  projectId = null,
}: {
  item: ActiveStreamRun;
  agentName?: string;
  agentKind?: string;
  hideAvatar?: boolean;
  workspacePath?: string;
  workspaceId?: string;
  onOpenWorkspacePath?: (target: WorkspacePathTarget) => void;
  onCancel?: (agentId: string) => void;
  onStopSubagent?: (toolCallID: string) => Promise<void>;
  token?: string | null;
  orgId?: string | null;
  projectId?: string | null;
}) {
  const isError = Boolean(item.error);
  const label = agentName ?? item.agentId;
  const process = processFromStreaming(item);
  const workingLabel = useStreamingWorkingLabel(item);
  const subagents = useMemo(() => getSubagentSummary(process), [process]);

  return (
    <div
      data-agent-id={item.agentId}
      className={cn(
        "group flex min-w-0 max-w-full gap-3 rounded-lg border px-3 py-2.5 md:gap-4",
        isError
          ? "border-destructive/40 bg-destructive/5"
          : "border-dashed border-primary/50 bg-primary/5",
      )}
    >
      {!hideAvatar &&
        (isError ? (
          <Avatar className="h-10 w-10 shrink-0">
            <AvatarFallback className="bg-destructive text-sm text-white">
              <CircleAlert className="h-5 w-5" />
            </AvatarFallback>
          </Avatar>
        ) : item.agentId ? (
          <AgentAvatar
            agentID={item.agentId}
            kind={agentKind ?? "fake"}
            size="md"
            className="shrink-0"
          />
        ) : (
          <Avatar className="h-10 w-10 shrink-0">
            <AvatarFallback
              className={cn("text-sm text-white", agentKindColor(agentKind ?? "fake"))}
            >
              <CircleAlert className="h-5 w-5" />
            </AvatarFallback>
          </Avatar>
        ))}

      <div className="min-w-0 flex-1 select-text space-y-1">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-semibold">{label}</span>
          <Badge variant="secondary" className="text-xs">
            BOT
          </Badge>
          {item.team && (
            <Badge variant="outline" className="text-xs">
              Team · {item.team.phase} #{item.team.turn}
            </Badge>
          )}
          {isError ? (
            <Badge variant="destructive" className="text-xs">
              Failed
            </Badge>
          ) : (
            <span className="animate-pulse text-xs text-primary">streaming...</span>
          )}
          {!isError && onCancel && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="ml-auto h-6 gap-1 px-2 text-xs text-destructive hover:bg-destructive/10 hover:text-destructive"
              aria-label={`Cancel ${item.agentId}`}
              onClick={() => onCancel(item.agentId)}
            >
              <X className="h-3 w-3" />
              Cancel
            </Button>
          )}
        </div>
        {(item.text.trim() !== "" || process.length > 0) && (
          <InterleavedMessageBody
            text={item.text}
            processItems={process}
            workspacePath={workspacePath}
            workspaceId={workspaceId}
            onOpenWorkspacePath={onOpenWorkspacePath}
            className={messageBodyClassName}
            defaultProcessOpen
            onStopSubagent={onStopSubagent}
            token={token}
            orgId={orgId}
            projectId={projectId}
          />
        )}
        {item.error && (
          <div
            role="alert"
            className="flex items-start gap-2 rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive"
          >
            <CircleAlert className="mt-0.5 h-4 w-4 shrink-0" />
            <span className="min-w-0 whitespace-pre-wrap break-words">{item.error}</span>
          </div>
        )}
        <RunProgress goal={item.goal} plan={item.plan} live={!isError} />
        {(workingLabel || subagents.length > 0) && (
          <div className="flex items-center gap-2 text-[11px] font-medium text-muted-foreground">
            {workingLabel && <span>{workingLabel}</span>}
            <SubagentBadge subagents={subagents} onStopSubagent={onStopSubagent} />
          </div>
        )}
      </div>
    </div>
  );
}

function SubagentBadge({
  subagents,
  onStopSubagent,
}: {
  subagents: SubagentInfo[];
  onStopSubagent?: (toolCallID: string) => Promise<void>;
}) {
  const [open, setOpen] = useState(false);
  const activeCount = subagents.filter((s) => s.active).length;
  const totalCount = subagents.length;
  if (totalCount === 0) return null;

  const label =
    activeCount > 0
      ? `${activeCount} subagent${activeCount !== 1 ? "s" : ""}`
      : `${totalCount} subagent${totalCount !== 1 ? "s" : ""} done`;

  return (
    <Collapsible open={open} onOpenChange={setOpen}>
      <CollapsibleTrigger asChild>
        <button
          type="button"
          className={cn(
            "inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] font-medium transition-colors",
            activeCount > 0
              ? "bg-blue-500/10 text-blue-400 hover:bg-blue-500/20"
              : "bg-muted text-muted-foreground hover:bg-muted/80",
          )}
        >
          <Bot className="h-3 w-3" />
          <span>{label}</span>
          {open ? (
            <ChevronDown className="h-2.5 w-2.5" />
          ) : (
            <ChevronRight className="h-2.5 w-2.5" />
          )}
        </button>
      </CollapsibleTrigger>
      <CollapsibleContent>
        <div className="mt-1 space-y-1 rounded-md border border-border/60 bg-background/50 p-2 text-xs">
          {subagents.map((sa) => (
            <div
              key={sa.toolCallID}
              className={cn(
                "flex items-center gap-2 rounded px-2 py-1",
                sa.active ? "text-foreground" : "text-muted-foreground/60",
              )}
            >
              <span
                className={cn(
                  "flex h-4 w-4 shrink-0 items-center justify-center rounded-full",
                  sa.active ? "bg-blue-500/10 text-blue-400" : "bg-emerald-500/10 text-emerald-400",
                )}
              >
                {sa.active ? (
                  <Bot className="h-2.5 w-2.5 animate-pulse" />
                ) : (
                  <CheckCircle2 className="h-2.5 w-2.5" />
                )}
              </span>
              <span className="min-w-0 flex-1 truncate">{sa.description}</span>
              {sa.active && onStopSubagent && (
                <StopSubagentButton toolCallID={sa.toolCallID} onStopSubagent={onStopSubagent} />
              )}
            </div>
          ))}
        </div>
      </CollapsibleContent>
    </Collapsible>
  );
}

function useStreamingWorkingLabel({ elapsedMs, sampledAt, error }: ActiveStreamRun): string | null {
  const [now, setNow] = useState(() => performance.now());
  const live = !error && elapsedMs !== undefined && sampledAt !== undefined;
  useEffect(() => {
    if (!live) return;
    const timer = setInterval(() => setNow(performance.now()), 1000);
    return () => clearInterval(timer);
  }, [live]);
  if (elapsedMs === undefined) return null;
  return workingDurationLabel(elapsedMs + (live ? Math.max(0, now - sampledAt) : 0));
}
