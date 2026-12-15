import { createApiClient } from "@agentx/web-core";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  DEFAULT_TASK_TIMEOUT_SECONDS,
  type ProjectScheduleTargets,
  type ScheduledTask,
  type ScheduledTaskConversationType,
  type ScheduledTaskKind,
} from "../schema.ts";
import { createScheduledTasksClient } from "./client.ts";
import {
  allocateScheduleMountToken,
  enqueueScheduleMutation,
  notifyScheduleMutationSettled,
  subscribeScheduleMutationSettled,
  syncScheduleAuthScope,
} from "./queue.ts";
import { useScheduledTasksMutations } from "./useScheduledTasksMutations.ts";
import { useTaskHistory } from "./useTaskHistory.ts";

const API_BASE = "/api/plugins/scheduled-tasks";

type RefreshResult = { ok: true } | { ok: false; reason: string };

export interface ScheduleThreadOption {
  id: string;
  title: string;
  channelId: string;
  channelName: string;
}

export function useScheduledTasksController(
  token: string | null | undefined,
  projectId: string | null | undefined,
) {
  syncScheduleAuthScope(token);
  const client = useMemo(() => createScheduledTasksClient(API_BASE, token), [token]);
  const coreApi = useMemo(() => createApiClient(() => token ?? null), [token]);

  const [tasks, setTasks] = useState<ScheduledTask[]>([]);
  const [targets, setTargets] = useState<ProjectScheduleTargets | null>(null);
  const [availableThreads, setAvailableThreads] = useState<ScheduleThreadOption[]>([]);
  const [loading, setLoading] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const [name, setName] = useState("");
  const [kind, setKind] = useState<ScheduledTaskKind>("agent_prompt");
  const [enabled, setEnabled] = useState(true);
  const [schedule, setSchedule] = useState("0 9 * * *");
  const [timezone, setTimezone] = useState("UTC");
  const [conversationType, setConversationType] =
    useState<ScheduledTaskConversationType>("channel");
  const [channelId, setChannelId] = useState("");
  const [threadId, setThreadId] = useState("");
  const [agentId, setAgentId] = useState("");
  const [workspaceId, setWorkspaceId] = useState("");
  const [prompt, setPrompt] = useState("");
  const [command, setCommand] = useState("");
  const [postTitle, setPostTitle] = useState("");
  const [freshContext, setFreshContext] = useState(false);
  const [notify, setNotify] = useState(true);
  const [timeoutSeconds, setTimeoutSeconds] = useState(String(DEFAULT_TASK_TIMEOUT_SECONDS));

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

  const history = useTaskHistory({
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
    setAvailableThreads([]);
    setErrorMessage(null);
    history.resetHistory();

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
            const forumChannels = tData.channels.filter((ch) => ch.type === "forum");
            if (forumChannels.length > 0) {
              void Promise.all(
                forumChannels.map(async (fc) => {
                  try {
                    const list = await coreApi.threads(fc.id);
                    return list
                      .filter((t) => t.archivedAt === null)
                      .map((t) => ({
                        id: t.id,
                        title: t.title,
                        channelId: fc.id,
                        channelName: fc.name,
                      }));
                  } catch {
                    return [] as ScheduleThreadOption[];
                  }
                }),
              ).then((groups) => {
                if (projectSeqRef.current !== seq) return;
                const flat = groups.flat();
                setAvailableThreads(flat);
                const firstThread = flat[0];
                if (firstThread) setThreadId((cur) => cur || firstThread.id);
              });
            }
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
  }, [token, projectId, client, coreApi, fetchTasksNow, history.resetHistory]);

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

  const effectiveThreadId =
    availableThreads.length === 0 || availableThreads.some((t) => t.id === threadId)
      ? threadId
      : (availableThreads[0]?.id ?? "");

  const mutations = useScheduledTasksMutations({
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
    selectedHistoryTaskId: history.selectedTaskId,
    openHistory: history.openHistory,
    resetHistory: history.resetHistory,
  });

  return {
    tasks,
    targets,
    availableThreads,
    loading,
    errorMessage,
    name,
    setName,
    kind,
    setKind,
    enabled,
    setEnabled,
    schedule,
    setSchedule,
    timezone,
    setTimezone,
    conversationType,
    setConversationType,
    channelId: effectiveChannelId,
    setChannelId,
    threadId: effectiveThreadId,
    setThreadId,
    agentId,
    setAgentId,
    workspaceId,
    setWorkspaceId,
    prompt,
    setPrompt,
    command,
    setCommand,
    postTitle,
    setPostTitle,
    freshContext,
    setFreshContext,
    notify,
    setNotify,
    timeoutSeconds,
    setTimeoutSeconds,
    availableChannels,
    history,
    ...mutations,
  };
}
