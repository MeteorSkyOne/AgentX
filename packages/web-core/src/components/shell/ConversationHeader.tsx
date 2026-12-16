import type { Agent, Channel, Project, Thread } from "@agentx/protocol";
import {
  Activity,
  ArrowLeft,
  Bot,
  Hash,
  PanelBottom,
  PanelRight,
  Pencil,
  Rows3,
  Settings,
  Trash2,
  UserRound,
} from "lucide-react";
import { useState } from "react";
import type { WsConnectionStatus } from "../../api/wsClient.ts";
import { useAuthStore } from "../../stores/authStore.ts";
import { useLayoutStore } from "../../stores/layoutStore.ts";
import { useNavStore } from "../../stores/navStore.ts";
import { useSlotStore } from "../../stores/slotStore.ts";
import { selectRunsForConversation, useStreamStore } from "../../stores/streamStore.ts";
import { Button } from "../../ui/button.tsx";
import { cn } from "../../ui/cn.ts";
import { PostShareActions } from "./PostShareActions.tsx";
import { conversationSubtitle, conversationTitle, wsStatusBadgeInfo } from "./shellUtils.ts";
import { resolveSlotIcon } from "./slotIcons.tsx";
import { ThreadDialog } from "./ThreadDialog.tsx";

export interface ConversationHeaderProps {
  activeProject?: Project;
  activeChannel?: Channel;
  activeThread?: Thread;
  boundAgents: Agent[];
  wsStatus: WsConnectionStatus;
  onUpdateThread?: (
    threadId: string,
    patch: { title?: string; archived?: boolean },
  ) => Promise<unknown>;
  onArchiveThread?: (threadId: string) => Promise<void>;
}

function agentIconTone(kind: string): string {
  if (kind.startsWith("claude")) return "text-[var(--claude-color)]";
  if (kind.startsWith("codex")) return "text-[var(--codex-color)]";
  return "text-primary";
}

