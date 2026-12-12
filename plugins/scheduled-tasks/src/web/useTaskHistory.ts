import { type MutableRefObject, useCallback, useEffect, useRef, useState } from "react";
import type { ScheduledTaskRun } from "../schema.ts";
import type { ScheduledTasksClient } from "./client.ts";

export function useTaskHistory(params: {
  client: ScheduledTasksClient;
  token?: string | null;
  projectId?: string | null;
  projectSeqRef: MutableRefObject<number>;
  onPollRefreshTasks: () => void;
}) {
  const { client, token, projectId, projectSeqRef, onPollRefreshTasks } = params;
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
  const [runs, setRuns] = useState<ScheduledTaskRun[]>([]);
  const [runsLoading, setRunsLoading] = useState(false);
  const [runsError, setRunsError] = useState<string | null>(null);
  const runsSeqRef = useRef(0);

  const resetHistory = useCallback(() => {
    runsSeqRef.current += 1;
    setSelectedTaskId(null);
    setRuns([]);
    setRunsError(null);
    setRunsLoading(false);
  }, []);

  const fetchRunsNow = useCallback(
    async (taskId: string) => {
      const seq = ++runsSeqRef.current;
      const projSeq = projectSeqRef.current;
      setRunsLoading(true);
      setRunsError(null);
      try {
        const res = await client.tasks[":taskId"].runs.$get({
          param: { taskId },
          query: { limit: "25" },
        });
        if (runsSeqRef.current !== seq || projectSeqRef.current !== projSeq) return;
        if (!res.ok) {
          setRunsError(`Failed to load runs (${res.status})`);
          return;
        }
        const data = await res.json();
        if (runsSeqRef.current !== seq || projectSeqRef.current !== projSeq) return;
        setRuns(data.runs);
      } catch (err) {
        if (runsSeqRef.current !== seq || projectSeqRef.current !== projSeq) return;
        setRunsError(`Failed to load runs (${err instanceof Error ? err.message : String(err)})`);
      } finally {
        if (runsSeqRef.current === seq && projectSeqRef.current === projSeq) {
          setRunsLoading(false);
        }
      }
    },
    [client, projectSeqRef],
  );

  const openHistory = useCallback(
    (taskId: string) => {
      setSelectedTaskId(taskId);
      void fetchRunsNow(taskId);
    },
    [fetchRunsNow],
  );

  const hasRunning = runs.some((r) => r.status === "running");

  useEffect(() => {
    if (!selectedTaskId || !hasRunning || !token || !projectId) return;
    const interval = setInterval(() => {
      void fetchRunsNow(selectedTaskId);
      onPollRefreshTasks();
    }, 300);
    return () => clearInterval(interval);
  }, [selectedTaskId, hasRunning, token, projectId, fetchRunsNow, onPollRefreshTasks]);

  return {
    selectedTaskId,
    runs,
    runsLoading,
    runsError,
    openHistory,
    fetchRunsNow,
    resetHistory,
  };
}
