import type { Channel } from "@agentx/protocol";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useMemo } from "react";
import type { ApiClient } from "../../api/client.ts";
import { useExternalWebPlugins } from "../../plugins/externalLoader.ts";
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
    activeProject,
    activeChannel,
    activeThread,
    boundAgents,
  };
}

export interface UseAppShellQueriesOptions extends ShellResourceQueryOptions {
  setOrgId: (orgId: string | null) => void;
  selectProject: (projectId: string | null) => void;
}

export function useAppShellQueries(options: UseAppShellQueriesOptions) {
  const { api, token, userId, orgId, projectId, setOrgId, selectProject } = options;

  const resources = useShellResourceQueries(options);
  useEffect(() => {
    const firstOrg = resources.orgs[0]?.id;
    if (!orgId && firstOrg) setOrgId(firstOrg);
  }, [orgId, resources.orgs, setOrgId]);

  useEffect(() => {
    const firstProject = resources.projects[0]?.id;
    if (!projectId && firstProject) selectProject(firstProject);
  }, [projectId, resources.projects, selectProject]);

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
