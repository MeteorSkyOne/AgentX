import { Button, Card, Input } from "@agentx/web-core/ui";
import { Plus } from "lucide-react";
import { useRef, useState } from "react";
import type { RoadmapStage } from "../schema.ts";
import { RoadmapStageCard } from "./RoadmapStageCard.tsx";
import { StageEditDialog } from "./StageEditDialog.tsx";
import { useRoadmapController } from "./useRoadmapController.ts";

export interface RoadmapViewProps {
  token?: string | null;
  orgId?: string | null;
  projectId?: string | null;
}

export function RoadmapView({ token, projectId }: RoadmapViewProps) {
  const ctrl = useRoadmapController(token, projectId);
  const [editingStage, setEditingStage] = useState<RoadmapStage | null>(null);
  const draggedStageIdRef = useRef<string | null>(null);

  if (!projectId) {
    return (
      <div data-testid="roadmap-view" className="p-6 text-sm text-muted-foreground">
        Select a project to view its roadmap.
      </div>
    );
  }

  const totalTasks = ctrl.stages.reduce((sum, e) => sum + e.tasks.length, 0);
  const completedTasks = ctrl.stages.reduce(
    (sum, e) => sum + e.tasks.filter((t) => t.completed).length,
    0,
  );
  const overallPct = totalTasks > 0 ? Math.round((completedTasks / totalTasks) * 100) : 0;

  const handleDropOnStage = (targetStageId: string) => {
    const draggedId = draggedStageIdRef.current;
    draggedStageIdRef.current = null;
    if (!draggedId || draggedId === targetStageId) return;
    const ids = ctrl.stages.map((s) => s.stage.id);
    const fromIdx = ids.indexOf(draggedId);
    const toIdx = ids.indexOf(targetStageId);
    if (fromIdx < 0 || toIdx < 0) return;
    const reordered = [...ids];
    const [moved] = reordered.splice(fromIdx, 1);
    if (!moved) return;
    reordered.splice(toIdx, 0, moved);
    ctrl.handleReorderStages(reordered);
  };

  return (
    <div
      data-testid="roadmap-view"
      className="mx-auto flex h-full w-full max-w-5xl flex-col gap-4 overflow-y-auto p-4 md:p-6"
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="font-display text-xl font-bold tracking-tight text-foreground">
            Project Roadmap
          </h2>
          <div data-testid="roadmap-summary" className="text-xs text-muted-foreground">
            {ctrl.stages.length} stage(s) · {completedTasks}/{totalTasks} tasks completed
          </div>
        </div>
        <div className="flex min-w-36 items-center gap-2">
          <div className="h-2 flex-1 overflow-hidden rounded-full border border-border bg-muted">
            <div
              className="h-full bg-primary transition-[width] duration-200"
              style={{ width: `${overallPct}%` }}
            />
          </div>
          <span className="font-mono text-xs text-muted-foreground">{overallPct}%</span>
        </div>
      </div>

      {ctrl.errorMessage ? (
        <div
          role="alert"
          className="rounded-xl border-2 border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive"
        >
          {ctrl.errorMessage}
        </div>
      ) : null}

      <Card className="p-3">
        <form
          className="flex gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            ctrl.handleCreateStage();
          }}
        >
          <Input
            aria-label="New stage name"
            placeholder="Add roadmap stage…"
            value={ctrl.newStageName}
            onChange={(e) => ctrl.setNewStageName(e.target.value)}
            className="flex-1"
          />
          <Button type="submit" size="sm">
            <Plus className="size-4" />
            Add stage
          </Button>
        </form>
      </Card>

      {ctrl.loading && ctrl.stages.length === 0 ? (
        <div className="text-sm text-muted-foreground">Loading roadmap…</div>
      ) : ctrl.stages.length === 0 ? (
        <div className="rounded-xl border-2 border-dashed border-border bg-card/50 p-6 text-center text-sm text-muted-foreground">
          No roadmap stages yet. Add your first stage above.
        </div>
      ) : (
        <div className="flex flex-col gap-3">
          {ctrl.stages.map((entry, idx) => (
            <RoadmapStageCard
              key={entry.stage.id}
              entry={entry}
              index={idx}
              totalStages={ctrl.stages.length}
              newTaskDraft={ctrl.taskDrafts[entry.stage.id] ?? ""}
              onNewTaskDraftChange={(val) =>
                ctrl.setTaskDrafts((prev) => ({ ...prev, [entry.stage.id]: val }))
              }
              onAddTask={ctrl.handleAddTask}
              onToggleStageStatus={ctrl.handleToggleStageStatus}
              onRenameStage={ctrl.handleRenameStage}
              onEditStageDetails={setEditingStage}
              onMoveStage={ctrl.handleMoveStage}
              onDragStartStage={(stageId) => {
                draggedStageIdRef.current = stageId;
              }}
              onDropOnStage={handleDropOnStage}
              onDeleteStage={ctrl.handleDeleteStage}
              onToggleTask={ctrl.handleToggleTask}
              onRenameTask={ctrl.handleRenameTask}
              onMoveTask={ctrl.handleMoveTask}
              onReorderTasks={ctrl.handleReorderTasks}
              onDeleteTask={ctrl.handleDeleteTask}
            />
          ))}
        </div>
      )}

      <StageEditDialog
        stage={editingStage}
        onClose={() => setEditingStage(null)}
        onSave={ctrl.handleUpdateStage}
      />
    </div>
  );
}
