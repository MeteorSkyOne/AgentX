import type { Agent } from "@agentx/protocol";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import { createApiClient } from "../api/client.ts";
import type { CreateThreadOptions } from "../api/types.ts";
import { useAuthStore } from "../stores/authStore.ts";
import { useLayoutStore } from "../stores/layoutStore.ts";
import { useNavStore } from "../stores/navStore.ts";
import { usePreferencesStore } from "../stores/preferencesStore.ts";
import { destroyClientSession } from "../stores/sessionLifecycle.ts";
import { useSlotStore } from "../stores/slotStore.ts";
import { emitWebAction, subscribeWebAction } from "../stores/webEventHub.ts";
import { AgentManagerModal } from "./agents/AgentManagerModal.tsx";
import { ChatView } from "./ChatView.tsx";
import { getSystemCommandName, isSystemCommandMessage } from "./chat/commandMetadata.ts";
import { PluginsSettingsView } from "./PluginsSettingsView.tsx";
import { AccountSettingsDialog } from "./settings/AccountSettingsDialog.tsx";
import { CommandPalette } from "./shell/CommandPalette.tsx";
import { DesktopShell } from "./shell/DesktopShell.tsx";
import { MobileShell } from "./shell/MobileShell.tsx";
import { ProjectSearchDialog } from "./shell/ProjectSearchDialog.tsx";
import { useIsMobileLayout } from "./shell/shellUtils.ts";
import { ThreadForum } from "./shell/ThreadForum.tsx";
import { toggleAndPersistTheme } from "./shell/themeToggle.ts";
import { useAppShellQueries } from "./shell/useAppShellQueries.ts";
import { useKernelWsBridge } from "./shell/useKernelWsBridge.ts";
import { useServerVersionPoller } from "./shell/useReloadOnServerVersionChange.ts";

