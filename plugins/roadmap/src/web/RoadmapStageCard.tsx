import { useState } from "react";
import type { RoadmapStage, RoadmapStageWithTasks, RoadmapTask } from "../schema.ts";

export interface RoadmapStageCardProps {
  entry: RoadmapStageWithTasks;
  index: number;
  totalStages: number;
  newTaskDraft: string;
  onNewTaskDraftChange: (value: string) => void;
  onAddTask: (stageId: string, title: string) => void;
  onToggleStageStatus: (stage: RoadmapStage) => void;
  onRenameStage: (stageId: string, name: string) => void;
  onMoveStage: (stageId: string, direction: -1 | 1) => void;
  onDeleteStage: (stageId: string) => void;
  onToggleTask: (task: RoadmapTask) => void;
  onRenameTask: (taskId: string, title: string) => void;
  onMoveTask: (stageId: string, taskId: string, direction: -1 | 1) => void;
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
  onMoveStage,
  onDeleteStage,
  onToggleTask,
  onRenameTask,
  onMoveTask,
  onDeleteTask,
}: RoadmapStageCardProps) {
  const { stage, tasks } = entry;
  const [collapsed, setCollapsed] = useState(false);
  const [editingStage, setEditingStage] = useState(false);
  const [stageNameDraft, setStageNameDraft] = useState(stage.name);
  const [editingTaskId, setEditingTaskId] = useState<string | null>(null);
  const [taskTitleDraft, setTaskTitleDraft] = useState("");

  const completedCount = tasks.filter((t) => t.completed).length;
  const totalCount = tasks.length;

  return (
    <div
      data-testid={`roadmap-stage-${stage.id}`}
      style={{
        border: "1px solid #d1d5db",
        borderRadius: 8,
        padding: 12,
        background: "#ffffff",
        display: "flex",
        flexDirection: "column",
        gap: 8,
      }}
    >
      <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
        <button
          type="button"
          aria-label={collapsed ? `Expand ${stage.name}` : `Collapse ${stage.name}`}
          onClick={() => setCollapsed((c) => !c)}
        >
          {collapsed ? "▸" : "▾"}
        </button>

        {editingStage ? (
          <form
            style={{ display: "inline-flex", gap: 4, flex: 1 }}
            onSubmit={(e) => {
              e.preventDefault();
              const trimmed = stageNameDraft.trim();
              if (!trimmed) return;
              setEditingStage(false);
              onRenameStage(stage.id, trimmed);
            }}
          >
            <input
              aria-label={`Edit stage ${stage.name}`}
              value={stageNameDraft}
              onChange={(e) => setStageNameDraft(e.target.value)}
              style={{ flex: 1 }}
            />
            <button type="submit">Save</button>
            <button type="button" onClick={() => setEditingStage(false)}>
              Cancel
            </button>
          </form>
        ) : (
          <strong data-testid={`roadmap-stage-name-${stage.id}`} style={{ flex: 1 }}>
            {stage.name}
          </strong>
        )}

        <button
          type="button"
          data-testid={`roadmap-stage-status-${stage.id}`}
          onClick={() => onToggleStageStatus(stage)}
          style={{ fontSize: 12 }}
        >
          {stage.status}
        </button>

        <span style={{ fontSize: 12, color: "#6b7280" }}>
          {completedCount}/{totalCount}
        </span>

        <button
          type="button"
          aria-label={`Move stage ${stage.name} up`}
          disabled={index === 0}
          onClick={() => onMoveStage(stage.id, -1)}
        >
          ↑
        </button>
        <button
          type="button"
          aria-label={`Move stage ${stage.name} down`}
          disabled={index >= totalStages - 1}
          onClick={() => onMoveStage(stage.id, 1)}
        >
          ↓
        </button>
        <button
          type="button"
          aria-label={`Rename ${stage.name}`}
          onClick={() => {
            setStageNameDraft(stage.name);
            setEditingStage(true);
          }}
        >
          Edit
        </button>
        <button
          type="button"
          aria-label={`Delete ${stage.name}`}
          onClick={() => onDeleteStage(stage.id)}
        >
          Delete
        </button>
      </div>

      {!collapsed ? (
        <div style={{ display: "flex", flexDirection: "column", gap: 6, paddingLeft: 18 }}>
          {tasks.map((task, taskIdx) => (
            <div
              key={task.id}
              data-testid={`roadmap-task-${task.id}`}
              style={{ display: "flex", alignItems: "center", gap: 8 }}
            >
              <input
                type="checkbox"
                aria-label={`Complete ${task.title}`}
                checked={task.completed}
                onChange={() => onToggleTask(task)}
              />
              {editingTaskId === task.id ? (
                <form
                  style={{ display: "inline-flex", gap: 4, flex: 1 }}
                  onSubmit={(e) => {
                    e.preventDefault();
                    const trimmed = taskTitleDraft.trim();
                    if (!trimmed) return;
                    setEditingTaskId(null);
                    onRenameTask(task.id, trimmed);
                  }}
                >
                  <input
                    aria-label={`Edit task ${task.title}`}
                    value={taskTitleDraft}
                    onChange={(e) => setTaskTitleDraft(e.target.value)}
                    style={{ flex: 1 }}
                  />
                  <button type="submit">Save</button>
                  <button type="button" onClick={() => setEditingTaskId(null)}>
                    Cancel
                  </button>
                </form>
              ) : (
                <span
                  style={{
                    flex: 1,
                    textDecoration: task.completed ? "line-through" : "none",
                    color: task.completed ? "#6b7280" : "inherit",
                  }}
                >
                  {task.title}
                </span>
              )}

              <button
                type="button"
                aria-label={`Move task ${task.title} up`}
                disabled={taskIdx === 0}
                onClick={() => onMoveTask(stage.id, task.id, -1)}
              >
                ↑
              </button>
              <button
                type="button"
                aria-label={`Move task ${task.title} down`}
                disabled={taskIdx >= tasks.length - 1}
                onClick={() => onMoveTask(stage.id, task.id, 1)}
              >
                ↓
              </button>
              <button
                type="button"
                aria-label={`Rename task ${task.title}`}
                onClick={() => {
                  setTaskTitleDraft(task.title);
                  setEditingTaskId(task.id);
                }}
              >
                Edit
              </button>
              <button
                type="button"
                aria-label={`Delete task ${task.title}`}
                onClick={() => onDeleteTask(task.id)}
              >
                ×
              </button>
            </div>
          ))}

          <form
            style={{ display: "flex", gap: 6, marginTop: 4 }}
            onSubmit={(e) => {
              e.preventDefault();
              const trimmed = newTaskDraft.trim();
              if (!trimmed) return;
              onAddTask(stage.id, trimmed);
            }}
          >
            <input
              aria-label={`New task for ${stage.name}`}
              placeholder="Add task…"
              value={newTaskDraft}
              onChange={(e) => onNewTaskDraftChange(e.target.value)}
              style={{ flex: 1 }}
            />
            <button type="submit">Add task</button>
          </form>
        </div>
      ) : null}
    </div>
  );
}
