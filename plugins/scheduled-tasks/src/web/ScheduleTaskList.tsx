import { Badge, Button, Card } from "@agentx/web-core/ui";
import { History, Pause, Pencil, Play, Rocket, Trash2 } from "lucide-react";
import type { ScheduledTask } from "../schema.ts";

export interface ScheduleTaskListProps {
  tasks: ScheduledTask[];
  onRunNow: (task: ScheduledTask) => void;
  onSelectHistory: (task: ScheduledTask) => void;
  onEdit: (task: ScheduledTask) => void;
  onToggleEnabled: (task: ScheduledTask) => void;
  onDelete: (task: ScheduledTask) => void;
}

export function ScheduleTaskList({
  tasks,
  onRunNow,
  onSelectHistory,
  onEdit,
  onToggleEnabled,
  onDelete,
}: ScheduleTaskListProps) {
  return (
    <div className="flex flex-col gap-3">
      {tasks.map((task) => (
        <Card key={task.id} data-testid={`schedule-task-${task.id}`} className="gap-2 p-4">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="grid gap-1">
              <div className="flex flex-wrap items-center gap-2">
                <strong
                  data-testid={`schedule-task-name-${task.id}`}
                  className="font-display text-base font-bold text-foreground"
                >
                  {task.name}
                </strong>
                <Badge variant="secondary">{task.kind}</Badge>
                <Badge variant={task.enabled ? "default" : "outline"}>
                  {task.enabled ? "enabled" : "paused"}
                </Badge>
                {task.freshContext ? <Badge variant="outline">fresh context</Badge> : null}
                {!task.notify ? <Badge variant="outline">silent</Badge> : null}
              </div>
              <div className="font-mono text-xs text-muted-foreground">
                {task.schedule} ({task.timezone})
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
              <Button
                type="button"
                size="sm"
                aria-label={`Run ${task.name} now`}
                onClick={() => onRunNow(task)}
              >
                <Rocket className="size-3.5" />
                Run now
              </Button>
              <Button
                type="button"
                variant="outline"
                size="sm"
                aria-label={`History for ${task.name}`}
                onClick={() => onSelectHistory(task)}
              >
                <History className="size-3.5" />
                History
              </Button>
              <Button
                type="button"
                variant="outline"
                size="sm"
                aria-label={`Edit ${task.name}`}
                onClick={() => onEdit(task)}
              >
                <Pencil className="size-3.5" />
                Edit
              </Button>
              <Button
                type="button"
                variant="outline"
                size="sm"
                aria-label={`Toggle ${task.name}`}
                onClick={() => onToggleEnabled(task)}
              >
                {task.enabled ? (
                  <>
                    <Pause className="size-3.5" />
                    Pause
                  </>
                ) : (
                  <>
                    <Play className="size-3.5" />
                    Enable
                  </>
                )}
              </Button>
              <Button
                type="button"
                variant="destructive"
                size="sm"
                aria-label={`Delete ${task.name}`}
                onClick={() => onDelete(task)}
              >
                <Trash2 className="size-3.5" />
                Delete
              </Button>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
            <span>{task.lastRunStatus ? `Last run: ${task.lastRunStatus}` : "Never run"}</span>
            {task.nextRunAt ? <span>· Next: {new Date(task.nextRunAt).toISOString()}</span> : null}
          </div>
        </Card>
      ))}
    </div>
  );
}
