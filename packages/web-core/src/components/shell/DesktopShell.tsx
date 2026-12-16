import type { Agent, Channel, Organization, Project, Thread, Workspace } from "@agentx/protocol";
import { X } from "lucide-react";
import { type ReactNode, useState } from "react";
import type { WsConnectionStatus } from "../../api/wsClient.ts";
import { useAuthStore } from "../../stores/authStore.ts";
import { useLayoutStore } from "../../stores/layoutStore.ts";
import { useNavStore } from "../../stores/navStore.ts";
import { useSlotStore } from "../../stores/slotStore.ts";
import { Button } from "../../ui/button.tsx";
import { cn } from "../../ui/cn.ts";
import { Dialog, DialogClose, DialogContent, DialogTitle } from "../../ui/dialog.tsx";
import { ResizableHandle, ResizablePanel, ResizablePanelGroup } from "../../ui/resizable.tsx";
import { AgentDetailsPanel } from "../agents/AgentDetailsPanel.tsx";
import { MembersPanel } from "../agents/MembersPanel.tsx";
import { ConversationHeader } from "./ConversationHeader.tsx";
import { ProjectRail } from "./ProjectRail.tsx";
import { SidebarPanels } from "./SidebarPanels.tsx";
import { toggleAndPersistTheme } from "./themeToggle.ts";

