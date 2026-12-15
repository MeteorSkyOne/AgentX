import { type Dispatch, type SetStateAction, useCallback } from "react";
import {
  DEFAULT_TASK_TIMEOUT_SECONDS,
  MAX_TASK_TIMEOUT_SECONDS,
  type ScheduledTask,
  type ScheduledTaskConversationType,
  type ScheduledTaskKind,
  type UpdateScheduledTaskInput,
} from "../schema.ts";
import type { ScheduledTasksClient } from "./client.ts";

export function parseTimeoutSeconds(raw: string): number {
  const parsed = Number.parseInt(raw.trim(), 10);
  if (!Number.isFinite(parsed) || parsed < 1) return DEFAULT_TASK_TIMEOUT_SECONDS;
  return Math.min(parsed, MAX_TASK_TIMEOUT_SECONDS);
}

export type ScheduleRunMutation = (
  op: (pid: string) => Promise<{ ok: boolean; status: number }>,
  actionLabel: string,
  onFailure?: () => void,
  onSuccess?: () => void,
) => Promise<void>;

export function useScheduledTasksMutations(params: {
  client: ScheduledTasksClient;
  runMutation: ScheduleRunMutation;
  name: string;
  enabled: boolean;
  schedule: string;
  timezone: string;
  kind: ScheduledTaskKind;
  conversationType: ScheduledTaskConversationType;
  effectiveChannelId: string;
  effectiveThreadId: string;
  agentId: string;
  workspaceId: string;
  prompt: string;
  command: string;
  postTitle: string;
  freshContext: boolean;
  notify: boolean;
  timeoutSeconds: string;
  setName: Dispatch<SetStateAction<string>>;
  setPrompt: Dispatch<SetStateAction<string>>;
  setCommand: Dispatch<SetStateAction<string>>;
  selectedHistoryTaskId: string | null;
  openHistory: (taskId: string) => void;
  resetHistory: () => void;
}) {
  const {
    client,
    runMutation,
    name,
    enabled,
    schedule,
    timezone,
    kind,
    conversationType,
    effectiveChannelId,
    effectiveThreadId,
    agentId,
    workspaceId,
    prompt,
    command,
    postTitle,
    freshContext,
    notify,
    timeoutSeconds,
    setName,
    setPrompt,
    setCommand,
    selectedHistoryTaskId,
    openHistory,
    resetHistory,
  } = params;

  const handleCreate = useCallback(() => {
    const trimmedName = name.trim();
    const trimmedSchedule = schedule.trim();
    const trimmedTz = timezone.trim() || "UTC";
    if (!trimmedName || !trimmedSchedule) return;

    const targetConversationType: ScheduledTaskConversationType | null =
      kind === "shell_command"
        ? null
        : kind === "agent_prompt" && conversationType === "thread"
          ? "thread"
          : "channel";
    const targetConversationId =
      targetConversationType === null
        ? null
        : targetConversationType === "thread"
          ? effectiveThreadId.trim() || null
          : effectiveChannelId || null;

    const savedName = trimmedName;
    const savedPrompt = prompt;
    const savedCommand = command;
    setName("");
    setPrompt("");
    setCommand("");

    void runMutation(
      (pid) =>
        client.projects[":projectId"].tasks.$post({
          param: { projectId: pid },
          json: {
            name: trimmedName,
            kind,
            enabled,
            schedule: trimmedSchedule,
            timezone: trimmedTz,
            conversationType: targetConversationType,
            conversationId: targetConversationId,
            agentId: kind === "shell_command" ? null : agentId || null,
            workspaceId: workspaceId || null,
            prompt: kind === "shell_command" ? "" : savedPrompt,
            command: kind === "shell_command" ? savedCommand : "",
            postTitle: kind === "forum_post" ? postTitle : "",
            freshContext,
            notify,
            timeoutSeconds: parseTimeoutSeconds(timeoutSeconds),
          },
        }),
      "Create scheduled task",
      () => {
        setName((cur) => cur || savedName);
        if (kind === "shell_command") setCommand((cur) => cur || savedCommand);
        else setPrompt((cur) => cur || savedPrompt);
      },
    );
  }, [
    name,
    enabled,
    schedule,
    timezone,
    kind,
    conversationType,
    effectiveChannelId,
    effectiveThreadId,
    agentId,
    workspaceId,
    prompt,
    command,
    postTitle,
    freshContext,
    notify,
    timeoutSeconds,
    client,
    runMutation,
    setName,
    setPrompt,
    setCommand,
  ]);

  const handleUpdateTask = useCallback(
    (taskId: string, patch: UpdateScheduledTaskInput) => {
      void runMutation(
        () => client.tasks[":taskId"].$patch({ param: { taskId }, json: patch }),
        "Update scheduled task",
      );
    },
    [client, runMutation],
  );

  const handleToggleEnabled = useCallback(
    (task: ScheduledTask) => {
      void runMutation(
        () =>
          client.tasks[":taskId"].$patch({
            param: { taskId: task.id },
            json: { enabled: !task.enabled },
          }),
        "Update scheduled task",
      );
    },
    [client, runMutation],
  );

  const handleRunNow = useCallback(
    (task: ScheduledTask) => {
      void runMutation(
        () => client.tasks[":taskId"].run.$post({ param: { taskId: task.id } }),
        "Run scheduled task",
        undefined,
        () => openHistory(task.id),
      );
    },
    [client, runMutation, openHistory],
  );

  const handleDelete = useCallback(
    (task: ScheduledTask) => {
      void runMutation(
        () => client.tasks[":taskId"].$delete({ param: { taskId: task.id } }),
        "Delete scheduled task",
        undefined,
        () => {
          if (selectedHistoryTaskId === task.id) {
            resetHistory();
          }
        },
      );
    },
    [client, runMutation, selectedHistoryTaskId, resetHistory],
  );

  return {
    handleCreate,
    handleUpdateTask,
    handleToggleEnabled,
    handleRunNow,
    handleDelete,
  };
}
