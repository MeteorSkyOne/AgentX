import type { ConversationType } from "@agentx/protocol";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import type { createApiClient } from "../api/client.ts";
import {
  type ScopedBackgroundTask,
  selectBackgroundTasksForConversation,
  useStreamStore,
} from "../stores/streamStore.ts";

type ApiClient = ReturnType<typeof createApiClient>;

interface BackgroundTasksPanelProps {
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
  if (tasks.length === 0) return null;

  return (
    <div
      data-testid="background-tasks-panel"
      style={{
        padding: "8px 16px",
        borderTop: "1px solid #e5e7eb",
        background: "#f8fafc",
        display: "grid",
        gap: 6,
      }}
    >
      <div style={{ fontSize: 12, fontWeight: 600, color: "#334155" }}>
        Background tasks ({tasks.length} running)
      </div>
      {tasks.map((task) => (
        <BackgroundTaskRow
          key={`${task.agentId}:${task.id}`}
          api={api}
          convType={convType}
          convId={convId}
          task={task}
          onStopped={() => {
            removeBackgroundTask(convType, convId, task.agentId, task.id);
            void queryClient.invalidateQueries({
              queryKey: ["background-tasks", userId, convType, convId],
            });
          }}
        />
      ))}
    </div>
  );
}

function BackgroundTaskRow({
  api,
  convType,
  convId,
  task,
  onStopped,
}: {
  api: ApiClient;
  convType: ConversationType;
  convId: string;
  task: ScopedBackgroundTask;
  onStopped: () => void;
}) {
  const [showOutput, setShowOutput] = useState(false);

  const outputQuery = useQuery({
    queryKey: ["background-task-output", convType, convId, task.agentId, task.id],
    enabled: showOutput && task.hasOutput,
    refetchInterval: showOutput ? 2_000 : false,
    queryFn: () => api.backgroundTaskOutput(convType, convId, task.agentId, task.id),
  });

  const stopMutation = useMutation({
    mutationFn: () => api.stopBackgroundTask(convType, convId, task.agentId, task.id),
    onSuccess: onStopped,
  });

  const label = task.description || task.command || task.kind;

  return (
    <div
      data-task-id={task.id}
      style={{
        padding: 8,
        borderRadius: 6,
        border: "1px solid #cbd5e1",
        background: "#ffffff",
        display: "grid",
        gap: 6,
      }}
    >
      <div
        style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}
      >
        <div style={{ minWidth: 0, fontSize: 12 }}>
          <strong>[{task.kind}]</strong> <span>{label}</span>{" "}
          <span style={{ color: "#64748b" }}>({task.agentId})</span>
        </div>
        <div style={{ display: "flex", gap: 6 }}>
          {task.hasOutput && (
            <button type="button" onClick={() => setShowOutput((v) => !v)}>
              {showOutput ? "Hide output" : "Output"}
            </button>
          )}
          <button
            type="button"
            disabled={stopMutation.isPending}
            onClick={() => stopMutation.mutate()}
          >
            {stopMutation.isPending ? "Stopping..." : "Stop"}
          </button>
        </div>
      </div>
      {stopMutation.isError && (
        <div style={{ fontSize: 11, color: "#dc2626" }}>{stopMutation.error.message}</div>
      )}
      {showOutput && (
        <div>
          {outputQuery.data?.truncated && (
            <div style={{ fontSize: 11, color: "#64748b", fontStyle: "italic" }}>
              Earlier output omitted.
            </div>
          )}
          <pre
            style={{
              margin: 0,
              padding: 8,
              maxHeight: 180,
              overflow: "auto",
              background: "#0f172a",
              color: "#e2e8f0",
              borderRadius: 4,
              fontSize: 11,
              whiteSpace: "pre-wrap",
            }}
          >
            {outputQuery.isPending
              ? "Loading output..."
              : outputQuery.isError
                ? "Could not load output."
                : outputQuery.data?.output || "No output yet."}
          </pre>
        </div>
      )}
    </div>
  );
}
