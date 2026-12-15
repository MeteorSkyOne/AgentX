import { Badge, Button, Card, Input } from "@agentx/web-core/ui";
import {
  ArrowDown,
  ArrowUp,
  ChevronDown,
  ChevronRight,
  GripVertical,
  Pencil,
  Plus,
  SlidersHorizontal,
  Trash2,
} from "lucide-react";
import { useRef, useState } from "react";
import type { RoadmapStage, RoadmapStageWithTasks, RoadmapTask } from "../schema.ts";
import { RoadmapTaskRow } from "./RoadmapTaskRow.tsx";

export interface RoadmapStageCardProps {
  entry: RoadmapStageWithTasks;
  index: number;
  totalStages: number;
  newTaskDraft: string;
  onNewTaskDraftChange: (value: string) => void;
  onAddTask: (stageId: string, title: string) => void;
  onToggleStageStatus: (stage: RoadmapStage) => void;
  onRenameStage: (stageId: string, name: string) => void;
  onEditStageDetails: (stage: RoadmapStage) => void;
  onMoveStage: (stageId: string, direction: -1 | 1) => void;
  onDragStartStage: (stageId: string) => void;
  onDropOnStage: (targetStageId: string) => void;
  onDeleteStage: (stageId: string) => void;
  onToggleTask: (task: RoadmapTask) => void;
  onRenameTask: (taskId: string, title: string) => void;
  onMoveTask: (stageId: string, taskId: string, direction: -1 | 1) => void;
  onReorderTasks: (stageId: string, ids: string[]) => void;
  onDeleteTask: (taskId: string) => void;
}

