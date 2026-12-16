import type { Agent, Organization, Project } from "@agentx/protocol";
import { LogOut, Moon, Search, Settings, Sun, X } from "lucide-react";
import { useState } from "react";
import { useAuthStore } from "../../stores/authStore.ts";
import { useLayoutStore } from "../../stores/layoutStore.ts";
import { Avatar, AvatarFallback } from "../../ui/avatar.tsx";
import { Button } from "../../ui/button.tsx";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "../../ui/dialog.tsx";
import { SidebarPanels } from "./SidebarPanels.tsx";
import { initials } from "./shellUtils.ts";
import { toggleAndPersistTheme } from "./themeToggle.ts";

export interface MobileNavDrawerProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  activeProject?: Project;
  organization?: Organization;
  onOpenSearch: () => void;
  onOpenProjectSettings?: () => void;
  onOpenAccountSettings?: () => void;
  onOpenAgents?: () => void;
  onInspectAgent?: (agentId: string) => void;
  onEditAgent?: (agent: Agent) => void;
  onCreateAgentModal?: () => void;
  onToggleTheme?: () => void;
  onSignOut: () => void | Promise<void>;
}

export function MobileNavDrawer({
  open,
  onOpenChange,
  activeProject,
  organization,
  onOpenSearch,
  onOpenProjectSettings,
  onOpenAccountSettings,
  onOpenAgents,
  onInspectAgent,
  onEditAgent,
  onCreateAgentModal,
  onToggleTheme,
  onSignOut,
}: MobileNavDrawerProps) {
  const user = useAuthStore((s) => s.user);
  const theme = useLayoutStore((s) => s.theme);
  const handleToggleTheme = onToggleTheme ?? (() => void toggleAndPersistTheme());
  const [editProjectOpen, setEditProjectOpen] = useState(false);

  const displayName = user?.displayName ?? user?.username ?? "User";

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        showCloseButton={false}
        className="left-0 top-0 flex !h-dvh !w-[100dvw] !max-w-[100dvw] !translate-x-0 !translate-y-0 flex-col gap-0 overflow-hidden rounded-none border-y-0 border-l-0 p-0 sm:!w-[22rem] sm:!max-w-sm"
      >
        <div
          data-testid="mobile-nav-drawer"
          className="flex h-full min-h-0 min-w-0 w-full flex-col bg-sidebar text-sidebar-foreground"
        >
          <div
            className="flex h-14 shrink-0 items-center justify-between gap-2 border-b-2 border-border px-4"
            data-testid="mobile-nav-header"
          >
            <DialogHeader className="min-w-0 flex-1 gap-0 text-left">
              <DialogTitle className="truncate text-base">Navigation</DialogTitle>
              <DialogDescription className="truncate text-xs">
                {activeProject?.name ?? "No project"}
              </DialogDescription>
            </DialogHeader>
            <div className="flex shrink-0 items-center gap-1">
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="h-10 w-10"
                title="Search messages"
                aria-label="Search projects"
                onClick={() => {
                  onOpenChange(false);
                  onOpenSearch();
                }}
              >
                <Search className="h-5 w-5" />
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="h-10 w-10"
                title="Project settings"
                aria-label="Project settings"
                disabled={!activeProject}
                onClick={() => {
                  if (onOpenProjectSettings) {
                    onOpenChange(false);
                    onOpenProjectSettings();
                  } else {
                    setEditProjectOpen(true);
                  }
                }}
              >
                <Settings className="h-5 w-5" />
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="h-10 w-10"
                title="Close navigation"
                aria-label="Close navigation"
                onClick={() => onOpenChange(false)}
              >
                <X className="h-5 w-5" />
              </Button>
            </div>
          </div>

          <div
            data-testid="mobile-nav-scroll"
            className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
          >
            <SidebarPanels
              mobileMode
              onOpenAgents={
                onOpenAgents
                  ? () => {
                      onOpenChange(false);
                      onOpenAgents();
                    }
                  : undefined
              }
              onInspectAgent={
                onInspectAgent
                  ? (id) => {
                      onOpenChange(false);
                      onInspectAgent(id);
                    }
                  : undefined
              }
              onEditAgent={
                onEditAgent
                  ? (ag) => {
                      onOpenChange(false);
                      onEditAgent(ag);
                    }
                  : undefined
              }
              onCreateAgentModal={
                onCreateAgentModal
                  ? () => {
                      onOpenChange(false);
                      onCreateAgentModal();
                    }
                  : undefined
              }
              externalProjectEditOpen={editProjectOpen}
              onExternalProjectEditOpenChange={setEditProjectOpen}
              onAfterNavigate={() => onOpenChange(false)}
            />
          </div>

          <div
            className="min-w-0 shrink-0 border-t-2 border-border px-3 py-2 pb-[calc(0.5rem+env(safe-area-inset-bottom))]"
            data-testid="mobile-nav-footer"
          >
            <div className="mb-2 flex min-w-0 items-center gap-3">
              <Avatar className="h-9 w-9 border-2 border-border">
                <AvatarFallback className="bg-primary text-xs font-bold text-primary-foreground">
                  {initials(displayName)}
                </AvatarFallback>
              </Avatar>
              <div className="min-w-0 flex-1">
                <p className="truncate text-sm font-medium">{displayName}</p>
                <p className="truncate text-xs text-muted-foreground">
                  {organization?.name ?? "online"}
                </p>
              </div>
            </div>
            <div className="grid min-w-0 grid-cols-3 gap-2">
              {onOpenAccountSettings ? (
                <Button
                  type="button"
                  variant="outline"
                  size="icon"
                  className="h-10 min-w-0 w-full"
                  title="User settings"
                  aria-label="Account settings"
                  onClick={() => {
                    onOpenChange(false);
                    onOpenAccountSettings();
                  }}
                >
                  <Settings className="h-4 w-4" />
                </Button>
              ) : null}
              <Button
                type="button"
                variant="outline"
                size="icon"
                className="h-10 min-w-0 w-full"
                title={theme === "dark" ? "Light mode" : "Dark mode"}
                aria-label={theme === "dark" ? "Switch to light mode" : "Switch to dark mode"}
                onClick={handleToggleTheme}
              >
                {theme === "dark" ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
              </Button>
              <Button
                type="button"
                variant="outline"
                size="icon"
                className="h-10 min-w-0 w-full"
                title="Log out"
                aria-label="Sign Out"
                onClick={() => {
                  onOpenChange(false);
                  void onSignOut();
                }}
              >
                <LogOut className="h-4 w-4" />
              </Button>
            </div>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
