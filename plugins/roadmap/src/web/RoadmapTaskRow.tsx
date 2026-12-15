import { Button, Input } from "@agentx/web-core/ui";
import { ArrowDown, ArrowUp, GripVertical, Pencil, Trash2 } from "lucide-react";
import { useState } from "react";
import type { RoadmapTask } from "../schema.ts";

export interface RoadmapTaskRowProps {
  task: RoadmapTask;
  index: number;
  totalTasks: number;
  stageId: string;
  onToggle: (task: RoadmapTask) => void;
  onRename: (taskId: string, title: string) => void;
  onMove: (stageId: string, taskId: string, direction: -1 | 1) => void;
  onDelete: (taskId: string) => void;
  onDragStartTask: (taskId: string) => void;
  onDropOnTask: (targetTaskId: string) => void;
}

export function RoadmapTaskRow({
  task,
  index,
  totalTasks,
  stageId,
  onToggle,
  onRename,
  onMove,
  onDelete,
  onDragStartTask,
  onDropOnTask,
}: RoadmapTaskRowProps) {
  const [editing, setEditing] = useState(false);
  const [titleDraft, setTitleDraft] = useState(task.title);

  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: draggable task item drop target; keyboard reorder buttons are provided alongside
    <div
      data-testid={`roadmap-task-${task.id}`}
      draggable={!editing}
      onDragStart={(e) => {
        e.stopPropagation();
        e.dataTransfer?.setData("text/plain", task.id);
        onDragStartTask(task.id);
      }}
      onDragOver={(e) => {
        e.preventDefault();
        e.stopPropagation();
      }}
      onDrop={(e) => {
        e.preventDefault();
        e.stopPropagation();
        onDropOnTask(task.id);
      }}
      className="flex items-center gap-2 rounded-xl border border-border/70 bg-background/60 px-2.5 py-1.5 transition-colors hover:bg-accent/25"
    >
      <GripVertical className="size-3.5 shrink-0 cursor-grab text-muted-foreground/70" />
      <input
        type="checkbox"
        aria-label={`Complete ${task.title}`}
        checked={task.completed}
        onChange={() => onToggle(task)}
        className="size-4 shrink-0 cursor-pointer rounded border-border accent-primary"
      />
      {editing ? (
        <form
          className="flex flex-1 items-center gap-1.5"
          onSubmit={(e) => {
            e.preventDefault();
            const trimmed = titleDraft.trim();
            if (!trimmed) return;
            setEditing(false);
            onRename(task.id, trimmed);
          }}
        >
          <Input
            aria-label={`Edit task ${task.title}`}
            value={titleDraft}
            onChange={(e) => setTitleDraft(e.target.value)}
            className="h-8 flex-1 text-sm"
          />
          <Button type="submit" size="sm">
            Save
          </Button>
          <Button type="button" variant="outline" size="sm" onClick={() => setEditing(false)}>
            Cancel
          </Button>
        </form>
      ) : (
        <span
          className={
            task.completed
              ? "flex-1 text-sm text-muted-foreground line-through"
              : "flex-1 text-sm text-foreground"
          }
        >
          {task.title}
        </span>
      )}

      <div className="flex shrink-0 items-center gap-1">
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          aria-label={`Move task ${task.title} up`}
          disabled={index === 0}
          onClick={() => onMove(stageId, task.id, -1)}
        >
          <ArrowUp className="size-3.5" />
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          aria-label={`Move task ${task.title} down`}
          disabled={index >= totalTasks - 1}
          onClick={() => onMove(stageId, task.id, 1)}
        >
          <ArrowDown className="size-3.5" />
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          aria-label={`Rename task ${task.title}`}
          onClick={() => {
            setTitleDraft(task.title);
            setEditing(true);
          }}
        >
          <Pencil className="size-3.5" />
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          aria-label={`Delete task ${task.title}`}
          onClick={() => onDelete(task.id)}
          className="text-destructive hover:text-destructive"
        >
          <Trash2 className="size-3.5" />
        </Button>
      </div>
    </div>
  );
}
