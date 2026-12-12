import { type MutableRefObject, useCallback, useEffect, useRef, useState } from "react";
import type { ScheduledTaskRun } from "../schema.ts";
import type { ScheduledTasksClient } from "./client.ts";

interface OwnedHistoryState {
  taskId: string | null;
  runs: ScheduledTaskRun[];
}

export function useTaskHistory(params: {
  client: ScheduledTasksClient;
  token?: string | null;
  projectId?: string | null;
  projectSeqRef: MutableRefObject<number>;
  onPollRefreshTasks: () => void;
}) {
  const { client, token, projectId, projectSeqRef, onPollRefreshTasks } = params;
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
  const [historyState, setHistoryState] = useState<OwnedHistoryState>({
    taskId: null,
    runs: [],
  });
  const [runsLoading, setRunsLoading] = useState(false);
  const [runsError, setRunsError] = useState<string | null>(null);

  const selectedTaskIdRef = useRef<string | null>(null);
  const runsSeqRef = useRef(0);
  const inFlightTaskRef = useRef<string | null>(null);

  const resetHistory = useCallback(() => {
    runsSeqRef.current += 1;
    selectedTaskIdRef.current = null;
    inFlightTaskRef.current = null;
    setSelectedTaskId(null);
    setHistoryState({ taskId: null, runs: [] });
    setRunsError(null);
    setRunsLoading(false);
  }, []);

  const fetchRunsNow = useCallback(
    async (taskId: string, options?: { fromPoll?: boolean }) => {
      // Never overlap poll requests for the same task so slow networks (>300ms RTT)
      // cannot cancel their own in-flight response before it settles.
      if (options?.fromPoll && inFlightTaskRef.current === taskId) {
        return;
      }
      const seq = ++runsSeqRef.current;
      const projSeq = projectSeqRef.current;
      inFlightTaskRef.current = taskId;
      if (!options?.fromPoll) {
        setRunsLoading(true);
      }
      setRunsError(null);
      try {
        const res = await client.tasks[":taskId"].runs.$get({
          param: { taskId },
          query: { limit: "25" },
        });
        if (
          runsSeqRef.current !== seq ||
          projectSeqRef.current !== projSeq ||
          selectedTaskIdRef.current !== taskId
        ) {
          return;
        }
        if (!res.ok) {
          setRunsError(`Failed to load runs (${res.status})`);
          return;
        }
        const data = await res.json();
        if (
          runsSeqRef.current !== seq ||
          projectSeqRef.current !== projSeq ||
          selectedTaskIdRef.current !== taskId
        ) {
          return;
        }
        setHistoryState({ taskId, runs: data.runs });
      } catch (err) {
        if (
          runsSeqRef.current !== seq ||
          projectSeqRef.current !== projSeq ||
          selectedTaskIdRef.current !== taskId
        ) {
          return;
        }
        setRunsError(`Failed to load runs (${err instanceof Error ? err.message : String(err)})`);
      } finally {
        if (inFlightTaskRef.current === taskId && runsSeqRef.current === seq) {
          inFlightTaskRef.current = null;
        }
        if (
          runsSeqRef.current === seq &&
          projectSeqRef.current === projSeq &&
          selectedTaskIdRef.current === taskId
        ) {
          setRunsLoading(false);
        }
      }
    },
    [client, projectSeqRef],
  );

  const openHistory = useCallback(
    (taskId: string) => {
      selectedTaskIdRef.current = taskId;
      setSelectedTaskId(taskId);
      setHistoryState((prev) => (prev.taskId === taskId ? prev : { taskId, runs: [] }));
      setRunsError(null);
      void fetchRunsNow(taskId);
    },
    [fetchRunsNow],
  );

  const runs = selectedTaskId && historyState.taskId === selectedTaskId ? historyState.runs : [];
  const hasRunning = runs.some((r) => r.status === "running");

  useEffect(() => {
    if (!selectedTaskId || !hasRunning || !token || !projectId) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const scheduleNext = () => {
      if (cancelled) return;
      timer = setTimeout(() => {
        if (cancelled) return;
        void (async () => {
          await fetchRunsNow(selectedTaskId, { fromPoll: true });
          if (cancelled) return;
          onPollRefreshTasks();
          scheduleNext();
        })();
      }, 300);
    };

    scheduleNext();
    return () => {
      cancelled = true;
      if (timer !== null) clearTimeout(timer);
    };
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
