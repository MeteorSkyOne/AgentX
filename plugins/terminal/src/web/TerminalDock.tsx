import type { Role } from "@agentx/protocol";
import { useAuthStore, useLayoutStore } from "@agentx/web-core";
import { Button, cn } from "@agentx/web-core/ui";
import { SquareTerminal } from "lucide-react";
import { TerminalView } from "./TerminalView.tsx";

export interface TerminalDockProps {
  token?: string | null;
  orgId?: string | null;
  projectId?: string | null;
  onClose?: () => void;
}

export function TerminalDock({ token, orgId, projectId, onClose }: TerminalDockProps) {
  return (
    <div data-testid="terminal-dock" className="flex h-full min-h-0 flex-col bg-background">
      <TerminalView token={token} orgId={orgId} projectId={projectId} compact onClose={onClose} />
    </div>
  );
}

export interface TerminalHeaderActionProps {
  orgRole?: Role | null;
  hasWorkspace?: boolean;
  workspaceId?: string | null;
}

export function TerminalHeaderAction({
  orgRole,
  hasWorkspace,
  workspaceId,
}: TerminalHeaderActionProps = {}) {
  const storeOrgRole = useAuthStore((s) => s.orgRole);
  const bottomDockId = useLayoutStore((s) => s.bottomDockId);
  const setBottomDock = useLayoutStore((s) => s.setBottomDock);
  const effectiveRole = orgRole !== undefined ? orgRole : storeOrgRole;
  const effectiveHasWorkspace = hasWorkspace ?? Boolean(workspaceId);
  if ((effectiveRole !== "owner" && effectiveRole !== "admin") || !effectiveHasWorkspace) {
    return null;
  }
  const isOpen = bottomDockId === "terminal";

  return (
    <Button
      type="button"
      variant="ghost"
      size="icon"
      className={cn("h-9 w-9 shrink-0 md:h-8 md:w-8", isOpen && "bg-accent text-accent-foreground")}
      title="Toggle Terminal Dock"
      aria-label="Toggle Terminal Dock"
      aria-pressed={isOpen}
      onClick={() => setBottomDock(isOpen ? null : "terminal")}
    >
      <SquareTerminal className="h-5 w-5 md:h-4 md:w-4" />
    </Button>
  );
}
