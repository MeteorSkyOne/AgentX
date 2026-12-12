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
  return (
    <div
      data-testid={`schedule-history-${taskId}`}
      style={{
        border: "1px solid #d1d5db",
        borderRadius: 6,
        padding: 12,
        background: "#f9fafb",
        display: "flex",
        flexDirection: "column",
        gap: 8,
      }}
    >
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
        <strong>Run History · {taskName}</strong>
        <div style={{ display: "flex", gap: 6 }}>
          <button type="button" onClick={onRefresh}>
            Refresh runs
          </button>
          <button type="button" onClick={onClose}>
            Close history
          </button>
        </div>
      </div>

      {error ? (
        <div role="alert" style={{ color: "#b91c1c", fontSize: 12 }}>
          {error}
        </div>
      ) : null}

      {loading && runs.length === 0 ? (
        <div style={{ fontSize: 12, color: "#6b7280" }}>Loading run history…</div>
      ) : runs.length === 0 ? (
        <div style={{ fontSize: 12, color: "#6b7280" }}>No runs recorded yet.</div>
      ) : (
        <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
          {runs.map((run) => (
            <div
              key={run.id}
              data-testid={`schedule-run-${run.id}`}
              style={{
                border: "1px solid #e5e7eb",
                borderRadius: 4,
                padding: 8,
                background: "#ffffff",
                fontSize: 12,
              }}
            >
              <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
                <span data-testid="schedule-run-status" style={{ fontWeight: 600 }}>
                  {run.status}
                </span>
                <span>({run.trigger})</span>
                <span>started {new Date(run.startedAt).toISOString()}</span>
                {run.exitCode !== null ? <span>exit {run.exitCode}</span> : null}
                {run.outputTruncated ? <span>[truncated]</span> : null}
              </div>
              {run.error ? (
                <div style={{ color: "#b91c1c", marginTop: 4 }}>Error: {run.error}</div>
              ) : null}
              {run.stdout ? (
                <pre
                  data-testid="schedule-run-stdout"
                  style={{
                    margin: "6px 0 0",
                    padding: 6,
                    background: "#111827",
                    color: "#f9fafb",
                    borderRadius: 4,
                    overflowX: "auto",
                    maxHeight: 160,
                  }}
                >
                  {run.stdout}
                </pre>
              ) : null}
              {run.stderr ? (
                <pre
                  data-testid="schedule-run-stderr"
                  style={{
                    margin: "6px 0 0",
                    padding: 6,
                    background: "#7f1d1d",
                    color: "#fef2f2",
                    borderRadius: 4,
                    overflowX: "auto",
                    maxHeight: 120,
                  }}
                >
                  {run.stderr}
                </pre>
              ) : null}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
