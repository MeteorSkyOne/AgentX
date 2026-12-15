import type { Agent, ConversationType } from "@agentx/protocol";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { useEffect, useMemo } from "react";
import type { ApiClient } from "../../api/client.ts";
import {
  flattenMessagePages,
  MESSAGE_PAGE_SIZE,
  type MessagePage,
  sliceFetchedMessagePage,
} from "../../stores/messagePages.ts";
import { usePreferencesStore } from "../../stores/preferencesStore.ts";
import { useStreamStore } from "../../stores/streamStore.ts";

const EMPTY_AGENTS: Agent[] = [];

export function useChatQueries(opts: {
  api: ApiClient;
  token: string | null;
  orgId: string | null;
  userId: string | null;
  projectId: string | null;
  convType: ConversationType;
  convId: string | null;
}) {
  const { api, token, orgId, userId, projectId, convType, convId } = opts;
  const hydrateActiveRuns = useStreamStore((s) => s.hydrateActiveRuns);
  const hydratePendingQuestions = useStreamStore((s) => s.hydratePendingQuestions);
  const hydrateQueuedPrompts = useStreamStore((s) => s.hydrateQueuedPrompts);
  const setPreferences = usePreferencesStore((s) => s.setPreferences);

  const preferencesQuery = useQuery({
    queryKey: ["preferences", userId],
    enabled: Boolean(token && userId),
    queryFn: () => api.preferences(),
    staleTime: 60_000,
  });

  useEffect(() => {
    if (preferencesQuery.data) {
      setPreferences(preferencesQuery.data);
    }
  }, [preferencesQuery.data, setPreferences]);

  const agentsQuery = useQuery({
    queryKey: ["agents", userId, orgId],
    enabled: Boolean(token && userId && orgId),
    queryFn: () => (orgId ? api.agents(orgId) : Promise.resolve([])),
    staleTime: 30_000,
  });

  const projectsQuery = useQuery({
    queryKey: ["projects", userId, orgId],
    enabled: Boolean(token && userId && orgId),
    queryFn: () => (orgId ? api.projects(orgId) : Promise.resolve([])),
    staleTime: 30_000,
  });

  const workspacesQuery = useQuery({
    queryKey: ["workspaces", userId, orgId],
    enabled: Boolean(token && userId && orgId),
    queryFn: () => (orgId ? api.workspaces(orgId) : Promise.resolve([])),
    staleTime: 30_000,
  });

  const membersQuery = useQuery({
    queryKey: [convType === "thread" ? "thread-members" : "channel-members", userId, convId],
    enabled: Boolean(token && userId && convId),
    queryFn: () => {
      if (!convId) return Promise.resolve([]);
      return convType === "thread" ? api.threadMembers(convId) : api.channelMembers(convId);
    },
    staleTime: 30_000,
  });

  const agentsList = agentsQuery.data ?? EMPTY_AGENTS;
  const boundAgents = useMemo(() => {
    const rows = Array.isArray(membersQuery.data) ? membersQuery.data : [];
    return rows
      .filter((m) => Boolean(m?.agent?.id) && m.agent.flags?.enabled !== false)
      .map((m) => m.agent);
  }, [membersQuery.data]);
  const activeProject = projectsQuery.data?.find((p) => p.id === projectId);
  const activeWorkspace = workspacesQuery.data?.find((w) => w.id === activeProject?.workspaceId);

  const messagesQuery = useInfiniteQuery({
    queryKey: ["messages", userId, convType, convId],
    enabled: Boolean(convId && token && userId),
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ pageParam }): Promise<MessagePage> => {
      if (!convId) return { items: [], nextBefore: undefined };
      const rows = await api.messages(convType, convId, {
        limit: MESSAGE_PAGE_SIZE + 1,
        before: pageParam,
      });
      return sliceFetchedMessagePage(rows, MESSAGE_PAGE_SIZE);
    },
    getNextPageParam: (lastPage) => lastPage.nextBefore,
  });

  const activeRunsQuery = useQuery({
    queryKey: ["active-runs", userId, convType, convId],
    enabled: Boolean(convId && token && userId),
    queryFn: async () => {
      if (!convId) return { items: [], fetchedAtSeq: 0 };
      const fetchedAtSeq = useStreamStore.getState().getConversationSeq(convType, convId);
      const items = await api.activeRuns(convType, convId);
      return { items, fetchedAtSeq };
    },
  });

  useEffect(() => {
    if (convId && activeRunsQuery.data && activeRunsQuery.dataUpdatedAt > 0) {
      hydrateActiveRuns(
        convType,
        convId,
        activeRunsQuery.data.items,
        activeRunsQuery.data.fetchedAtSeq,
      );
    }
  }, [convType, convId, activeRunsQuery.data, activeRunsQuery.dataUpdatedAt, hydrateActiveRuns]);

  const pendingQuery = useQuery({
    queryKey: ["pending-input-requests", userId, convType, convId],
    enabled: Boolean(convId && token && userId),
    queryFn: async () => {
      if (!convId) return { items: [], fetchedAtSeq: 0 };
      const fetchedAtSeq = useStreamStore.getState().getConversationSeq(convType, convId);
      const items = await api.pendingInputRequests(convType, convId);
      return { items, fetchedAtSeq };
    },
  });

  useEffect(() => {
    if (convId && pendingQuery.data && pendingQuery.dataUpdatedAt > 0) {
      hydratePendingQuestions(
        convType,
        convId,
        pendingQuery.data.items,
        pendingQuery.data.fetchedAtSeq,
      );
    }
  }, [convType, convId, pendingQuery.data, pendingQuery.dataUpdatedAt, hydratePendingQuestions]);

  const queuedQuery = useQuery({
    queryKey: ["queued-prompts", userId, convType, convId],
    enabled: Boolean(convId && token && userId),
    queryFn: async () => {
      if (!convId) return { items: [], fetchedAtSeq: 0 };
      const fetchedAtSeq = useStreamStore.getState().getConversationSeq(convType, convId);
      const items = await api.queuedPrompts(convType, convId);
      return { items, fetchedAtSeq };
    },
  });

  useEffect(() => {
    if (convId && queuedQuery.data && queuedQuery.dataUpdatedAt > 0) {
      hydrateQueuedPrompts(convType, convId, queuedQuery.data.items, queuedQuery.data.fetchedAtSeq);
    }
  }, [convType, convId, queuedQuery.data, queuedQuery.dataUpdatedAt, hydrateQueuedPrompts]);

  const messages = useMemo(
    () => flattenMessagePages(messagesQuery.data?.pages),
    [messagesQuery.data?.pages],
  );

  return {
    agentsList,
    boundAgents,
    activeWorkspace,
    messages,
    messagesQuery,
  };
}