export function ConversationHeader({
  activeProject,
  activeChannel,
  activeThread,
  boundAgents,
  wsStatus,
  onUpdateThread,
  onArchiveThread,
}: ConversationHeaderProps) {
  const token = useAuthStore((s) => s.token);
  const orgId = useAuthStore((s) => s.orgId);
  const orgRole = useAuthStore((s) => s.orgRole);
  const projectId = useNavStore((s) => s.projectId);
  const channelId = useNavStore((s) => s.channelId);
  const threadId = useNavStore((s) => s.threadId);
  const activeViewId = useNavStore((s) => s.activeViewId);
  const selectThread = useNavStore((s) => s.selectThread);
  const setActiveView = useNavStore((s) => s.setActiveView);

  const rightPanelId = useLayoutStore((s) => s.rightPanelId);
  const bottomDockId = useLayoutStore((s) => s.bottomDockId);
  const setRightPanel = useLayoutStore((s) => s.setRightPanel);
  const setBottomDock = useLayoutStore((s) => s.setBottomDock);

  const projectViews = useSlotStore((s) => s.slots["nav.projectViews"]);
  const headerActions = useSlotStore((s) => s.slots["conversation.headerActions"]);
  const rightPanels = useSlotStore((s) => s.slots["conversation.rightPanels"]);
  const bottomDocks = useSlotStore((s) => s.slots["shell.bottomDocks"]);

  const convType = threadId ? "thread" : "channel";
  const convId = threadId ?? channelId;
  const activeRunCount = useStreamStore((s) =>
    convId ? selectRunsForConversation(s.runs, convType, convId).filter((r) => !r.error).length : 0,
  );

  const [threadEditOpen, setThreadEditOpen] = useState(false);

  const title = conversationTitle(activeChannel, activeThread, boundAgents);
  const subtitle = conversationSubtitle(activeChannel, activeThread, boundAgents.length);
  const wsInfo = wsStatusBadgeInfo(wsStatus);
  const primaryViews = projectViews.filter((v) => v.group === "primary");
  const headerActionIds = new Set(headerActions.map((entry) => entry.id));
  const headerActionPlugins = new Set(headerActions.map((entry) => entry.pluginId));
  const visibleBottomDocks = bottomDocks.filter(
    (dock) => !headerActionIds.has(dock.id) && !headerActionPlugins.has(dock.pluginId),
  );

  const activityLabel =
    wsStatus === "connected"
      ? activeRunCount > 0
        ? "working"
        : "ready"
      : wsInfo.label.toLowerCase();

  return (
    <>
      <header className="flex h-12 shrink-0 items-center gap-2 border-b-2 border-border bg-background px-4">
        <div className="flex min-w-0 items-center gap-2">
          {activeChannel?.type === "forum" && activeThread ? (
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="h-8 w-8"
              title="Back to posts"
              aria-label="Back to posts"
              onClick={() => selectThread(null)}
            >
              <ArrowLeft className="h-4 w-4" />
            </Button>
          ) : null}

          {activeChannel?.type === "forum" && !activeThread ? (
            <Rows3 className="h-5 w-5 shrink-0 text-muted-foreground" />
          ) : boundAgents.length === 1 && boundAgents[0] ? (
            <Bot className={cn("h-5 w-5 shrink-0", agentIconTone(boundAgents[0].kind))} />
          ) : (
            <Hash className="h-5 w-5 shrink-0 text-muted-foreground" />
          )}

          <div className="min-w-0">
            <h1 className="truncate font-display text-sm font-bold">{title}</h1>
            <p className="truncate text-xs font-semibold text-muted-foreground">{subtitle}</p>
          </div>
        </div>

        <div className="ml-auto flex shrink-0 items-center gap-2">
          {activeThread ? (
            <>
              <PostShareActions thread={activeThread} buttonClassName="h-8 w-8" />
              {onUpdateThread ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  className="h-8 w-8"
                  title="Edit post"
                  aria-label="Edit post"
                  onClick={() => setThreadEditOpen(true)}
                >
                  <Pencil className="h-4 w-4" />
                </Button>
              ) : null}
              {onArchiveThread ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  className="h-8 w-8 text-muted-foreground hover:text-destructive"
                  title="Archive post"
                  aria-label="Archive post"
                  onClick={() => void onArchiveThread(activeThread.id)}
                >
                  <Trash2 className="h-4 w-4" />
                </Button>
              ) : null}
            </>
          ) : null}

          {primaryViews.map((view) => {
            const Icon = resolveSlotIcon(view.icon);
            const isActive = activeViewId === view.id;
            return (
              <Button
                key={`${view.pluginId}:${view.id}`}
                type="button"
                variant="ghost"
                size="icon"
                className={cn("h-8 w-8", isActive && "bg-accent")}
                title={view.label}
                aria-label={view.label}
                aria-pressed={isActive}
                disabled={!projectId}
                onClick={() => setActiveView(isActive ? "chat" : view.id)}
              >
                <Icon className="h-4 w-4" />
              </Button>
            );
          })}

          {headerActions.map((entry) => {
            const ActionComp = entry.component;
            return (
              <ActionComp
                key={`${entry.pluginId}:${entry.id}`}
                token={token}
                orgId={orgId}
                orgRole={orgRole}
                projectId={projectId}
                workspaceId={activeProject?.workspaceId ?? null}
                hasWorkspace={Boolean(activeProject?.workspaceId)}
                channelId={channelId}
                threadId={threadId}
                {...(entry.props ?? {})}
              />
            );
          })}

          {visibleBottomDocks.map((dock) => {
            const isOpen = bottomDockId === dock.id;
            return (
              <Button
                key={`${dock.pluginId}:${dock.id}`}
                type="button"
                variant="ghost"
                size="icon"
                className={cn("h-8 w-8", isOpen && "bg-accent")}
                title={dock.label}
                aria-label={`Toggle ${dock.label}`}
                aria-pressed={isOpen}
                onClick={() => setBottomDock(isOpen ? null : dock.id)}
              >
                <PanelBottom className="h-4 w-4" />
              </Button>
            );
          })}

          {rightPanels.map((panel) => {
            const isOpen = rightPanelId === panel.id;
            return (
              <Button
                key={`${panel.pluginId}:${panel.id}`}
                type="button"
                variant="ghost"
                size="icon"
                className={cn("h-8 w-8", isOpen && "bg-accent")}
                title={panel.label}
                aria-label={`Toggle ${panel.label}`}
                aria-pressed={isOpen}
                onClick={() => setRightPanel(isOpen ? null : panel.id)}
              >
                <PanelRight className="h-4 w-4" />
              </Button>
            );
          })}

          <Button
            type="button"
            variant="ghost"
            size="icon"
            className={cn("h-8 w-8", rightPanelId === "members" && "bg-accent")}
            title="Members"
            aria-label="Toggle Members"
            aria-pressed={rightPanelId === "members"}
            onClick={() => setRightPanel(rightPanelId === "members" ? null : "members")}
          >
            <UserRound className="h-4 w-4" />
          </Button>

          <Button
            type="button"
            variant="ghost"
            size="icon"
            className={cn("h-8 w-8", rightPanelId === "agent" && "bg-accent")}
            title="Agent settings"
            aria-label="Toggle Agent Config"
            aria-pressed={rightPanelId === "agent"}
            onClick={() => setRightPanel(rightPanelId === "agent" ? null : "agent")}
          >
            <Settings className="h-4 w-4" />
          </Button>
        </div>
        <span
          role="status"
          data-testid="ws-status-badge"
          title={wsInfo.label}
          className={cn(
            "flex shrink-0 items-center gap-1 border-l border-border pl-2 text-xs text-muted-foreground",
            wsStatus === "disconnected" && "text-destructive",
            (wsStatus === "connecting" || wsStatus === "reconnecting") && "text-amber-500",
          )}
        >
          <Activity
            className={cn(
              "h-3.5 w-3.5",
              (activeRunCount > 0 || wsStatus === "reconnecting") && "animate-pulse text-primary",
            )}
          />
          <span>{activityLabel}</span>
        </span>
      </header>

      {activeThread && onUpdateThread ? (
        <ThreadDialog
          open={threadEditOpen}
          mode="edit"
          thread={activeThread}
          onOpenChange={setThreadEditOpen}
          onUpdate={async (id, patch) => {
            await onUpdateThread(id, patch);
          }}
        />
      ) : null}
    </>
  );
}
