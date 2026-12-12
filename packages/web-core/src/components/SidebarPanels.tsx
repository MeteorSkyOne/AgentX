import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { createApiClient } from "../api/client.ts";
import { useAuthStore } from "../stores/authStore.ts";
import { useNavStore } from "../stores/navStore.ts";

export function SidebarPanels() {
  const token = useAuthStore((s) => s.token);
  const userId = useAuthStore((s) => s.user?.id ?? null);
  const orgId = useAuthStore((s) => s.orgId);
  const projectId = useNavStore((s) => s.projectId);
  const channelId = useNavStore((s) => s.channelId);
  const threadId = useNavStore((s) => s.threadId);
  const activeViewId = useNavStore((s) => s.activeViewId);
  const selectProject = useNavStore((s) => s.selectProject);
  const selectChannel = useNavStore((s) => s.selectChannel);
  const selectThread = useNavStore((s) => s.selectThread);

  const queryClient = useQueryClient();
  const api = createApiClient(() => token);

  const [newPrjName, setNewPrjName] = useState("");
  const [newWsPath, setNewWsPath] = useState("/tmp");
  const [newChName, setNewChName] = useState("");
  const [newChType, setNewChType] = useState<"text" | "forum">("text");
  const [newThreadTitle, setNewThreadTitle] = useState("");
  const [newAgentName, setNewAgentName] = useState("");
  const [newAgentHandle, setNewAgentHandle] = useState("");
  const [newAgentKind, setNewAgentKind] = useState("fake");

  const projectsQuery = useQuery({
    queryKey: ["projects", userId, orgId],
    enabled: Boolean(token && userId && orgId),
    queryFn: () => (orgId ? api.projects(orgId) : Promise.resolve([])),
  });

  const workspacesQuery = useQuery({
    queryKey: ["workspaces", userId, orgId],
    enabled: Boolean(token && userId && orgId),
    queryFn: () => (orgId ? api.workspaces(orgId) : Promise.resolve([])),
  });

  const channelsQuery = useQuery({
    queryKey: ["channels", userId, projectId],
    enabled: Boolean(token && userId && projectId),
    queryFn: () => (projectId ? api.channels(projectId) : Promise.resolve([])),
  });

  const activeChannel = (channelsQuery.data ?? []).find((c) => c.id === channelId);

  const threadsQuery = useQuery({
    queryKey: ["threads", userId, channelId],
    enabled: Boolean(token && userId && channelId && activeChannel?.type === "forum"),
    queryFn: () => (channelId ? api.threads(channelId) : Promise.resolve([])),
  });

  const agentsQuery = useQuery({
    queryKey: ["agents", userId, orgId],
    enabled: Boolean(token && userId && orgId),
    queryFn: () => (orgId ? api.agents(orgId) : Promise.resolve([])),
  });

  const runtimesQuery = useQuery({
    queryKey: ["runtimes", userId],
    enabled: Boolean(token && userId),
    queryFn: () => api.runtimes(),
  });

  const membersQuery = useQuery({
    queryKey: ["channel-members", userId, channelId],
    enabled: Boolean(token && userId && channelId),
    queryFn: () => (channelId ? api.channelMembers(channelId) : Promise.resolve([])),
  });

  const createProjectMut = useMutation({
    mutationFn: async () => {
      if (!orgId) throw new Error("No org selected");
      const ws = await api.createWorkspace(orgId, {
        name: `${newPrjName.trim()} Workspace`,
        path: newWsPath.trim() || "/tmp",
      });
      return api.createProject(orgId, { name: newPrjName.trim(), workspaceId: ws.id });
    },
    onSuccess: (prj) => {
      setNewPrjName("");
      void queryClient.invalidateQueries({ queryKey: ["workspaces", userId, orgId] });
      void queryClient.invalidateQueries({ queryKey: ["projects", userId, orgId] });
      selectProject(prj.id);
    },
  });

  const createChannelMut = useMutation({
    mutationFn: () => {
      if (!projectId) throw new Error("No project selected");
      return api.createChannel(projectId, { name: newChName.trim(), type: newChType });
    },
    onSuccess: (ch) => {
      setNewChName("");
      void queryClient.invalidateQueries({ queryKey: ["channels", userId, projectId] });
      if (projectId) selectChannel(projectId, ch.id);
    },
  });

  const createThreadMut = useMutation({
    mutationFn: () => {
      if (!channelId) throw new Error("No channel selected");
      return api.createThread(channelId, newThreadTitle.trim());
    },
    onSuccess: (thr) => {
      setNewThreadTitle("");
      void queryClient.invalidateQueries({ queryKey: ["threads", userId, channelId] });
      selectThread(thr.id);
    },
  });

  const createAgentMut = useMutation({
    mutationFn: async () => {
      if (!orgId) throw new Error("No org selected");
      let wsId = workspacesQuery.data?.[0]?.id;
      if (!wsId) {
        const ws = await api.createWorkspace(orgId, { name: "Default", path: "/tmp" });
        wsId = ws.id;
      }
      return api.createAgent(orgId, {
        kind: newAgentKind,
        name: newAgentName.trim(),
        handle: newAgentHandle.trim().toLowerCase(),
        configWorkspaceId: wsId,
        defaultWorkspaceId: wsId,
      });
    },
    onSuccess: () => {
      setNewAgentName("");
      setNewAgentHandle("");
      void queryClient.invalidateQueries({ queryKey: ["agents", userId, orgId] });
      void queryClient.invalidateQueries({ queryKey: ["workspaces", userId, orgId] });
    },
  });

  const toggleMemberMut = useMutation({
    mutationFn: async (vars: {
      agentId: string;
      nextMembers: Array<{ agentId: string; runWorkspaceId?: string | null }>;
    }) => {
      if (!channelId) return;
      await api.setChannelMembers(channelId, vars.nextMembers);
    },
    onMutate: (vars) => {
      if (!channelId) return;
      const prev = membersQuery.data ?? [];
      const exists = prev.some((m) => m.agent.id === vars.agentId);
      const targetAgent = (agentsQuery.data ?? []).find((a) => a.id === vars.agentId);
      if (exists) {
        queryClient.setQueryData(
          ["channel-members", userId, channelId],
          prev.filter((m) => m.agent.id !== vars.agentId),
        );
      } else if (targetAgent) {
        queryClient.setQueryData(
          ["channel-members", userId, channelId],
          [...prev, { agent: targetAgent, runWorkspaceId: null }],
        );
      }
      return { prev };
    },
    onError: (_err, _vars, ctx) => {
      if (channelId && ctx?.prev) {
        queryClient.setQueryData(["channel-members", userId, channelId], ctx.prev);
      }
    },
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: ["channel-members", userId, channelId] });
    },
  });

  const boundAgentIds = new Set((membersQuery.data ?? []).map((m) => m.agent.id));

  return (
    <div style={{ display: "grid", gap: 14, fontSize: 13 }}>
      <section>
        <div style={{ fontSize: 11, color: "#6b7280", marginBottom: 4 }}>PROJECTS</div>
        <select
          aria-label="Project"
          value={projectId ?? ""}
          onChange={(e) => e.target.value && selectProject(e.target.value)}
          style={{ width: "100%", marginBottom: 6 }}
        >
          <option value="">-- Select Project --</option>
          {(projectsQuery.data ?? []).map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
        </select>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (newPrjName.trim()) createProjectMut.mutate();
          }}
          style={{ display: "grid", gap: 4 }}
        >
          <input
            placeholder="New project name"
            value={newPrjName}
            onChange={(e) => setNewPrjName(e.target.value)}
          />
          <input
            placeholder="Workspace path (e.g. /tmp)"
            value={newWsPath}
            onChange={(e) => setNewWsPath(e.target.value)}
          />
          <button type="submit" disabled={createProjectMut.isPending}>
            + Project
          </button>
        </form>
      </section>

      {projectId && (
        <section>
          <div style={{ fontSize: 11, color: "#6b7280", marginBottom: 4 }}>CHANNELS</div>
          <div style={{ display: "grid", gap: 4, marginBottom: 6 }}>
            {(channelsQuery.data ?? []).map((ch) => (
              <button
                key={ch.id}
                type="button"
                onClick={() => selectChannel(projectId, ch.id)}
                style={{
                  textAlign: "left",
                  fontWeight: channelId === ch.id && activeViewId === "chat" ? 700 : 400,
                }}
              >
                {ch.type === "forum" ? "Forum:" : "#"} {ch.name}
              </button>
            ))}
          </div>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              if (newChName.trim()) createChannelMut.mutate();
            }}
            style={{ display: "flex", gap: 4 }}
          >
            <input
              placeholder="Channel name"
              value={newChName}
              onChange={(e) => setNewChName(e.target.value)}
              style={{ flex: 1, minWidth: 0 }}
            />
            <select
              aria-label="Channel type"
              value={newChType}
              onChange={(e) => setNewChType(e.target.value as "text" | "forum")}
            >
              <option value="text">text</option>
              <option value="forum">forum</option>
            </select>
            <button type="submit">+</button>
          </form>
        </section>
      )}

      {activeChannel?.type === "forum" && (
        <section>
          <div style={{ fontSize: 11, color: "#6b7280", marginBottom: 4 }}>FORUM POSTS</div>
          <div style={{ display: "grid", gap: 4, marginBottom: 6 }}>
            {(threadsQuery.data ?? []).map((thr) => (
              <button
                key={thr.id}
                type="button"
                onClick={() => selectThread(thr.id)}
                style={{
                  textAlign: "left",
                  fontWeight: threadId === thr.id ? 700 : 400,
                }}
              >
                {thr.title}
              </button>
            ))}
          </div>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              if (newThreadTitle.trim()) createThreadMut.mutate();
            }}
            style={{ display: "flex", gap: 4 }}
          >
            <input
              placeholder="New post title"
              value={newThreadTitle}
              onChange={(e) => setNewThreadTitle(e.target.value)}
              style={{ flex: 1, minWidth: 0 }}
            />
            <button type="submit">+</button>
          </form>
        </section>
      )}

      <section>
        <div style={{ fontSize: 11, color: "#6b7280", marginBottom: 4 }}>AGENTS & BINDING</div>
        <div style={{ display: "grid", gap: 4, marginBottom: 6 }}>
          {(agentsQuery.data ?? []).map((ag) => (
            <label key={ag.id} style={{ display: "flex", alignItems: "center", gap: 6 }}>
              <input
                type="checkbox"
                disabled={!channelId}
                checked={boundAgentIds.has(ag.id)}
                onChange={() => {
                  const current = (membersQuery.data ?? []).map((m) => ({
                    agentId: m.agent.id,
                    runWorkspaceId: m.runWorkspaceId,
                  }));
                  const exists = current.some((m) => m.agentId === ag.id);
                  const nextMembers = exists
                    ? current.filter((m) => m.agentId !== ag.id)
                    : [...current, { agentId: ag.id, runWorkspaceId: null }];
                  toggleMemberMut.mutate({ agentId: ag.id, nextMembers });
                }}
              />
              <span>
                @{ag.handle} ({ag.kind})
              </span>
            </label>
          ))}
        </div>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (newAgentName.trim() && newAgentHandle.trim()) createAgentMut.mutate();
          }}
          style={{ display: "grid", gap: 4 }}
        >
          <input
            placeholder="Agent name"
            value={newAgentName}
            onChange={(e) => setNewAgentName(e.target.value)}
          />
          <input
            placeholder="Handle (e.g. bot)"
            value={newAgentHandle}
            onChange={(e) => setNewAgentHandle(e.target.value)}
          />
          <select
            aria-label="Runtime kind"
            value={newAgentKind}
            onChange={(e) => setNewAgentKind(e.target.value)}
          >
            {(runtimesQuery.data ?? [{ kind: "fake", displayName: "Fake" }]).map((rt) => (
              <option key={rt.kind} value={rt.kind}>
                {rt.kind}
              </option>
            ))}
          </select>
          <button type="submit" disabled={createAgentMut.isPending}>
            + Agent
          </button>
        </form>
      </section>
    </div>
  );
}
