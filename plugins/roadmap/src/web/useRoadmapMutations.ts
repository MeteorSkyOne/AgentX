import { type Dispatch, type SetStateAction, useCallback } from "react";
import type { RoadmapStage, RoadmapStageStatus, RoadmapTask } from "../schema.ts";
import type { RoadmapClient } from "./client.ts";

export type RoadmapRunMutation = (
  op: (pid: string) => Promise<{ ok: boolean; status: number }>,
  actionLabel: string,
  onFailure?: () => void,
) => Promise<void>;

export function useRoadmapMutations(params: {
  client: RoadmapClient;
  runMutation: RoadmapRunMutation;
  newStageName: string;
  setNewStageName: Dispatch<SetStateAction<string>>;
  setTaskDrafts: Dispatch<SetStateAction<Record<string, string>>>;
}) {
  const { client, runMutation, newStageName, setNewStageName, setTaskDrafts } = params;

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
  }, [client, newStageName, runMutation, setNewStageName]);

  const handleToggleStageStatus = useCallback(
    (stage: RoadmapStage) => {
      const nextStatus: RoadmapStageStatus = stage.status === "active" ? "completed" : "active";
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

  const handleUpdateStage = useCallback(
    (
      stageId: string,
      patch: { name?: string; description?: string; status?: RoadmapStageStatus },
    ) => {
      void runMutation(
        () => client.stages[":stageId"].$patch({ param: { stageId }, json: patch }),
        "Update stage",
      );
    },
    [client, runMutation],
  );

  const handleRenameStage = useCallback(
    (stageId: string, name: string) => {
      void runMutation(
        () => client.stages[":stageId"].$patch({ param: { stageId }, json: { name } }),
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

  const handleReorderStages = useCallback(
    (ids: string[]) => {
      void runMutation(
        (pid) =>
          client.projects[":projectId"].stages.reorder.$put({
            param: { projectId: pid },
            json: { ids },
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
        () => client.stages[":stageId"].tasks.$post({ param: { stageId }, json: { title } }),
        "Add task",
        () => setTaskDrafts((prev) => (prev[stageId] ? prev : { ...prev, [stageId]: title })),
      );
    },
    [client, runMutation, setTaskDrafts],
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
        () => client.tasks[":taskId"].$patch({ param: { taskId }, json: { title } }),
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

  const handleReorderTasks = useCallback(
    (stageId: string, ids: string[]) => {
      void runMutation(
        () =>
          client.stages[":stageId"].tasks.reorder.$put({
            param: { stageId },
            json: { ids },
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

  return {
    handleCreateStage,
    handleToggleStageStatus,
    handleUpdateStage,
    handleRenameStage,
    handleMoveStage,
    handleReorderStages,
    handleDeleteStage,
    handleAddTask,
    handleToggleTask,
    handleRenameTask,
    handleMoveTask,
    handleReorderTasks,
    handleDeleteTask,
  };
}