export function RoadmapStageCard({
  entry,
  index,
  totalStages,
  newTaskDraft,
  onNewTaskDraftChange,
  onAddTask,
  onToggleStageStatus,
  onRenameStage,
  onEditStageDetails,
  onMoveStage,
  onDragStartStage,
  onDropOnStage,
  onDeleteStage,
  onToggleTask,
  onRenameTask,
  onMoveTask,
  onReorderTasks,
  onDeleteTask,
}: RoadmapStageCardProps) {
  const { stage, tasks } = entry;
  const [collapsed, setCollapsed] = useState(false);
  const [editingStage, setEditingStage] = useState(false);
  const [stageNameDraft, setStageNameDraft] = useState(stage.name);
  const draggedTaskIdRef = useRef<string | null>(null);

  const completedCount = tasks.filter((t) => t.completed).length;
  const totalCount = tasks.length;
  const pct = totalCount > 0 ? Math.round((completedCount / totalCount) * 100) : 0;

  const handleDropOnTask = (targetTaskId: string) => {
    const draggedId = draggedTaskIdRef.current;
    draggedTaskIdRef.current = null;
    if (!draggedId || draggedId === targetTaskId) return;
    const currentIds = tasks.map((t) => t.id);
    const fromIdx = currentIds.indexOf(draggedId);
    const toIdx = currentIds.indexOf(targetTaskId);
    if (fromIdx < 0 || toIdx < 0) return;
    const reordered = [...currentIds];
    const [moved] = reordered.splice(fromIdx, 1);
    if (!moved) return;
    reordered.splice(toIdx, 0, moved);
    onReorderTasks(stage.id, reordered);
  };

  return (
    <Card
      data-testid={`roadmap-stage-${stage.id}`}
      draggable={!editingStage}
      onDragStart={(e) => {
        e.dataTransfer?.setData("text/plain", stage.id);
        onDragStartStage(stage.id);
      }}
      onDragOver={(e) => {
        e.preventDefault();
      }}
      onDrop={(e) => {
        e.preventDefault();
        onDropOnStage(stage.id);
      }}
      className="gap-3 p-4"
    >
      <div className="flex flex-wrap items-center gap-2">
        <GripVertical className="size-4 shrink-0 cursor-grab text-muted-foreground/70" />
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          aria-label={collapsed ? `Expand ${stage.name}` : `Collapse ${stage.name}`}
          onClick={() => setCollapsed((c) => !c)}
        >
          {collapsed ? <ChevronRight className="size-4" /> : <ChevronDown className="size-4" />}
        </Button>

        {editingStage ? (
          <form
            className="flex flex-1 items-center gap-1.5"
            onSubmit={(e) => {
              e.preventDefault();
              const trimmed = stageNameDraft.trim();
              if (!trimmed) return;
              setEditingStage(false);
              onRenameStage(stage.id, trimmed);
            }}
          >
            <Input
              aria-label={`Edit stage ${stage.name}`}
              value={stageNameDraft}
              onChange={(e) => setStageNameDraft(e.target.value)}
              className="h-8 flex-1"
            />
            <Button type="submit" size="sm">
              Save
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => setEditingStage(false)}
            >
              Cancel
            </Button>
          </form>
        ) : (
          <strong
            data-testid={`roadmap-stage-name-${stage.id}`}
            className="flex-1 font-display text-base font-bold text-foreground"
          >
            {stage.name}
          </strong>
        )}

        <button
          type="button"
          data-testid={`roadmap-stage-status-${stage.id}`}
          onClick={() => onToggleStageStatus(stage)}
          className="cursor-pointer rounded-full focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
        >
          <Badge variant={stage.status === "completed" ? "default" : "secondary"}>
            {stage.status}
          </Badge>
        </button>

        <span className="font-mono text-xs text-muted-foreground">
          {completedCount}/{totalCount}
        </span>

        <div className="flex items-center gap-1">
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label={`Move stage ${stage.name} up`}
            disabled={index === 0}
            onClick={() => onMoveStage(stage.id, -1)}
          >
            <ArrowUp className="size-3.5" />
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label={`Move stage ${stage.name} down`}
            disabled={index >= totalStages - 1}
            onClick={() => onMoveStage(stage.id, 1)}
          >
            <ArrowDown className="size-3.5" />
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label={`Rename ${stage.name}`}
            onClick={() => {
              setStageNameDraft(stage.name);
              setEditingStage(true);
            }}
          >
            <Pencil className="size-3.5" />
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label={`Stage details for ${stage.name}`}
            onClick={() => onEditStageDetails(stage)}
          >
            <SlidersHorizontal className="size-3.5" />
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label={`Delete ${stage.name}`}
            onClick={() => onDeleteStage(stage.id)}
            className="text-destructive hover:text-destructive"
          >
            <Trash2 className="size-3.5" />
          </Button>
        </div>
      </div>

      {stage.description ? (
        <p className="pl-9 text-xs text-muted-foreground">{stage.description}</p>
      ) : null}

      <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
        <div
          className="h-full rounded-full bg-primary transition-[width] duration-200"
          style={{ width: `${pct}%` }}
        />
      </div>

      {!collapsed ? (
        <div className="flex flex-col gap-2 pl-4 md:pl-7">
          {tasks.map((task, taskIdx) => (
            <RoadmapTaskRow
              key={task.id}
              task={task}
              index={taskIdx}
              totalTasks={tasks.length}
              stageId={stage.id}
              onToggle={onToggleTask}
              onRename={onRenameTask}
              onMove={onMoveTask}
              onDelete={onDeleteTask}
              onDragStartTask={(taskId) => {
                draggedTaskIdRef.current = taskId;
              }}
              onDropOnTask={handleDropOnTask}
            />
          ))}

          <form
            className="mt-1 flex gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              const trimmed = newTaskDraft.trim();
              if (!trimmed) return;
              onAddTask(stage.id, trimmed);
            }}
          >
            <Input
              aria-label={`New task for ${stage.name}`}
              placeholder="Add task…"
              value={newTaskDraft}
              onChange={(e) => onNewTaskDraftChange(e.target.value)}
              className="h-8 flex-1 text-sm"
            />
            <Button type="submit" size="sm" variant="secondary">
              <Plus className="size-3.5" />
              Add task
            </Button>
          </form>
        </div>
      ) : null}
    </Card>
  );
}
