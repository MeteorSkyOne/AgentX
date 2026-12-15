import type { Agent, Channel, Thread } from "@agentx/protocol";
import { ArrowLeft, Menu, PanelBottom, PanelRight, Settings, UserRound } from "lucide-react";
import type { WsConnectionStatus } from "../../api/wsClient.ts";
import { useAuthStore } from "../../stores/authStore.ts";
import { useLayoutStore } from "../../stores/layoutStore.ts";
import { useNavStore } from "../../stores/navStore.ts";
import { useSlotStore } from "../../stores/slotStore.ts";
import { Button } from "../../ui/button.tsx";
import { cn } from "../../ui/cn.ts";
import { PostShareActions } from "./PostShareActions.tsx";
import { conversationSubtitle, conversationTitle, wsStatusBadgeInfo } from "./shellUtils.ts";

export interface MobileHeaderProps {
  activeChannel?: Channel;
  activeThread?: Thread;
  boundAgents: Agent[];
  wsStatus: WsConnectionStatus;
  onOpenNav: () => void;
}

export function MobileHeader({
  activeChannel,
  activeThread,
  boundAgents,
  wsStatus,
  onOpenNav,
}: MobileHeaderProps) {
  const token = useAuthStore((s) => s.token);
  const orgId = useAuthStore((s) => s.orgId);
  const projectId = useNavStore((s) => s.projectId);
  const channelId = useNavStore((s) => s.channelId);
  const threadId = useNavStore((s) => s.threadId);
  const selectThread = useNavStore((s) => s.selectThread);
  const rightPanelId = useLayoutStore((s) => s.rightPanelId);
  const bottomDockId = useLayoutStore((s) => s.bottomDockId);
  const setRightPanel = useLayoutStore((s) => s.setRightPanel);
  const setBottomDock = useLayoutStore((s) => s.setBottomDock);
  const headerActions = useSlotStore((s) => s.slots["conversation.headerActions"]);
  const rightPanels = useSlotStore((s) => s.slots["conversation.rightPanels"]);
  const bottomDocks = useSlotStore((s) => s.slots["shell.bottomDocks"]);

  const title = conversationTitle(activeChannel, activeThread, boundAgents);
  const subtitle = conversationSubtitle(activeChannel, activeThread, boundAgents.length);
  const wsInfo = wsStatusBadgeInfo(wsStatus);
  const headerActionIds = new Set(headerActions.map((entry) => entry.id));
  const headerActionPlugins = new Set(headerActions.map((entry) => entry.pluginId));
  const primaryDock = bottomDocks.find(
    (dock) => !headerActionIds.has(dock.id) && !headerActionPlugins.has(dock.pluginId),
  );

  return (
    <header className="flex h-14 shrink-0 items-center gap-1 overflow-hidden border-b-2 border-border bg-background px-2">
      <Button
        type="button"
        variant="ghost"
        size="icon"
        className="h-11 w-11 shrink-0"
        title="Navigation"
        aria-label="Navigation"
        onClick={onOpenNav}
      >
        <Menu className="h-5 w-5" />
      </Button>

      {activeChannel?.type === "forum" && activeThread ? (
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="h-10 w-10 shrink-0"
          title="Back to posts"
          aria-label="Back to posts"
          onClick={() => selectThread(null)}
        >
          <ArrowLeft className="h-5 w-5" />
        </Button>
      ) : null}

      <div className="min-w-0 flex-1">
        <h1 className="truncate font-display text-sm font-bold leading-tight">{title}</h1>
        <p className="truncate text-xs font-semibold text-muted-foreground">{subtitle}</p>
      </div>

      <span
        data-testid="ws-status-badge"
        className={
          wsStatus === "connected"
            ? "sr-only"
            : cn(
                "inline-flex shrink-0 items-center gap-1 rounded-full border px-1.5 py-0.5 text-[10px] font-semibold",
                wsInfo.badgeClass,
              )
        }
      >
        {wsStatus === "connected" ? "ready" : wsInfo.label}
      </span>

      <div className="flex shrink-0 items-center gap-0.5">
        {activeThread ? <PostShareActions thread={activeThread} buttonClassName="h-9 w-9" /> : null}

        {headerActions.map((entry) => {
          const ActionComp = entry.component;
          return (
            <ActionComp
              key={`${entry.pluginId}:${entry.id}`}
              token={token}
              orgId={orgId}
              projectId={projectId}
              channelId={channelId}
              threadId={threadId}
              {...(entry.props ?? {})}
            />
          );
        })}

        {primaryDock ? (
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className={cn("h-10 w-10 shrink-0", bottomDockId && "bg-accent")}
            title={primaryDock.label}
            aria-label={`Toggle ${primaryDock.label}`}
            onClick={() => setBottomDock(bottomDockId ? null : primaryDock.id)}
          >
            <PanelBottom className="h-5 w-5" />
          </Button>
        ) : null}

        {rightPanels[0] ? (
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className={cn("h-10 w-10 shrink-0", rightPanelId === rightPanels[0].id && "bg-accent")}
            title={rightPanels[0].label}
            aria-label={`Toggle ${rightPanels[0].label}`}
            onClick={() => setRightPanel(rightPanelId ? null : (rightPanels[0]?.id ?? null))}
          >
            <PanelRight className="h-5 w-5" />
          </Button>
        ) : null}

        <Button
          type="button"
          variant="ghost"
          size="icon"
          className={cn("h-10 w-10 shrink-0", rightPanelId === "members" && "bg-accent")}
          title="Members"
          aria-label="Toggle Members"
          onClick={() => setRightPanel(rightPanelId === "members" ? null : "members")}
        >
          <UserRound className="h-5 w-5" />
        </Button>

        <Button
          type="button"
          variant="ghost"
          size="icon"
          className={cn("h-10 w-10 shrink-0", rightPanelId === "agent" && "bg-accent")}
          title="Agent settings"
          aria-label="Toggle Agent Config"
          onClick={() => setRightPanel(rightPanelId === "agent" ? null : "agent")}
        >
          <Settings className="h-5 w-5" />
        </Button>
      </div>
    </header>
  );
}
