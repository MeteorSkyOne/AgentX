import type { Agent, Channel, Organization, Project, Thread, Workspace } from "@agentx/protocol";
import { useQueryClient } from "@tanstack/react-query";
import { X } from "lucide-react";
import { type ReactNode, useMemo, useState } from "react";
import { createApiClient } from "../../api/client.ts";
import type { WsConnectionStatus } from "../../api/wsClient.ts";
import { useAuthStore } from "../../stores/authStore.ts";
import { useLayoutStore } from "../../stores/layoutStore.ts";
import { useNavStore } from "../../stores/navStore.ts";
import { useSlotStore } from "../../stores/slotStore.ts";
import { Button } from "../../ui/button.tsx";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "../../ui/dialog.tsx";
import { AgentDetailsPanel } from "../agents/AgentDetailsPanel.tsx";
import { MembersPanel } from "../agents/MembersPanel.tsx";
import { MobileHeader } from "./MobileHeader.tsx";
import { MobileNavDrawer } from "./MobileNavDrawer.tsx";
import { ProjectDialog } from "./ProjectDialog.tsx";

export interface MobileShellProps {
  orgs: Organization[];
  projects: Project[];
  activeProject?: Project;
  activeChannel?: Channel;
  activeThread?: Thread;
  boundAgents: Agent[];
  agents?: Agent[];
  workspaces?: Workspace[];
  runtimes?: Array<{ kind: string; displayName: string }>;
  inspectedAgentId?: string | null;
  onSelectInspectedAgentId?: (agentId: string) => void;
  wsStatus: WsConnectionStatus;
  onOpenSearch: () => void;
  onOpenAccountSettings?: () => void;
  onOpenAgentModal?: (mode: "create" | "edit", agent?: Agent) => void;
  onToggleTheme?: () => void;
  onSignOut: () => void | Promise<void>;
  onUpdateThread?: (
    threadId: string,
    patch: { title?: string; archived?: boolean },
  ) => Promise<unknown>;
  onArchiveThread?: (threadId: string) => Promise<void>;
  children: ReactNode;
}

