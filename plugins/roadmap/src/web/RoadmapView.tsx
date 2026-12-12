import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { RoadmapStage, RoadmapStageWithTasks, RoadmapTask } from "../schema.ts";
import { createRoadmapClient } from "./client.ts";
import {
  allocateRoadmapMountToken,
  enqueueRoadmapMutation,
  notifyRoadmapMutationSettled,
  subscribeRoadmapMutationSettled,
  syncRoadmapAuthScope,
} from "./queue.ts";
import { RoadmapStageCard } from "./RoadmapStageCard.tsx";

export interface RoadmapViewProps {
  token?: string | null;
  orgId?: string | null;
  projectId?: string | null;
}

const ROADMAP_API_BASE = "/api/plugins/roadmap";

type RefreshResult = { ok: true } | { ok: false; reason: string };

export function RoadmapView({ token, projectId }: RoadmapViewProps) {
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
          const refreshed = await fetchRoadmapNow(pid, expectedSeq, null, {
            reportError: false,
          });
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

  const handleCreateStage = useCallback(() => {
    const trimmed = newStageName.trim();
    if (!trimmed) return;
    setNewStageName("");
    void runMutation(
      (pid) =>
        client.projects[":projectId"].stages.$post({
          param: { projectId: pid },
          json: { name: trimmed },
        }),
      "Create stage",
      () => setNewStageName((cur) => cur || trimmed),
    );
  }, [client, newStageName, runMutation]);

  const handleToggleStageStatus = useCallback(
    (stage: RoadmapStage) => {
      const nextStatus = stage.status === "active" ? "completed" : "active";
      void runMutation(
        () =>
          client.stages[":stageId"].$patch({
            param: { stageId: stage.id },
            json: { status: nextStatus },
          }),
        "Update stage status",
      );
    },
    [client, runMutation],
  );

  const handleRenameStage = useCallback(
    (stageId: string, name: string) => {
      void runMutation(
        () =>
          client.stages[":stageId"].$patch({
            param: { stageId },
            json: { name },
          }),
        "Rename stage",
      );
    },
    [client, runMutation],
  );

  const handleMoveStage = useCallback(
    (stageId: string, direction: -1 | 1) => {
      void runMutation(
        () =>
          client.stages[":stageId"].move.$post({
            param: { stageId },
            json: { direction: direction === -1 ? "up" : "down" },
          }),
        "Reorder stages",
      );
    },
    [client, runMutation],
  );

  const handleDeleteStage = useCallback(
    (stageId: string) => {
      void runMutation(
        () => client.stages[":stageId"].$delete({ param: { stageId } }),
        "Delete stage",
      );
    },
    [client, runMutation],
  );

  const handleAddTask = useCallback(
    (stageId: string, title: string) => {
      setTaskDrafts((prev) => ({ ...prev, [stageId]: "" }));
      void runMutation(
        () =>
          client.stages[":stageId"].tasks.$post({
            param: { stageId },
            json: { title },
          }),
        "Add task",
        () => setTaskDrafts((prev) => (prev[stageId] ? prev : { ...prev, [stageId]: title })),
      );
    },
    [client, runMutation],
  );

  const handleToggleTask = useCallback(
    (task: RoadmapTask) => {
      void runMutation(
        () =>
          client.tasks[":taskId"].$patch({
            param: { taskId: task.id },
            json: { completed: !task.completed },
          }),
        "Update task",
      );
    },
    [client, runMutation],
  );

  const handleRenameTask = useCallback(
    (taskId: string, title: string) => {
      void runMutation(
        () =>
          client.tasks[":taskId"].$patch({
            param: { taskId },
            json: { title },
          }),
        "Rename task",
      );
    },
    [client, runMutation],
  );

  const handleMoveTask = useCallback(
    (_stageId: string, taskId: string, direction: -1 | 1) => {
      void runMutation(
        () =>
          client.tasks[":taskId"].move.$post({
            param: { taskId },
            json: { direction: direction === -1 ? "up" : "down" },
          }),
        "Reorder tasks",
      );
    },
    [client, runMutation],
  );

  const handleDeleteTask = useCallback(
    (taskId: string) => {
      void runMutation(() => client.tasks[":taskId"].$delete({ param: { taskId } }), "Delete task");
    },
    [client, runMutation],
  );

  if (!projectId) {
    return (
      <div style={{ padding: 16, color: "#6b7280" }}>Select a project to view its roadmap.</div>
    );
  }

  const totalTasks = stages.reduce((sum, e) => sum + e.tasks.length, 0);
  const completedTasks = stages.reduce(
    (sum, e) => sum + e.tasks.filter((t) => t.completed).length,
    0,
  );

  return (
    <div
      data-testid="roadmap-view"
      style={{
        display: "flex",
        flexDirection: "column",
        height: "100%",
        padding: 16,
        gap: 12,
        overflow: "auto",
      }}
    >
      <div
        style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}
      >
        <div>
          <h2 style={{ margin: 0, fontSize: 18 }}>Project Roadmap</h2>
          <div data-testid="roadmap-summary" style={{ fontSize: 12, color: "#6b7280" }}>
            {stages.length} stage(s) · {completedTasks}/{totalTasks} tasks completed
          </div>
        </div>
      </div>

      {errorMessage ? (
        <div role="alert" style={{ color: "#b91c1c", fontSize: 13 }}>
          {errorMessage}
        </div>
      ) : null}

      <form
        style={{ display: "flex", gap: 8 }}
        onSubmit={(e) => {
          e.preventDefault();
          handleCreateStage();
        }}
      >
        <input
          aria-label="New stage name"
          placeholder="Add roadmap stage…"
          value={newStageName}
          onChange={(e) => setNewStageName(e.target.value)}
          style={{ flex: 1 }}
        />
        <button type="submit">Add stage</button>
      </form>

      {loading && stages.length === 0 ? (
        <div style={{ color: "#6b7280", fontSize: 13 }}>Loading roadmap…</div>
      ) : stages.length === 0 ? (
        <div style={{ color: "#6b7280", fontSize: 13 }}>
          No roadmap stages yet. Add your first stage above.
        </div>
      ) : (
        <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
          {stages.map((entry, idx) => (
            <RoadmapStageCard
              key={entry.stage.id}
              entry={entry}
              index={idx}
              totalStages={stages.length}
              newTaskDraft={taskDrafts[entry.stage.id] ?? ""}
              onNewTaskDraftChange={(val) =>
                setTaskDrafts((prev) => ({ ...prev, [entry.stage.id]: val }))
              }
              onAddTask={handleAddTask}
              onToggleStageStatus={handleToggleStageStatus}
              onRenameStage={handleRenameStage}
              onMoveStage={handleMoveStage}
              onDeleteStage={handleDeleteStage}
              onToggleTask={handleToggleTask}
              onRenameTask={handleRenameTask}
              onMoveTask={handleMoveTask}
              onDeleteTask={handleDeleteTask}
            />
          ))}
        </div>
      )}
    </div>
  );
}
