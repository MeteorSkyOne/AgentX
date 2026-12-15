import type { Channel } from "@agentx/protocol";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useMemo } from "react";
import type { ApiClient } from "../../api/client.ts";
import { useExternalWebPlugins } from "../../plugins/externalLoader.ts";
import { useAuthStore } from "../../stores/authStore.ts";
import {
  readStoredNavSelection,
  useNavStore,
  writeStoredNavSelection,
} from "../../stores/navStore.ts";
import { useSlotStore } from "../../stores/slotStore.ts";

export interface ShellResourceQueryOptions {
  api: ApiClient;
  token: string | null;
  userId: string | null;
  orgId: string | null;
  projectId: string | null;
  channelId: string | null;
  threadId: string | null;
}

export function useShellResourceQueries({
  api,
  token,
  userId,
  orgId,
  projectId,
  channelId,
  threadId,
}: ShellResourceQueryOptions) {
  const orgsQuery = useQuery({
    queryKey: ["orgs", userId],
    enabled: Boolean(token && userId),
    queryFn: () => api.orgs(),
  });
  const projectsQuery = useQuery({
    queryKey: ["projects", userId, orgId],
    enabled: Boolean(token && userId && orgId),
    queryFn: () => api.projects(orgId ?? ""),
  });
  const channelsQuery = useQuery({
    queryKey: ["channels", userId, projectId],
    enabled: Boolean(token && userId && projectId),
    queryFn: () => api.channels(projectId ?? ""),
  });
  const activeProject = (projectsQuery.data ?? []).find((p) => p.id === projectId);
  const activeChannel: Channel | undefined = (channelsQuery.data ?? []).find(
    (c) => c.id === channelId,
  );

  const threadsQuery = useQuery({
    queryKey: ["threads", userId, channelId],
    enabled: Boolean(token && userId && channelId && activeChannel?.type === "forum"),
    queryFn: () => api.threads(channelId ?? ""),
  });
  const activeThread = (threadsQuery.data ?? []).find((t) => t.id === threadId);

  const agentsQuery = useQuery({
    queryKey: ["agents", userId, orgId],
    enabled: Boolean(token && userId && orgId),
    queryFn: () => api.agents(orgId ?? ""),
  });
  const workspacesQuery = useQuery({
    queryKey: ["workspaces", userId, orgId],
    enabled: Boolean(token && userId && orgId),
    queryFn: () => api.workspaces(orgId ?? ""),
  });
  const runtimesQuery = useQuery({
    queryKey: ["runtimes", userId],
    enabled: Boolean(token && userId),
    queryFn: () => api.runtimes(),
  });
  const memberConvType = threadId ? "thread" : "channel";
  const memberConvId = threadId ?? channelId;
  const membersQuery = useQuery({
    queryKey: [
      memberConvType === "thread" ? "thread-members" : "channel-members",
      userId,
      memberConvId,
    ],
    enabled: Boolean(token && userId && memberConvId),
    queryFn: () => {
      if (!memberConvId) return Promise.resolve([]);
      return memberConvType === "thread"
        ? api.threadMembers(memberConvId)
        : api.channelMembers(memberConvId);
    },
  });

  const boundAgents = useMemo(() => {
    const rows = Array.isArray(membersQuery.data) ? membersQuery.data : [];
    return rows.filter((m) => Boolean(m?.agent?.id)).map((m) => m.agent);
  }, [membersQuery.data]);

  return {
    orgs: orgsQuery.data ?? [],
    projects: projectsQuery.data ?? [],
    channels: channelsQuery.data ?? [],
    threads: threadsQuery.data ?? [],
    agents: agentsQuery.data ?? [],
    workspaces: workspacesQuery.data ?? [],
    runtimes: runtimesQuery.data ?? [],
    members: membersQuery.data ?? [],
    orgsLoaded: orgsQuery.isSuccess && !orgsQuery.isFetching,
    projectsLoaded: projectsQuery.isSuccess && !projectsQuery.isFetching,
    channelsLoaded: channelsQuery.isSuccess && !channelsQuery.isFetching,
    threadsLoaded: threadsQuery.isSuccess && !threadsQuery.isFetching,
    activeProject,
    activeChannel,
    activeThread,
    boundAgents,
  };
}