export function MobileShell({
  orgs,
  activeProject,
  activeChannel,
  activeThread,
  boundAgents,
  agents = [],
  workspaces = [],
  runtimes = [],
  inspectedAgentId,
  onSelectInspectedAgentId,
  wsStatus,
  onOpenSearch,
  onOpenAccountSettings,
  onOpenAgentModal,
  onToggleTheme,
  onSignOut,
  onUpdateThread,
  onArchiveThread,
  children,
}: MobileShellProps) {
  const token = useAuthStore((s) => s.token);
  const userId = useAuthStore((s) => s.user?.id ?? null);
  const orgId = useAuthStore((s) => s.orgId);
  const projectId = useNavStore((s) => s.projectId);
  const channelId = useNavStore((s) => s.channelId);
  const threadId = useNavStore((s) => s.threadId);
  const selectProject = useNavStore((s) => s.selectProject);
  const queryClient = useQueryClient();
  const api = useMemo(() => createApiClient(() => token), [token]);

  const rightPanelId = useLayoutStore((s) => s.rightPanelId);
  const bottomDockId = useLayoutStore((s) => s.bottomDockId);
  const activeOverlayId = useLayoutStore((s) => s.activeOverlayId);
  const setRightPanel = useLayoutStore((s) => s.setRightPanel);
  const setBottomDock = useLayoutStore((s) => s.setBottomDock);
  const setActiveOverlay = useLayoutStore((s) => s.setActiveOverlay);

  const rightPanels = useSlotStore((s) => s.slots["conversation.rightPanels"]);
  const bottomDocks = useSlotStore((s) => s.slots["shell.bottomDocks"]);
  const overlays = useSlotStore((s) => s.slots["shell.overlays"]);

  const [navOpen, setNavOpen] = useState(false);
  const [projectSettingsOpen, setProjectSettingsOpen] = useState(false);

  const activeRightPanel = rightPanels.find((p) => p.id === rightPanelId);
  const activeBottomDock = bottomDocks.find((d) => d.id === bottomDockId);
  const activeOverlay = overlays.find((o) => o.id === activeOverlayId);

  const closeRightPanel = () => setRightPanel(null);
  const closeBottomDock = () => setBottomDock(null);
  const closeOverlay = () => setActiveOverlay(null);

  const activeSheet: {
    title: string;
    hideHeader?: boolean;
    scrollable?: boolean;
    render: () => ReactNode;
    close: () => void;
  } | null = activeOverlay
    ? {
        title: activeOverlay.label,
        hideHeader: true,
        scrollable: false,
        render: () => {
          const Comp = activeOverlay.component;
          return (
            <Comp
              token={token}
              orgId={orgId}
              projectId={projectId}
              channelId={channelId}
              threadId={threadId}
              onClose={closeOverlay}
              {...(activeOverlay.props ?? {})}
            />
          );
        },
        close: closeOverlay,
      }
    : rightPanelId === "members"
      ? {
          title: "Members & Context",
          scrollable: true,
          render: () => (
            <MembersPanel
              agents={agents}
              workspaces={workspaces}
              activeChannel={activeChannel}
              activeThread={activeThread}
              onClose={closeRightPanel}
            />
          ),
          close: closeRightPanel,
        }
      : rightPanelId === "agent"
        ? {
            title: "Agent Config",
            scrollable: true,
            render: () => (
              <AgentDetailsPanel
                agents={agents}
                workspaces={workspaces}
                runtimes={runtimes}
                selectedAgentId={inspectedAgentId}
                onSelectAgentId={onSelectInspectedAgentId}
                onOpenCreateAgent={() => onOpenAgentModal?.("create")}
                onClose={closeRightPanel}
              />
            ),
            close: closeRightPanel,
          }
        : activeRightPanel
          ? {
              title: activeRightPanel.label,
              scrollable: true,
              render: () => {
                const Comp = activeRightPanel.component;
                return (
                  <Comp
                    token={token}
                    orgId={orgId}
                    projectId={projectId}
                    channelId={channelId}
                    threadId={threadId}
                    onClose={closeRightPanel}
                    {...(activeRightPanel.props ?? {})}
                  />
                );
              },
              close: closeRightPanel,
            }
          : activeBottomDock
            ? {
                title: activeBottomDock.label,
                scrollable: false,
                render: () => {
                  const Comp = activeBottomDock.component;
                  return (
                    <Comp
                      token={token}
                      orgId={orgId}
                      projectId={projectId}
                      channelId={channelId}
                      threadId={threadId}
                      {...(activeBottomDock.props ?? {})}
                    />
                  );
                },
                close: closeBottomDock,
              }
            : null;

  return (
    <div
      data-testid="mobile-shell"
      className="flex h-dvh w-screen flex-col overflow-hidden bg-background text-foreground"
    >
      <MobileHeader
        activeProject={activeProject}
        activeChannel={activeChannel}
        activeThread={activeThread}
        boundAgents={boundAgents}
        wsStatus={wsStatus}
        onOpenNav={() => setNavOpen(true)}
        onUpdateThread={onUpdateThread}
        onArchiveThread={onArchiveThread}
      />

      <main className="flex min-h-0 flex-1 flex-col overflow-hidden">{children}</main>

      <MobileNavDrawer
        open={navOpen}
        onOpenChange={setNavOpen}
        activeProject={activeProject}
        organization={orgs.find((o) => o.id === orgId)}
        onOpenSearch={onOpenSearch}
        onOpenProjectSettings={activeProject ? () => setProjectSettingsOpen(true) : undefined}
        onOpenAccountSettings={onOpenAccountSettings}
        onOpenAgents={() => setRightPanel(rightPanelId === "agent" ? null : "agent")}
        onInspectAgent={(id) => {
          onSelectInspectedAgentId?.(id);
          setRightPanel("agent");
        }}
        onEditAgent={onOpenAgentModal ? (ag) => onOpenAgentModal("edit", ag) : undefined}
        onCreateAgentModal={onOpenAgentModal ? () => onOpenAgentModal("create") : undefined}
        onToggleTheme={onToggleTheme}
        onSignOut={onSignOut}
      />

      <ProjectDialog
        open={projectSettingsOpen && Boolean(activeProject)}
        mode="edit"
        project={activeProject}
        workspaces={workspaces}
        onOpenChange={setProjectSettingsOpen}
        onCreate={async () => {}}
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

      <Dialog
        open={Boolean(activeSheet)}
        onOpenChange={(next) => {
          if (!next) activeSheet?.close();
        }}
      >
        <DialogContent
          showCloseButton={false}
          className="left-0 top-0 flex !h-dvh !w-[100dvw] !max-w-[100dvw] !translate-x-0 !translate-y-0 flex-col gap-0 overflow-hidden rounded-none border-0 p-0"
        >
          <DialogTitle className="sr-only">{activeSheet?.title ?? "Panel"}</DialogTitle>
          <DialogDescription className="sr-only">Mobile workspace sheet</DialogDescription>
          {activeSheet ? (
            <div className="flex h-full min-h-0 min-w-0 w-full flex-col overflow-hidden bg-background">
              {activeSheet.hideHeader ? null : (
                <div className="flex h-12 shrink-0 items-center justify-between border-b-2 border-border px-3">
                  <span className="min-w-0 truncate font-display text-sm font-bold">
                    {activeSheet.title}
                  </span>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    title="Close sheet"
                    aria-label="Close sheet"
                    onClick={activeSheet.close}
                  >
                    <X className="h-4 w-4" />
                  </Button>
                </div>
              )}
              <div
                className={
                  activeSheet.scrollable
                    ? "flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto pb-[env(safe-area-inset-bottom)]"
                    : "flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
                }
              >
                {activeSheet.render()}
              </div>
            </div>
          ) : null}
        </DialogContent>
      </Dialog>
    </div>
  );
}
