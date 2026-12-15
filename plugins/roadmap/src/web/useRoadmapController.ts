import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { RoadmapStageWithTasks } from "../schema.ts";
import { createRoadmapClient } from "./client.ts";
import {
  allocateRoadmapMountToken,
  enqueueRoadmapMutation,
  notifyRoadmapMutationSettled,
  subscribeRoadmapMutationSettled,
  syncRoadmapAuthScope,
} from "./queue.ts";
import { useRoadmapMutations } from "./useRoadmapMutations.ts";

const ROADMAP_API_BASE = "/api/plugins/roadmap";

type RefreshResult = { ok: true } | { ok: false; reason: string };

export function useRoadmapController(
  token: string | null | undefined,
  projectId: string | null | undefined,
) {
  syncRoadmapAuthScope(token);
  const client = useMemo(() => createRoadmapClient(ROADMAP_API_BASE, token), [token]);

  const [stages, setStages] = useState<RoadmapStageWithTasks[]>([]);
  const [loading, setLoading] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [newStageName, setNewStageName] = useState("");
  const [taskDrafts, setTaskDrafts] = useState<Record<string, string>>({});

  const projectSeqRef = useRef(0);
  const fetchSeqRef = useRef(0);
  const mutationGenRef = useRef(0);
  const mountTokenRef = useRef(0);

  const fetchRoadmapNow = useCallback(
    async (
      pid: string,
      expectedSeq: number,
      expectedMutationGen: number | null,
      options?: { reportError?: boolean },
    ): Promise<RefreshResult> => {
      const fetchSeq = ++fetchSeqRef.current;
      const reportError = options?.reportError ?? true;
      const res = await client.projects[":projectId"].$get({ param: { projectId: pid } });
      if (projectSeqRef.current !== expectedSeq || fetchSeqRef.current !== fetchSeq) {
        return { ok: true };
      }
      if (expectedMutationGen !== null && mutationGenRef.current !== expectedMutationGen) {
        return { ok: true };
      }
      if (!res.ok) {
        if (reportError) {
          setErrorMessage(`Failed to load roadmap (${res.status})`);
        }
        return { ok: false, reason: `HTTP ${res.status}` };
      }
      const data = await res.json();
      if (projectSeqRef.current !== expectedSeq || fetchSeqRef.current !== fetchSeq) {
        return { ok: true };
      }
      if (expectedMutationGen !== null && mutationGenRef.current !== expectedMutationGen) {
        return { ok: true };
      }
      setStages(data.stages);
      return { ok: true };
    },
    [client],
  );

  useEffect(() => {
    const seq = ++projectSeqRef.current;
    const mountToken = allocateRoadmapMountToken();
    mountTokenRef.current = mountToken;
    const gen = mutationGenRef.current;
    setStages([]);
    setErrorMessage(null);
    setNewStageName("");
    setTaskDrafts({});

    if (!token || !projectId) {
      setLoading(false);
      return;
    }

    const unsubscribe = subscribeRoadmapMutationSettled(token, projectId, mountToken, () => {
      if (projectSeqRef.current !== seq) return;
      const currentGen = mutationGenRef.current;
      void fetchRoadmapNow(projectId, seq, currentGen).catch((err) => {
        if (projectSeqRef.current !== seq) return;
        setErrorMessage(
          `Failed to load roadmap (${err instanceof Error ? err.message : String(err)})`,
        );
      });
    });

    setLoading(true);
    void (async () => {
      try {
        await fetchRoadmapNow(projectId, seq, gen);
      } catch (err) {
        if (projectSeqRef.current !== seq) return;
        setErrorMessage(
          `Failed to load roadmap (${err instanceof Error ? err.message : String(err)})`,
        );
      } finally {
        if (projectSeqRef.current === seq) setLoading(false);
      }
    })();

    return () => {
      unsubscribe();
      projectSeqRef.current += 1;
    };
  }, [token, projectId, fetchRoadmapNow]);

  const runMutation = useCallback(
    async (
      op: (pid: string) => Promise<{ ok: boolean; status: number }>,
      actionLabel: string,
      onFailure?: () => void,
    ) => {
      if (!token || !projectId) return;
      const pid = projectId;
      const expectedSeq = projectSeqRef.current;
      const originMountToken = mountTokenRef.current;
      setErrorMessage(null);

      await enqueueRoadmapMutation(token, pid, async () => {
        let res: { ok: boolean; status: number };
        try {
          res = await op(pid);
        } catch (err) {
          notifyRoadmapMutationSettled(token, pid, originMountToken);
          if (projectSeqRef.current !== expectedSeq) return;
          onFailure?.();
          const reason = err instanceof Error ? err.message : String(err);
          setErrorMessage(
            `${actionLabel} failed (${reason}). Delivery status is unknown; reload Roadmap before retrying if needed.`,
          );
          return;
        }

        if (!res.ok) {
          if (projectSeqRef.current !== expectedSeq) return;
          onFailure?.();
          setErrorMessage(`${actionLabel} failed (${res.status})`);
          return;
        }

        notifyRoadmapMutationSettled(token, pid, originMountToken);
        if (projectSeqRef.current !== expectedSeq) return;
        mutationGenRef.current += 1;

        try {
          const refreshed = await fetchRoadmapNow(pid, expectedSeq, null, { reportError: false });
          if (projectSeqRef.current !== expectedSeq) return;
          if (!refreshed.ok) {
            setErrorMessage(
              `${actionLabel} succeeded, but refreshing the roadmap failed (${refreshed.reason}). Reload or reopen Roadmap to view the latest state.`,
            );
          }
        } catch (err) {
          if (projectSeqRef.current !== expectedSeq) return;
          const reason = err instanceof Error ? err.message : String(err);
          setErrorMessage(
            `${actionLabel} succeeded, but refreshing the roadmap failed (${reason}). Reload or reopen Roadmap to view the latest state.`,
          );
        }
      });
    },
    [token, projectId, fetchRoadmapNow],
  );

  const mutations = useRoadmapMutations({
    client,
    runMutation,
    newStageName,
    setNewStageName,
    setTaskDrafts,
  });

  return {
    stages,
    loading,
    errorMessage,
    newStageName,
    setNewStageName,
    taskDrafts,
    setTaskDrafts,
    ...mutations,
  };
}
