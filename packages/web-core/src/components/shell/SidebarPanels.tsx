import type { Agent, Channel } from "@agentx/protocol";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { createApiClient } from "../../api/client.ts";
import { useAuthStore } from "../../stores/authStore.ts";
import { useChatStore } from "../../stores/chatStore.ts";
import { useNavStore } from "../../stores/navStore.ts";
import { useSlotStore } from "../../stores/slotStore.ts";
import { useStreamStore } from "../../stores/streamStore.ts";
import { AgentManagerModal } from "../agents/AgentManagerModal.tsx";
import { ChannelDialog } from "./ChannelDialog.tsx";
import { ProjectDialog } from "./ProjectDialog.tsx";
import { SidebarProjectTree } from "./SidebarProjectTree.tsx";
import { ThreadDialog } from "./ThreadDialog.tsx";
import { useShellResourceQueries } from "./useAppShellQueries.ts";

export interface SidebarPanelsProps {
  mobileMode?: boolean;
  onOpenAccountSettings?: () => void;
  onOpenAgents?: () => void;
  onInspectAgent?: (agentId: string) => void;
  onEditAgent?: (agent: Agent) => void;
  onCreateAgentModal?: () => void;
  onAfterNavigate?: () => void;
  externalProjectCreateOpen?: boolean;
  onExternalProjectCreateOpenChange?: (open: boolean) => void;
  externalProjectEditOpen?: boolean;
  onExternalProjectEditOpenChange?: (open: boolean) => void;
}