export interface DesktopShellProps {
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

export function DesktopShell({
  projects,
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
}: DesktopShellProps) {
  const token = useAuthStore((s) => s.token);
  const orgId = useAuthStore((s) => s.orgId);
  const projectId = useNavStore((s) => s.projectId);
  const channelId = useNavStore((s) => s.channelId);
  const threadId = useNavStore((s) => s.threadId);
  const selectProject = useNavStore((s) => s.selectProject);

  const theme = useLayoutStore((s) => s.theme);
  const handleToggleTheme = onToggleTheme ?? (() => void toggleAndPersistTheme());
  const rightPanelId = useLayoutStore((s) => s.rightPanelId);
  const bottomDockId = useLayoutStore((s) => s.bottomDockId);
  const activeOverlayId = useLayoutStore((s) => s.activeOverlayId);
  const setRightPanel = useLayoutStore((s) => s.setRightPanel);
  const setBottomDock = useLayoutStore((s) => s.setBottomDock);
  const setActiveOverlay = useLayoutStore((s) => s.setActiveOverlay);

  const rightPanels = useSlotStore((s) => s.slots["conversation.rightPanels"]);
  const bottomDocks = useSlotStore((s) => s.slots["shell.bottomDocks"]);
  const overlays = useSlotStore((s) => s.slots["shell.overlays"]);

  const [railCreateOpen, setRailCreateOpen] = useState(false);

  const activeRightPanel = rightPanels.find((p) => p.id === rightPanelId);
  const activeBottomDock = bottomDocks.find((d) => d.id === bottomDockId);
  const activeOverlay = overlays.find((o) => o.id === activeOverlayId);

  const RightPanelComp = activeRightPanel?.component;
  const BottomDockComp = activeBottomDock?.component;
  const OverlayComp = activeOverlay?.component;
  const rightPanelTitle = rightPanelId === "members" ? "Members" : activeRightPanel?.label;
  const closeRightPanel = () => setRightPanel(null);
  const closeBottomDock = () => setBottomDock(null);
  const closeOverlay = () => setActiveOverlay(null);
  const openCreateFromRail = () => setRailCreateOpen(true);

  return (
    <div
      data-testid="desktop-shell"
      className="relative flex h-dvh w-screen overflow-hidden bg-background text-foreground"
    >
      <ProjectRail
        projects={projects}
        activeProjectId={projectId}
        theme={theme}
        projectDraftOpen={railCreateOpen}
        onSelectProject={selectProject}
        onCreateProject={openCreateFromRail}
        onOpenSearch={onOpenSearch}
        onToggleTheme={handleToggleTheme}
        onSignOut={onSignOut}
      />

      <div className="relative flex min-h-0 min-w-0 flex-1">
        <ResizablePanelGroup direction="horizontal" className="h-full w-full">
          <ResizablePanel
            id="left-sidebar"
            order={1}
            defaultSize={18}
            minSize={15}
            maxSize={25}
            className="min-w-0"
          >
            <aside className="flex h-full min-h-0 flex-col bg-sidebar">
              <SidebarPanels
                onOpenAccountSettings={onOpenAccountSettings}
                onOpenAgents={() => setRightPanel(rightPanelId === "agent" ? null : "agent")}
                onInspectAgent={(id) => {
                  onSelectInspectedAgentId?.(id);
                  setRightPanel("agent");
                }}
                onEditAgent={onOpenAgentModal ? (ag) => onOpenAgentModal("edit", ag) : undefined}
                onCreateAgentModal={onOpenAgentModal ? () => onOpenAgentModal("create") : undefined}
                externalProjectCreateOpen={railCreateOpen}
                onExternalProjectCreateOpenChange={setRailCreateOpen}
              />
            </aside>
          </ResizablePanel>

          <ResizableHandle withHandle />

          <ResizablePanel
            id="center-workspace"
            order={2}
            defaultSize={rightPanelId === "members" ? 62 : rightPanelTitle ? 58 : 82}
            minSize={30}
            className="min-w-0"
          >
            <div className="flex h-full min-h-0 min-w-0 flex-col bg-background">
              <ConversationHeader
                activeProject={activeProject}
                activeChannel={activeChannel}
                activeThread={activeThread}
                boundAgents={boundAgents}
                wsStatus={wsStatus}
                onUpdateThread={onUpdateThread}
                onArchiveThread={onArchiveThread}
              />

              <ResizablePanelGroup direction="vertical" className="min-h-0 flex-1">
                <ResizablePanel
                  id="center-main"
                  order={1}
                  defaultSize={activeBottomDock && BottomDockComp ? 68 : 100}
                  minSize={30}
                  className="flex min-h-0 flex-col"
                >
                  <main className="flex min-h-0 flex-1 flex-col overflow-hidden">{children}</main>
                </ResizablePanel>

                {activeBottomDock && BottomDockComp ? (
                  <>
                    <ResizableHandle className="h-1 bg-border/50 transition-colors hover:bg-primary/60" />

                    <ResizablePanel
                      id="bottom-dock"
                      order={2}
                      defaultSize={32}
                      minSize={16}
                      maxSize={65}
                      className="min-h-0"
                    >
                      <section
                        aria-label={activeBottomDock.label}
                        className="flex h-full min-h-0 flex-col border-t border-border bg-background"
                      >
                        {bottomDocks.length > 1 || !activeBottomDock.props?.selfHeader ? (
                          <div className="flex h-9 shrink-0 items-center justify-between border-b border-border px-2">
                            <div className="flex items-center gap-1 overflow-x-auto">
                              {bottomDocks.map((dock) => (
                                <button
                                  key={`${dock.pluginId}:${dock.id}`}
                                  type="button"
                                  className={cn(
                                    "rounded-md px-2.5 py-1 text-xs font-semibold transition-colors",
                                    dock.id === activeBottomDock.id
                                      ? "bg-accent text-accent-foreground"
                                      : "text-muted-foreground hover:text-foreground",
                                  )}
                                  onClick={() => setBottomDock(dock.id)}
                                >
                                  {dock.label}
                                </button>
                              ))}
                            </div>
                            <Button
                              type="button"
                              variant="ghost"
                              size="icon-sm"
                              className="h-6 w-6"
                              title="Close bottom dock"
                              aria-label="Close bottom dock"
                              onClick={closeBottomDock}
                            >
                              <X className="h-3.5 w-3.5" />
                            </Button>
                          </div>
                        ) : null}
                        <div className="min-h-0 flex-1 overflow-hidden">
                          <BottomDockComp
                            token={token}
                            orgId={orgId}
                            projectId={projectId}
                            channelId={channelId}
                            threadId={threadId}
                            onClose={
                              bottomDocks.length <= 1 && activeBottomDock.props?.selfHeader
                                ? closeBottomDock
                                : undefined
                            }
                            {...(activeBottomDock.props ?? {})}
                          />
                        </div>
                      </section>
                    </ResizablePanel>
                  </>
                ) : null}
              </ResizablePanelGroup>
            </div>
          </ResizablePanel>

          {rightPanelTitle ? (
            <>
              <ResizableHandle withHandle />

              <ResizablePanel
                id="right-panel"
                order={3}
                defaultSize={rightPanelId === "members" ? 20 : 24}
                minSize={15}
                maxSize={35}
                className="min-w-0"
              >
                <aside
                  aria-label={rightPanelTitle}
                  className="flex h-full min-h-0 flex-col bg-sidebar"
                >
                  <div className="flex h-12 shrink-0 items-center justify-between border-b-2 border-border px-4">
                    <h2 className="truncate font-display text-sm font-bold">{rightPanelTitle}</h2>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      className="h-8 w-8"
                      title={`Close ${rightPanelTitle}`}
                      aria-label={`Close ${rightPanelTitle}`}
                      onClick={closeRightPanel}
                    >
                      <X className="h-4 w-4" />
                    </Button>
                  </div>
                  <div className="min-h-0 flex-1 overflow-y-auto">
                    {rightPanelId === "members" ? (
                      <MembersPanel
                        agents={agents}
                        workspaces={workspaces}
                        activeChannel={activeChannel}
                        activeThread={activeThread}
                        onClose={closeRightPanel}
                      />
                    ) : RightPanelComp ? (
                      <RightPanelComp
                        token={token}
                        orgId={orgId}
                        projectId={projectId}
                        channelId={channelId}
                        threadId={threadId}
                        onClose={closeRightPanel}
                        {...(activeRightPanel?.props ?? {})}
                      />
                    ) : null}
                  </div>
                </aside>
              </ResizablePanel>
            </>
          ) : null}
        </ResizablePanelGroup>

        <Dialog open={rightPanelId === "agent"} onOpenChange={closeRightPanel}>
          <DialogContent
            showCloseButton={false}
            aria-describedby={undefined}
            className="flex h-[min(85dvh,52rem)] flex-col gap-0 overflow-hidden p-0 sm:max-w-3xl sm:has-[[data-slot=agent-files]]:max-w-6xl"
          >
            <div className="flex h-12 shrink-0 items-center justify-between border-b-2 border-border px-4">
              <DialogTitle>Agent settings</DialogTitle>
              <DialogClose asChild>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  className="h-8 w-8"
                  aria-label="Close Agent settings"
                >
                  <X className="h-4 w-4" />
                </Button>
              </DialogClose>
            </div>
            <AgentDetailsPanel
              agents={agents}
              workspaces={workspaces}
              runtimes={runtimes}
              selectedAgentId={inspectedAgentId}
              onSelectAgentId={onSelectInspectedAgentId}
              onOpenCreateAgent={() => onOpenAgentModal?.("create")}
              onClose={closeRightPanel}
            />
          </DialogContent>
        </Dialog>

        {activeOverlay && OverlayComp ? (
          <div
            data-testid="shell-overlay"
            className="absolute inset-0 z-30 flex min-h-0 flex-col bg-background"
          >
            <OverlayComp
              token={token}
              orgId={orgId}
              projectId={projectId}
              channelId={channelId}
              threadId={threadId}
              onClose={closeOverlay}
              {...(activeOverlay.props ?? {})}
            />
          </div>
        ) : null}
      </div>
    </div>
  );
}
