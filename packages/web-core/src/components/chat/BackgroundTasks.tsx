import type { ConversationType } from "@agentx/protocol";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Activity,
  Bot,
  ChevronDown,
  ChevronRight,
  FileText,
  Loader2,
  Maximize2,
  Square,
  SquareTerminal,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { ApiClient } from "../../api/client.ts";
import {
  type ScopedBackgroundTask,
  selectBackgroundTasksForConversation,
  useStreamStore,
} from "../../stores/streamStore.ts";
import { Button } from "../../ui/button.tsx";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "../../ui/dialog.tsx";

const OUTPUT_REFRESH_MS = 2000;

export function formatTaskDuration(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${String(seconds % 60).padStart(2, "0")}s`;
  return `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, "0")}m`;
}

const kindMeta: Record<string, { label: string; Icon: typeof Bot }> = {
  shell: { label: "Shell", Icon: SquareTerminal },
  monitor: { label: "Monitor", Icon: Activity },
  agent: { label: "Subagent", Icon: Bot },
};

export interface BackgroundTasksPanelProps {
  api: ApiClient;
  userId: string | null;
  token: string | null;
  convType: ConversationType;
  convId: string;
}

export function BackgroundTasksPanel({
  api,
  userId,
  token,
  convType,
  convId,
}: BackgroundTasksPanelProps) {
  const allTasks = useStreamStore((s) => s.backgroundTasks);
  const hydrateBackgroundTasks = useStreamStore((s) => s.hydrateBackgroundTasks);
  const removeBackgroundTask = useStreamStore((s) => s.removeBackgroundTask);
  const queryClient = useQueryClient();
  const [expanded, setExpanded] = useState(true);

  const tasksQuery = useQuery({
    queryKey: ["background-tasks", userId, convType, convId],
    enabled: Boolean(convId && token && userId),
    queryFn: async () => {
      const fetchedAtSeq = useStreamStore.getState().getConversationSeq(convType, convId);
      const items = await api.backgroundTasks(convType, convId);
      return { items, fetchedAtSeq };
    },
  });

  useEffect(() => {
    if (tasksQuery.data && tasksQuery.dataUpdatedAt > 0) {
      hydrateBackgroundTasks(convType, convId, tasksQuery.data.items, tasksQuery.data.fetchedAtSeq);
    }
  }, [convType, convId, tasksQuery.data, tasksQuery.dataUpdatedAt, hydrateBackgroundTasks]);

  const tasks = selectBackgroundTasksForConversation(allTasks, convType, convId);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (tasks.length === 0) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [tasks.length]);

  if (tasks.length === 0) return null;

  return (
    <div
      data-testid="background-tasks-panel"
      className="space-y-1 border-t border-border bg-muted/30 px-3 py-2 text-xs text-muted-foreground md:px-4"
    >
      <button
        type="button"
        className="flex items-center gap-1 text-left"
        aria-expanded={expanded}
        onClick={() => setExpanded((v) => !v)}
      >
        {expanded ? (
          <ChevronDown className="h-3.5 w-3.5" />
        ) : (
          <ChevronRight className="h-3.5 w-3.5" />
        )}
        <span className="font-medium text-foreground">Background tasks</span>
        <span className="flex items-center gap-1">
          <Loader2 className="h-3 w-3 animate-spin" />
          {tasks.length} running
        </span>
      </button>
      {expanded && (
        <div className="flex flex-col gap-1">
          {tasks.map((task) => (
            <BackgroundTaskRow
              key={`${task.agentId}:${task.id}`}
              api={api}
              convType={convType}
              convId={convId}
              task={task}
              now={now}
              onStopped={() => {
                removeBackgroundTask(convType, convId, task.agentId, task.id);
                void queryClient.invalidateQueries({
                  queryKey: ["background-tasks", userId, convType, convId],
                });
              }}
            />
          ))}
        </div>
      )}
    </div>
  );
}

function BackgroundTaskRow({
  api,
  convType,
  convId,
  task,
  now,
  onStopped,
}: {
  api: ApiClient;
  convType: ConversationType;
  convId: string;
  task: ScopedBackgroundTask;
  now: number;
  onStopped: () => void;
}) {
  const [showOutput, setShowOutput] = useState(false);
  const [modalOpen, setModalOpen] = useState(false);

  const outputQuery = useQuery({
    queryKey: ["background-task-output", convType, convId, task.agentId, task.id],
    enabled: (showOutput || modalOpen) && task.hasOutput,
    refetchInterval: showOutput || modalOpen ? OUTPUT_REFRESH_MS : false,
    queryFn: () => api.backgroundTaskOutput(convType, convId, task.agentId, task.id),
  });

  const stopMutation = useMutation({
    mutationFn: () => api.stopBackgroundTask(convType, convId, task.agentId, task.id),
    onSuccess: onStopped,
  });

  const meta = kindMeta[task.kind] ?? { label: task.kind, Icon: SquareTerminal };
  const Icon = meta.Icon;
  const duration = formatTaskDuration(now - task.startedAt);
  const primaryText = task.description || task.command || meta.label;
  const preRef = useRef<HTMLPreElement>(null);

  useEffect(() => {
    if (preRef.current) {
      preRef.current.scrollTop = preRef.current.scrollHeight;
    }
  }, []);

  return (
    <div data-task-id={task.id} className="rounded-md border border-border bg-card px-2 py-1">
      <div className="flex min-h-6 items-center gap-2">
        <Icon className="h-3.5 w-3.5 shrink-0" aria-label={meta.label} />
        <span className="min-w-0 flex-1 truncate text-foreground" title={primaryText}>
          {primaryText}
        </span>
        <span className="shrink-0 text-muted-foreground">({task.agentId})</span>
        <span className="shrink-0 text-foreground">Running · {duration}</span>
        {task.hasOutput && (
          <>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="h-6 w-6 shrink-0"
              title={showOutput ? "Hide output" : "Show output"}
              aria-label={showOutput ? "Hide output" : "Show output"}
              onClick={() => setShowOutput((v) => !v)}
            >
              <FileText className="h-3.5 w-3.5" />
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="h-6 w-6 shrink-0"
              title="Open output log modal"
              aria-label="Open output log modal"
              onClick={() => setModalOpen(true)}
            >
              <Maximize2 className="h-3.5 w-3.5" />
            </Button>
          </>
        )}
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="h-6 shrink-0 gap-1 px-1.5 text-xs text-destructive hover:bg-destructive/10 hover:text-destructive"
          title="Stop task"
          aria-label="Stop task"
          disabled={stopMutation.isPending}
          onClick={() => stopMutation.mutate()}
        >
          <Square className="h-2.5 w-2.5 fill-current" />
          <span>{stopMutation.isPending ? "Stopping…" : "Stop"}</span>
        </Button>
      </div>
      {stopMutation.isError && (
        <div className="pb-1 text-destructive">{stopMutation.error.message}</div>
      )}
      {showOutput && (
        <div className="pt-1">
          {outputQuery.data?.truncated && (
            <div className="py-0.5 italic">Earlier output omitted.</div>
          )}
          <pre
            ref={preRef}
            className="max-h-48 overflow-auto whitespace-pre-wrap break-all rounded border border-border bg-background p-2 font-mono text-[11px] leading-snug text-foreground"
          >
            {outputQuery.isPending
              ? "Loading output…"
              : outputQuery.isError
                ? "Could not load output."
                : outputQuery.data?.output || "No output yet."}
          </pre>
        </div>
      )}
      <Dialog open={modalOpen} onOpenChange={setModalOpen}>
        <DialogContent className="flex h-[min(75vh,40rem)] max-w-[calc(100vw-2rem)] flex-col gap-2 sm:max-w-3xl">
          <DialogHeader>
            <DialogTitle className="truncate text-sm">{primaryText}</DialogTitle>
            <DialogDescription>
              {meta.label} · {task.agentId} · Running {duration}
            </DialogDescription>
          </DialogHeader>
          {outputQuery.data?.truncated && (
            <div className="text-xs italic text-muted-foreground">Earlier output omitted.</div>
          )}
          <pre className="min-h-0 flex-1 overflow-auto whitespace-pre-wrap break-all rounded-md border border-border bg-background p-3 font-mono text-xs leading-relaxed text-foreground">
            {outputQuery.isPending
              ? "Loading output…"
              : outputQuery.isError
                ? "Could not load output."
                : outputQuery.data?.output || "No output yet."}
          </pre>
        </DialogContent>
      </Dialog>
    </div>
  );
}