export function SidebarPanels({
  mobileMode = false,
  onOpenAccountSettings,
  onOpenAgents,
  onInspectAgent,
  onEditAgent,
  onCreateAgentModal,
  onAfterNavigate,
  externalProjectCreateOpen,
  onExternalProjectCreateOpenChange,
  externalProjectEditOpen,
  onExternalProjectEditOpenChange,
}: SidebarPanelsProps = {}) {
  const token = useAuthStore((s) => s.token);
  const user = useAuthStore((s) => s.user);
  const userId = user?.id ?? null;
  const orgId = useAuthStore((s) => s.orgId);
  const setOrgId = useAuthStore((s) => s.setOrgId);
  const projectId = useNavStore((s) => s.projectId);
  const channelId = useNavStore((s) => s.channelId);
  const threadId = useNavStore((s) => s.threadId);
  const activeViewId = useNavStore((s) => s.activeViewId);
  const selectProject = useNavStore((s) => s.selectProject);
  const selectChannel = useNavStore((s) => s.selectChannel);
  const selectThread = useNavStore((s) => s.selectThread);
  const setActiveView = useNavStore((s) => s.setActiveView);
  const projectViews = useSlotStore((s) => s.slots["nav.projectViews"]);
  const badges = useSlotStore((s) => s.badges);
  const unreadDividerByConv = useChatStore((s) => s.unreadDividerByConv);
  const unreadCountByChannel = useChatStore((s) => s.unreadCountByChannel);
  const activeRuns = useStreamStore((s) => s.runs);
  const pendingQuestions = useStreamStore((s) => s.pendingQuestions);

  const queryClient = useQueryClient();
  const api = useMemo(() => createApiClient(() => token), [token]);

  const [projectDialogMode, setProjectDialogMode] = useState<"create" | "edit" | null>(null);
  const [channelDialogOpen, setChannelDialogOpen] = useState(false);
  const [threadDialogOpen, setThreadDialogOpen] = useState(false);
  const [localAgentModal, setLocalAgentModal] = useState<{
    open: boolean;
    mode: "create" | "edit";
    agent?: Agent;
  }>({ open: false, mode: "create" });

  const effectiveProjectDialogMode: "create" | "edit" | null = externalProjectCreateOpen
    ? "create"
    : externalProjectEditOpen
      ? "edit"
      : projectDialogMode;

  const closeProjectDialog = (open: boolean) => {
    if (!open) {
      setProjectDialogMode(null);
      onExternalProjectCreateOpenChange?.(false);
      onExternalProjectEditOpenChange?.(false);
    }
  };

  const {
    orgs,
    projects,
    channels,
    threads,
    agents,
    workspaces,
    runtimes,
    members,
    activeProject,
    activeChannel,
  } = useShellResourceQueries({
    api,
    token,
    userId,
    orgId,
    projectId,
    channelId,
    threadId,
  });

  const createProjectWithWorkspace = async (name: string, wsPath: string) => {
    if (!orgId) throw new Error("No org selected");
    const ws = await api.createWorkspace(orgId, {
      name: `${name} Workspace`,
      path: wsPath || "/tmp",
    });
    const prj = await api.createProject(orgId, { name, workspaceId: ws.id });
    void queryClient.invalidateQueries({ queryKey: ["workspaces", userId, orgId] });
    void queryClient.invalidateQueries({ queryKey: ["projects", userId, orgId] });
    selectProject(prj.id);
    return prj;
  };

  const createChannelMut = useMutation({
    mutationFn: async (vars: {
      name: string;
      type: "text" | "forum";
      teamMaxBatches?: number;
      teamMaxRuns?: number;
    }) => {
      if (!projectId) throw new Error("No project selected");
      const ch = await api.createChannel(projectId, { name: vars.name, type: vars.type });
      if (vars.teamMaxBatches !== undefined || vars.teamMaxRuns !== undefined) {
        await api.updateChannelSettings(ch.id, {
          teamMaxBatches: vars.teamMaxBatches,
          teamMaxRuns: vars.teamMaxRuns,
        });
      }
      return ch;
    },
    onSuccess: (ch) => {
      void queryClient.invalidateQueries({ queryKey: ["channels", userId, projectId] });
      if (projectId) selectChannel(projectId, ch.id);
    },
  });

  const safeMembers = members.filter((m) => Boolean(m?.agent?.id));
  const boundAgentIds = new Set(safeMembers.map((m) => m.agent.id));

  const unreadByChannel = useMemo(() => {
    const counts: Record<string, number> = {};
    for (const [chId, unreadCount] of Object.entries(unreadCountByChannel)) {
      if (chId && chId !== channelId && unreadCount > 0) {
        counts[chId] = (counts[chId] ?? 0) + unreadCount;
      }
    }
    for (const [key, msgId] of Object.entries(unreadDividerByConv)) {
      if (!msgId) continue;
      const idx = key.indexOf(":channel:");
      if (idx === -1) continue;
      const chId = key.slice(idx + ":channel:".length);
      if (chId && chId !== channelId && !(counts[chId] && counts[chId] > 0)) {
        counts[chId] = (counts[chId] ?? 0) + 1;
      }
    }
    for (const run of Object.values(activeRuns)) {
      if (
        !run.error &&
        run.conversationType === "channel" &&
        run.conversationId &&
        run.conversationId !== channelId
      ) {
        counts[run.conversationId] = (counts[run.conversationId] ?? 0) + 1;
      }
    }
    for (const q of Object.values(pendingQuestions)) {
      if (q.conversationType === "channel" && q.conversationId && q.conversationId !== channelId) {
        counts[q.conversationId] = (counts[q.conversationId] ?? 0) + 1;
      }
    }
    return counts;
  }, [activeRuns, channelId, pendingQuestions, unreadCountByChannel, unreadDividerByConv]);

  const handleSelectChannel = (ch: Channel) => {
    if (projectId) selectChannel(projectId, ch.id);
  };

  const handleSelectOrg = (nextOrgId: string) => {
    setOrgId(nextOrgId);
    selectProject(null);
  };

  return (
    <>
      <SidebarProjectTree
        orgs={orgs}
        orgId={orgId}
        user={user}
        projects={projects}
        activeProject={activeProject}
        channels={channels}
        activeChannel={activeChannel}
        threads={threads}
        agents={agents}
        boundAgentIds={boundAgentIds}
        unreadByChannel={unreadByChannel}
        projectId={projectId}
        channelId={channelId}
        threadId={threadId}
        activeViewId={activeViewId}
        projectViews={projectViews}
        badges={badges}
        mobileMode={mobileMode}
        onSelectOrg={handleSelectOrg}
        onSelectProject={selectProject}
        onSelectChannel={handleSelectChannel}
        onSelectThread={selectThread}
        onSetActiveView={setActiveView}
        onOpenProjectCreate={() => setProjectDialogMode("create")}
        onOpenProjectEdit={() => setProjectDialogMode("edit")}
        onOpenChannelCreate={() => setChannelDialogOpen(true)}
        onOpenThreadCreate={() => setThreadDialogOpen(true)}
        onOpenAccountSettings={onOpenAccountSettings}
        onOpenAgents={onOpenAgents}
        onInspectAgent={onInspectAgent}
        onEditAgent={
          onEditAgent ?? ((ag) => setLocalAgentModal({ open: true, mode: "edit", agent: ag }))
        }
        onCreateAgentModal={
          onCreateAgentModal ?? (() => setLocalAgentModal({ open: true, mode: "create" }))
        }
        onUpdateChannel={async (id, patch) => {
          await api.updateChannel(id, patch);
          void queryClient.invalidateQueries({ queryKey: ["channels", userId, projectId] });
        }}
        onArchiveChannel={async (ch) => {
          await api.archiveChannel(ch.id);
          void queryClient.invalidateQueries({ queryKey: ["channels", userId, projectId] });
          if (channelId === ch.id && projectId) {
            selectProject(projectId);
          }
        }}
        onAfterNavigate={onAfterNavigate}
      />

      <ProjectDialog
        open={effectiveProjectDialogMode !== null}
        mode={effectiveProjectDialogMode ?? "create"}
        project={activeProject}
        workspaces={workspaces}
        onOpenChange={closeProjectDialog}
        onCreate={async (data) => {
          await createProjectWithWorkspace(data.name, data.workspacePath);
          onAfterNavigate?.();
        }}
        onUpdate={async (id, patch) => {
          await api.updateProject(id, patch);
          void queryClient.invalidateQueries({ queryKey: ["projects", userId, orgId] });
        }}
        onDelete={async (id) => {
          await api.deleteProject(id);
          void queryClient.invalidateQueries({ queryKey: ["projects", userId, orgId] });
          if (projectId === id) selectProject(null);
        }}
      />

      <ChannelDialog
        open={channelDialogOpen}
        mode="create"
        onOpenChange={setChannelDialogOpen}
        onCreate={async (data) => {
          await createChannelMut.mutateAsync(data);
          onAfterNavigate?.();
        }}
      />

      <ThreadDialog
        open={threadDialogOpen}
        mode="create"
        onOpenChange={setThreadDialogOpen}
        onCreate={async (data) => {
          if (!channelId) return;
          const res = await api.createThread(channelId, data);
          void queryClient.invalidateQueries({ queryKey: ["threads", userId, channelId] });
          selectThread(res.id);
        }}
      />

      <AgentManagerModal
        open={localAgentModal.open}
        mode={localAgentModal.mode}
        agent={localAgentModal.agent}
        workspaces={workspaces}
        runtimes={runtimes}
        onOpenChange={(next) => setLocalAgentModal((s) => ({ ...s, open: next }))}
      />
    </>
  );
}