export interface UseAppShellQueriesOptions extends ShellResourceQueryOptions {
  setOrgId: (orgId: string | null) => void;
  selectProject: (projectId: string | null) => void;
  selectChannel?: (projectId: string, channelId: string) => void;
  selectThread?: (threadId: string | null) => void;
}

export function useAppShellQueries(options: UseAppShellQueriesOptions) {
  const {
    api,
    token,
    userId,
    orgId,
    projectId,
    channelId,
    threadId,
    setOrgId,
    selectProject,
    selectChannel,
    selectThread,
  } = options;

  const resources = useShellResourceQueries(options);
  const {
    orgs,
    projects,
    channels,
    threads,
    orgsLoaded,
    projectsLoaded,
    channelsLoaded,
    threadsLoaded,
    activeChannel,
  } = resources;

  useEffect(() => {
    if (!orgsLoaded || orgs.length === 0) return;
    if (!orgId) {
      const storedOrgId = readStoredNavSelection().orgId;
      const validStored = storedOrgId && orgs.some((o) => o.id === storedOrgId);
      setOrgId(validStored ? storedOrgId : (orgs[0]?.id ?? null));
      return;
    }
    if (!orgs.some((o) => o.id === orgId)) {
      setOrgId(orgs[0]?.id ?? null);
      selectProject(null);
    }
  }, [orgId, orgs, orgsLoaded, selectProject, setOrgId]);

  useEffect(() => {
    if (!orgId || !orgsLoaded) return;
    const activeOrg = orgs.find((o) => o.id === orgId);
    useAuthStore.getState().setOrgRole(activeOrg?.role ?? null);
  }, [orgId, orgs, orgsLoaded]);

  useEffect(() => {
    if (!projectsLoaded) return;
    if (projects.length === 0) {
      if (projectId !== null) selectProject(null);
      return;
    }
    if (!projectId || !projects.some((p) => p.id === projectId)) {
      selectProject(projects[0]?.id ?? null);
    }
  }, [projectId, projects, projectsLoaded, selectProject]);

  useEffect(() => {
    if (!projectId || !channelsLoaded) return;
    const visibleChannels = channels.filter((c) => !c.archivedAt);
    if (visibleChannels.length === 0) {
      if (channelId !== null || threadId !== null) {
        selectProject(projectId);
      }
      return;
    }
    const firstVisible = visibleChannels[0];
    if (firstVisible && (!channelId || !visibleChannels.some((c) => c.id === channelId))) {
      const doSelectChannel = selectChannel ?? useNavStore.getState().selectChannel;
      doSelectChannel(projectId, firstVisible.id);
    }
  }, [projectId, channelId, threadId, channels, channelsLoaded, selectProject, selectChannel]);

  useEffect(() => {
    if (!threadId || !channelsLoaded || !activeChannel) return;
    const doSelectThread = selectThread ?? useNavStore.getState().selectThread;
    if (activeChannel.type !== "forum") {
      doSelectThread(null);
      return;
    }
    if (threadsLoaded && !threads.some((t) => t.id === threadId)) {
      doSelectThread(null);
    }
  }, [threadId, activeChannel, channelsLoaded, threadsLoaded, threads, selectThread]);

  useEffect(() => {
    if (!token || !userId || !orgsLoaded) return;
    if (!orgId && !projectId && !channelId && !threadId) return;
    writeStoredNavSelection({ orgId, projectId, channelId, threadId });
  }, [token, userId, orgsLoaded, orgId, projectId, channelId, threadId]);

  const pluginsQuery = useQuery({
    queryKey: ["plugins", userId],
    enabled: Boolean(token && userId),
    queryFn: () => api.plugins(),
  });
  useExternalWebPlugins(pluginsQuery.data, token);

  useEffect(() => {
    if (!pluginsQuery.data) return;
    const inactive = pluginsQuery.data
      .filter((p) => p.state !== "active" || !p.enabled)
      .map((p) => p.id);
    useSlotStore.getState().setInactivePluginIds(inactive);
  }, [pluginsQuery.data]);

  return resources;
}