export function AppShell() {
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
  const projectViews = useSlotStore((s) => s.slots["nav.projectViews"]);
  const setRightPanel = useLayoutStore((s) => s.setRightPanel);
  const setBottomDock = useLayoutStore((s) => s.setBottomDock);
  const queryClient = useQueryClient();

  const isMobile = useIsMobileLayout();
  const [projectSearchOpen, setProjectSearchOpen] = useState(false);
  const [accountSettingsOpen, setAccountSettingsOpen] = useState(false);
  const [inspectedAgentId, setInspectedAgentId] = useState<string | null>(null);
  const [agentModal, setAgentModal] = useState<{
    open: boolean;
    mode: "create" | "edit";
    agent?: Agent;
  }>({ open: false, mode: "create" });

  const api = useMemo(() => createApiClient(() => token), [token]);
  const { wsStatus, reconnectCount } = useKernelWsBridge(token);
  useServerVersionPoller({ enabled: Boolean(token), reconnectCount });

  const preferencesQuery = useQuery({
    queryKey: ["preferences", userId],
    enabled: Boolean(token && userId),
    queryFn: () => api.preferences(),
    staleTime: 60_000,
  });

  useEffect(() => {
    const data = preferencesQuery.data;
    if (data && typeof data === "object" && !Array.isArray(data) && "theme" in data) {
      usePreferencesStore.getState().setPreferences(data);
    }
  }, [preferencesQuery.data]);

  const {
    orgs,
    projects,
    channels,
    threads,
    agents,
    workspaces,
    runtimes,
    activeProject,
    activeChannel,
    activeThread,
    boundAgents,
  } = useAppShellQueries({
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
  });

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target as { closest?: (selector: string) => Element | null } | null;
      if (
        !event.metaKey &&
        event.ctrlKey &&
        typeof target?.closest === "function" &&
        target.closest(".xterm, .monaco-editor")
      ) {
        return;
      }
      if (
        (event.metaKey || event.ctrlKey) &&
        !event.altKey &&
        !event.shiftKey &&
        event.key.toLowerCase() === "k"
      ) {
        event.preventDefault();
        emitWebAction("commandPalette:toggle", {});
      }
    };
    window.addEventListener("keydown", onKeyDown);
    const unsubRight = subscribeWebAction("rightPanel:open", ({ panelId, props }) => {
      if (props && typeof props.agentId === "string") {
        setInspectedAgentId(props.agentId);
      }
      setRightPanel(panelId);
    });
    const unsubDock = subscribeWebAction("bottomDock:open", ({ dockId }) => setBottomDock(dockId));
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      void unsubRight();
      void unsubDock();
    };
  }, [setBottomDock, setRightPanel]);

  const activePluginView = projectViews.find((v) => v.id === activeViewId);
  const ActivePluginComponent = activePluginView?.component;

  async function handleSignOut() {
    await api.logout().catch(() => {});
    await destroyClientSession(queryClient);
  }

  async function handleUpdateThread(id: string, patch: { title?: string; archived?: boolean }) {
    const updated = await api.updateThread(id, patch);
    void queryClient.invalidateQueries({ queryKey: ["threads", userId, channelId] });
    return updated;
  }

  async function handleArchiveThread(id: string) {
    await api.archiveThread(id);
    void queryClient.invalidateQueries({ queryKey: ["threads", userId, channelId] });
    if (threadId === id) selectThread(null);
  }

  async function handleCreateThread(targetChannelId: string, opts: CreateThreadOptions) {
    const res = await api.createThread(targetChannelId, opts);
    void queryClient.invalidateQueries({ queryKey: ["threads", userId, targetChannelId] });
    if (res.message && isSystemCommandMessage(res.message)) {
      void queryClient.invalidateQueries({ queryKey: ["conversation-context"] });
      const cmdName = getSystemCommandName(res.message);
      if (cmdName === "model" || cmdName === "effort" || !cmdName) {
        void queryClient.invalidateQueries({ queryKey: ["agents", userId, orgId] });
      }
    }
    return res.thread ?? res;
  }

  const mentionAgents = useMemo(
    () => boundAgents.filter((agent) => agent.flags?.enabled !== false),
    [boundAgents],
  );

  const workspaceContent =
    activeViewId === "settings" ? (
      <PluginsSettingsView />
    ) : ActivePluginComponent ? (
      <ActivePluginComponent
        token={token}
        orgId={orgId}
        projectId={projectId}
        channelId={channelId}
        threadId={threadId}
      />
    ) : activeChannel?.type === "forum" && !activeThread && channelId ? (
      <ThreadForum
        channelId={channelId}
        threads={threads}
        mentionAgents={mentionAgents}
        fetchSkills={(t, id) => api.conversationSkills(t, id)}
        onSelectThread={(thr) => selectThread(thr.id)}
        onCreateThread={(opts) => handleCreateThread(channelId, opts)}
        onUpdateThread={handleUpdateThread}
        onArchiveThread={(thr) => handleArchiveThread(thr.id)}
      />
    ) : (
      <ChatView
        conversationLabel={
          activeThread ? activeThread.title : activeChannel ? `#${activeChannel.name}` : undefined
        }
        mentionAgents={mentionAgents}
      />
    );

  const openProjectSearch = () => setProjectSearchOpen(true);
  const openAccountSettings = () => setAccountSettingsOpen(true);
  const handleToggleTheme = () => {
    void toggleAndPersistTheme({ token, userId, queryClient });
  };
  const activeOrg = orgs.find((o) => o.id === orgId);
  const Shell = isMobile ? MobileShell : DesktopShell;

  return (
    <>
      <Shell
        orgs={orgs}
        projects={projects}
        activeProject={activeProject}
        activeChannel={activeChannel}
        activeThread={activeThread}
        boundAgents={boundAgents}
        agents={agents}
        workspaces={workspaces}
        runtimes={runtimes}
        inspectedAgentId={inspectedAgentId}
        onSelectInspectedAgentId={setInspectedAgentId}
        wsStatus={wsStatus}
        onOpenSearch={openProjectSearch}
        onOpenAccountSettings={openAccountSettings}
        onOpenAgentModal={(mode, agent) => setAgentModal({ open: true, mode, agent })}
        onToggleTheme={handleToggleTheme}
        onSignOut={handleSignOut}
        onUpdateThread={handleUpdateThread}
        onArchiveThread={handleArchiveThread}
      >
        {workspaceContent}
      </Shell>

      <CommandPalette
        projects={projects}
        channels={channels}
        threads={threads}
        token={token}
        orgId={orgId}
        projectId={projectId}
        onOpenProjectSearch={openProjectSearch}
        onOpenAccountSettings={openAccountSettings}
        onToggleTheme={handleToggleTheme}
      />

      <ProjectSearchDialog
        open={projectSearchOpen}
        onOpenChange={setProjectSearchOpen}
        projectId={projectId}
        projectName={activeProject?.name}
      />

      <AccountSettingsDialog
        open={accountSettingsOpen}
        onOpenChange={setAccountSettingsOpen}
        user={user}
        organization={activeOrg}
        project={activeProject}
        onSignOut={handleSignOut}
      />

      <AgentManagerModal
        open={agentModal.open}
        mode={agentModal.mode}
        agent={agentModal.agent}
        workspaces={workspaces}
        runtimes={runtimes}
        onOpenChange={(open) => setAgentModal((s) => ({ ...s, open }))}
      />
    </>
  );
}
