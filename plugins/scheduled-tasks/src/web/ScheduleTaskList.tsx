import type { ScheduledTask } from "../schema.ts";

export interface ScheduleTaskListProps {
  tasks: ScheduledTask[];
  onRunNow: (task: ScheduledTask) => void;
  onSelectHistory: (task: ScheduledTask) => void;
  onToggleEnabled: (task: ScheduledTask) => void;
  onDelete: (task: ScheduledTask) => void;
}

export function ScheduleTaskList({
  tasks,
  onRunNow,
  onSelectHistory,
  onToggleEnabled,
  onDelete,
}: ScheduleTaskListProps) {
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
      {tasks.map((task) => (
        <div
          key={task.id}
          data-testid={`schedule-task-${task.id}`}
          style={{
            border: "1px solid #e5e7eb",
            borderRadius: 6,
            padding: 10,
            display: "flex",
            flexDirection: "column",
            gap: 6,
          }}
        >
          <div style={{ display: "flex", justifyContent: "space-between", gap: 8 }}>
            <div>
              <strong data-testid={`schedule-task-name-${task.id}`}>{task.name}</strong>{" "}
              <span style={{ fontSize: 12, color: "#6b7280" }}>
                [{task.kind}] · {task.schedule} ({task.timezone}) ·{" "}
                {task.enabled ? "enabled" : "paused"}
              </span>
            </div>
            <div style={{ display: "flex", gap: 6 }}>
              <button
                type="button"
                aria-label={`Run ${task.name} now`}
                onClick={() => onRunNow(task)}
              >
                Run now
              </button>
              <button
                type="button"
                aria-label={`History for ${task.name}`}
                onClick={() => onSelectHistory(task)}
              >
                History
              </button>
              <button
                type="button"
                aria-label={`Toggle ${task.name}`}
                onClick={() => onToggleEnabled(task)}
              >
                {task.enabled ? "Pause" : "Enable"}
              </button>
              <button
                type="button"
                aria-label={`Delete ${task.name}`}
                onClick={() => onDelete(task)}
              >
                Delete
              </button>
            </div>
          </div>
          <div style={{ fontSize: 12, color: "#6b7280" }}>
            {task.lastRunStatus ? `Last run: ${task.lastRunStatus}` : "Never run"}
            {task.nextRunAt ? ` · Next: ${new Date(task.nextRunAt).toISOString()}` : ""}
          </div>
        </div>
      ))}
    </div>
  );
}
