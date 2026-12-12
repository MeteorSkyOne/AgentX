import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ProjectScheduleTargets, ScheduledTask, ScheduledTaskKind } from "../schema.ts";
import { createScheduledTasksClient } from "./client.ts";
import {
  allocateScheduleMountToken,
  enqueueScheduleMutation,
  notifyScheduleMutationSettled,
  subscribeScheduleMutationSettled,
  syncScheduleAuthScope,
} from "./queue.ts";
import { ScheduleCreateForm } from "./ScheduleCreateForm.tsx";
import { ScheduleTaskList } from "./ScheduleTaskList.tsx";
import { TaskHistoryPanel } from "./TaskHistoryPanel.tsx";
import { useTaskHistory } from "./useTaskHistory.ts";

export interface ScheduledTasksViewProps {
  token?: string | null;
  orgId?: string | null;
  projectId?: string | null;
}

const API_BASE = "/api/plugins/scheduled-tasks";

type RefreshResult = { ok: true } | { ok: false; reason: string };

export function ScheduledTasksView({ token, projectId }: ScheduledTasksViewProps) {
  syncScheduleAuthScope(token);
  const client = useMemo(() => createScheduledTasksClient(API_BASE, token), [token]);

  const [tasks, setTasks] = useState<ScheduledTask[]>([]);
  const [targets, setTargets] = useState<ProjectScheduleTargets | null>(null);
  const [loading, setLoading] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const [name, setName] = useState("");
  const [kind, setKind] = useState<ScheduledTaskKind>("agent_prompt");
  const [schedule, setSchedule] = useState("0 9 * * *");
  const [timezone, setTimezone] = useState("UTC");
  const [channelId, setChannelId] = useState("");
  const [prompt, setPrompt] = useState("");
  const [command, setCommand] = useState("");
  const [postTitle, setPostTitle] = useState("");

  const projectSeqRef = useRef(0);
  const fetchSeqRef = useRef(0);
  const mutationGenRef = useRef(0);
  const mountTokenRef = useRef(0);

  const fetchTasksNow = useCallback(
    async (
      pid: string,
      expectedSeq: number,
      expectedMutationGen: number | null,
      options?: { reportError?: boolean },
    ): Promise<RefreshResult> => {
      const fetchSeq = ++fetchSeqRef.current;
      const reportError = options?.reportError ?? true;
      const res = await client.projects[":projectId"].tasks.$get({ param: { projectId: pid } });
      if (projectSeqRef.current !== expectedSeq || fetchSeqRef.current !== fetchSeq) {
        return { ok: true };
      }
      if (expectedMutationGen !== null && mutationGenRef.current !== expectedMutationGen) {
        return { ok: true };
      }
      if (!res.ok) {
        if (reportError) {
          setErrorMessage(`Failed to load scheduled tasks (${res.status})`);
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
      setTasks(data.tasks);
      return { ok: true };
    },
    [client],
  );

  const pollRefreshTasks = useCallback(() => {
    if (!projectId) return;
    void fetchTasksNow(projectId, projectSeqRef.current, mutationGenRef.current, {
      reportError: false,
    }).catch(() => {});
  }, [projectId, fetchTasksNow]);

  const {
    selectedTaskId: selectedHistoryTaskId,
    runs,
    runsLoading,
    runsError,
    openHistory,
    fetchRunsNow,
    resetHistory,
  } = useTaskHistory({
    client,
    token,
    projectId,
    projectSeqRef,
    onPollRefreshTasks: pollRefreshTasks,
  });

  useEffect(() => {
    const seq = ++projectSeqRef.current;
    const mountToken = allocateScheduleMountToken();
    mountTokenRef.current = mountToken;
    const gen = mutationGenRef.current;
    setTasks([]);
    setTargets(null);
    setErrorMessage(null);
    resetHistory();

    if (!token || !projectId) {
      setLoading(false);
      return;
    }

    const unsubscribe = subscribeScheduleMutationSettled(token, projectId, mountToken, () => {
      if (projectSeqRef.current !== seq) return;
      const currentGen = mutationGenRef.current;
      void fetchTasksNow(projectId, seq, currentGen).catch((err) => {
        if (projectSeqRef.current !== seq) return;
        setErrorMessage(
          `Failed to load scheduled tasks (${err instanceof Error ? err.message : String(err)})`,
        );
      });
    });

    setLoading(true);
    void (async () => {
      try {
        const [targetsRes] = await Promise.all([
          client.projects[":projectId"].targets.$get({ param: { projectId } }),
          fetchTasksNow(projectId, seq, gen),
        ]);
        if (projectSeqRef.current !== seq) return;
        if (targetsRes.ok) {
          const tData = await targetsRes.json();
          if (projectSeqRef.current === seq) {
            setTargets(tData);
            const firstText = tData.channels.find((ch) => ch.type === "text");
            if (firstText) setChannelId((cur) => cur || firstText.id);
          }
        }
      } catch (err) {
        if (projectSeqRef.current !== seq) return;
        setErrorMessage(
          `Failed to load scheduled tasks (${err instanceof Error ? err.message : String(err)})`,
        );
      } finally {
        if (projectSeqRef.current === seq) setLoading(false);
      }
    })();

    return () => {
      unsubscribe();
      projectSeqRef.current += 1;
    };
  }, [token, projectId, client, fetchTasksNow, resetHistory]);

  const runMutation = useCallback(
    async (
      op: (pid: string) => Promise<{ ok: boolean; status: number }>,
      actionLabel: string,
      onFailure?: () => void,
      onSuccess?: () => void,
    ) => {
      if (!token || !projectId) return;
      const pid = projectId;
      const expectedSeq = projectSeqRef.current;
      const originMountToken = mountTokenRef.current;
      setErrorMessage(null);

      await enqueueScheduleMutation(token, pid, async () => {
        let res: { ok: boolean; status: number };
        try {
          res = await op(pid);
        } catch (err) {
          notifyScheduleMutationSettled(token, pid, originMountToken);
          if (projectSeqRef.current !== expectedSeq) return;
          onFailure?.();
          const reason = err instanceof Error ? err.message : String(err);
          setErrorMessage(
            `${actionLabel} failed (${reason}). Delivery status is unknown; reload Schedules before retrying if needed.`,
          );
          return;
        }

        if (!res.ok) {
          if (projectSeqRef.current !== expectedSeq) return;
          onFailure?.();
          setErrorMessage(`${actionLabel} failed (${res.status})`);
          return;
        }

        notifyScheduleMutationSettled(token, pid, originMountToken);
        if (projectSeqRef.current !== expectedSeq) return;
        mutationGenRef.current += 1;
        onSuccess?.();

        try {
          const refreshed = await fetchTasksNow(pid, expectedSeq, null, { reportError: false });
          if (projectSeqRef.current !== expectedSeq) return;
          if (!refreshed.ok) {
            setErrorMessage(
              `${actionLabel} succeeded, but refreshing scheduled tasks failed (${refreshed.reason}). Reload or reopen Schedules to view the latest state.`,
            );
          }
        } catch (err) {
          if (projectSeqRef.current !== expectedSeq) return;
          const reason = err instanceof Error ? err.message : String(err);
          setErrorMessage(
            `${actionLabel} succeeded, but refreshing scheduled tasks failed (${reason}). Reload or reopen Schedules to view the latest state.`,
          );
        }
      });
    },
    [token, projectId, fetchTasksNow],
  );

  const availableChannels = useMemo(() => {
    const all = targets?.channels ?? [];
    if (kind === "forum_post") return all.filter((c) => c.type === "forum");
    if (kind === "agent_prompt") return all.filter((c) => c.type === "text");
    return [];
  }, [targets, kind]);

  const effectiveChannelId = availableChannels.some((c) => c.id === channelId)
    ? channelId
    : (availableChannels[0]?.id ?? "");

  const handleCreate = useCallback(() => {
    const trimmedName = name.trim();
    const trimmedSchedule = schedule.trim();
    const trimmedTz = timezone.trim() || "UTC";
    if (!trimmedName || !trimmedSchedule) return;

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
            enabled: true,
            schedule: trimmedSchedule,
            timezone: trimmedTz,
            conversationType: kind === "shell_command" ? null : "channel",
            conversationId: kind === "shell_command" ? null : effectiveChannelId || null,
            prompt: kind === "shell_command" ? "" : savedPrompt,
            command: kind === "shell_command" ? savedCommand : "",
            postTitle: kind === "forum_post" ? postTitle : "",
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
    schedule,
    timezone,
    kind,
    effectiveChannelId,
    prompt,
    command,
    postTitle,
    client,
    runMutation,
  ]);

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

  if (!projectId) {
    return (
      <div style={{ padding: 16, color: "#6b7280" }}>Select a project to view scheduled tasks.</div>
    );
  }

  const selectedHistoryTask = tasks.find((t) => t.id === selectedHistoryTaskId) ?? null;

  return (
    <div
      data-testid="scheduled-tasks-view"
      style={{
        display: "flex",
        flexDirection: "column",
        height: "100%",
        padding: 16,
        gap: 12,
        overflow: "auto",
      }}
    >
      <div>
        <h2 style={{ margin: 0, fontSize: 18 }}>Scheduled Tasks</h2>
        <div data-testid="schedules-summary" style={{ fontSize: 12, color: "#6b7280" }}>
          {tasks.length} task(s) · {tasks.filter((t) => t.enabled).length} enabled
        </div>
      </div>

      {errorMessage ? (
        <div role="alert" style={{ color: "#b91c1c", fontSize: 13 }}>
          {errorMessage}
        </div>
      ) : null}

      <ScheduleCreateForm
        name={name}
        kind={kind}
        schedule={schedule}
        timezone={timezone}
        channelId={effectiveChannelId}
        prompt={prompt}
        command={command}
        postTitle={postTitle}
        targets={targets}
        availableChannels={availableChannels}
        onNameChange={setName}
        onKindChange={setKind}
        onScheduleChange={setSchedule}
        onTimezoneChange={setTimezone}
        onChannelIdChange={setChannelId}
        onPromptChange={setPrompt}
        onCommandChange={setCommand}
        onPostTitleChange={setPostTitle}
        onSubmit={handleCreate}
      />

      {loading && tasks.length === 0 ? (
        <div style={{ color: "#6b7280", fontSize: 13 }}>Loading scheduled tasks…</div>
      ) : tasks.length === 0 ? (
        <div style={{ color: "#6b7280", fontSize: 13 }}>
          No scheduled tasks yet. Create your first schedule above.
        </div>
      ) : (
        <ScheduleTaskList
          tasks={tasks}
          onRunNow={handleRunNow}
          onSelectHistory={(task) => openHistory(task.id)}
          onToggleEnabled={handleToggleEnabled}
          onDelete={handleDelete}
        />
      )}

      {selectedHistoryTask ? (
        <TaskHistoryPanel
          taskId={selectedHistoryTask.id}
          taskName={selectedHistoryTask.name}
          runs={runs}
          loading={runsLoading}
          error={runsError}
          onRefresh={() => void fetchRunsNow(selectedHistoryTask.id)}
          onClose={resetHistory}
        />
      ) : null}
    </div>
  );
}
