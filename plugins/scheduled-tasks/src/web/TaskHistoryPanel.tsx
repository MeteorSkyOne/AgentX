import {
  Badge,
  Button,
  Card,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@agentx/web-core/ui";
import { Eye, RefreshCw, X } from "lucide-react";
import { useState } from "react";
import type { ScheduledTaskRun } from "../schema.ts";

export interface TaskHistoryPanelProps {
  taskId: string;
  taskName: string;
  runs: ScheduledTaskRun[];
  loading: boolean;
  error: string | null;
  onRefresh: () => void;
  onClose: () => void;
}

export function TaskHistoryPanel({
  taskId,
  taskName,
  runs,
  loading,
  error,
  onRefresh,
  onClose,
}: TaskHistoryPanelProps) {
  const [detailRun, setDetailRun] = useState<ScheduledTaskRun | null>(null);

  return (
    <Card data-testid={`schedule-history-${taskId}`} className="gap-3 bg-muted/30 p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <strong className="font-display text-base font-bold text-foreground">
          Run History · {taskName}
        </strong>
        <div className="flex items-center gap-2">
          <Button type="button" variant="outline" size="sm" onClick={onRefresh}>
            <RefreshCw className="size-3.5" />
            Refresh runs
          </Button>
          <Button type="button" variant="secondary" size="sm" onClick={onClose}>
            <X className="size-3.5" />
            Close history
          </Button>
        </div>
      </div>

      {error ? (
        <div
          role="alert"
          className="rounded-xl border-2 border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive"
        >
          {error}
        </div>
      ) : null}

      {loading && runs.length === 0 ? (
        <div className="text-xs text-muted-foreground">Loading run history…</div>
      ) : runs.length === 0 ? (
        <div className="text-xs text-muted-foreground">No runs recorded yet.</div>
      ) : (
        <div className="flex flex-col gap-2">
          {runs.map((run) => (
            <div
              key={run.id}
              data-testid={`schedule-run-${run.id}`}
              className="grid gap-1.5 rounded-xl border-2 border-border bg-card p-3 text-xs"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <Badge
                    data-testid="schedule-run-status"
                    variant={
                      run.status === "failed"
                        ? "destructive"
                        : run.status === "completed"
                          ? "default"
                          : "secondary"
                    }
                  >
                    {run.status}
                  </Badge>
                  <span className="text-muted-foreground">({run.trigger})</span>
                  <span className="font-mono text-muted-foreground">
                    started {new Date(run.startedAt).toISOString()}
                  </span>
                  {run.exitCode !== null ? (
                    <Badge variant="outline">exit {run.exitCode}</Badge>
                  ) : null}
                  {run.outputTruncated ? <Badge variant="outline">[truncated]</Badge> : null}
                </div>
                {run.stdout || run.stderr || run.error ? (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => setDetailRun(run)}
                  >
                    <Eye className="size-3.5" />
                    View output
                  </Button>
                ) : null}
              </div>

              {run.error ? (
                <div className="font-medium text-destructive">Error: {run.error}</div>
              ) : null}
              {run.stdout ? (
                <pre
                  data-testid="schedule-run-stdout"
                  className="m-0 max-h-40 overflow-x-auto rounded-lg border border-border bg-background p-2 font-mono text-xs text-foreground"
                >
                  {run.stdout}
                </pre>
              ) : null}
              {run.stderr ? (
                <pre
                  data-testid="schedule-run-stderr"
                  className="m-0 max-h-32 overflow-x-auto rounded-lg border border-destructive/40 bg-destructive/10 p-2 font-mono text-xs text-destructive"
                >
                  {run.stderr}
                </pre>
              ) : null}
            </div>
          ))}
        </div>
      )}

      <Dialog
        open={Boolean(detailRun)}
        onOpenChange={(open) => {
          if (!open) setDetailRun(null);
        }}
      >
        <DialogContent
          showCloseButton={false}
          data-testid="schedule-run-detail-dialog"
          className="sm:max-w-2xl"
        >
          <DialogHeader>
            <DialogTitle>Execution Output · {taskName}</DialogTitle>
            <DialogDescription>
              {detailRun
                ? `Status: ${detailRun.status} · Trigger: ${detailRun.trigger}${
                    detailRun.exitCode !== null ? ` · Exit ${detailRun.exitCode}` : ""
                  }`
                : ""}
            </DialogDescription>
          </DialogHeader>
          {detailRun ? (
            <div className="grid max-h-[60vh] gap-3 overflow-y-auto text-xs">
              {detailRun.error ? (
                <div className="rounded-lg border border-destructive/40 bg-destructive/10 p-2.5 text-destructive">
                  Error: {detailRun.error}
                </div>
              ) : null}
              {detailRun.stdout ? (
                <div className="grid gap-1">
                  <div className="font-display font-bold text-foreground">Stdout</div>
                  <pre className="m-0 max-h-64 overflow-auto rounded-lg border border-border bg-background p-2.5 font-mono text-foreground">
                    {detailRun.stdout}
                  </pre>
                </div>
              ) : null}
              {detailRun.stderr ? (
                <div className="grid gap-1">
                  <div className="font-display font-bold text-destructive">Stderr</div>
                  <pre className="m-0 max-h-48 overflow-auto rounded-lg border border-destructive/40 bg-destructive/10 p-2.5 font-mono text-destructive">
                    {detailRun.stderr}
                  </pre>
                </div>
              ) : null}
            </div>
          ) : null}
          <DialogFooter>
            <Button type="button" variant="secondary" onClick={() => setDetailRun(null)}>
              Close output
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </Card>
  );
}
