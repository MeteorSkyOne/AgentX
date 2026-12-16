import type { Agent, Channel, Organization, Project, Thread, User } from "@agentx/protocol";
import { ChevronDown, ChevronRight, MessageSquare, Plus, Settings } from "lucide-react";
import { useEffect, useState } from "react";
import type { UiSlotEntry } from "../../stores/slotTypes.ts";
import { Avatar, AvatarFallback } from "../../ui/avatar.tsx";
import { Badge } from "../../ui/badge.tsx";
import { Button } from "../../ui/button.tsx";
import { cn } from "../../ui/cn.ts";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "../../ui/collapsible.tsx";
import { ScrollArea } from "../../ui/scroll-area.tsx";
import { Select } from "../../ui/select.tsx";
import { AgentsSidebar } from "../agents/AgentsSidebar.tsx";
import { ChannelList } from "./ChannelList.tsx";
import { getProjectAvatar, initials } from "./shellUtils.ts";
import { resolveSlotIcon } from "./slotIcons.tsx";

export interface SidebarProjectTreeProps {
  orgs?: Organization[];
  orgId?: string | null;
  user?: User | null;
  projects: Project[];
  activeProject: Project | undefined;
  channels: Channel[];
  activeChannel: Channel | undefined;
  threads: Thread[];
  agents: Agent[];
  boundAgentIds: Set<string>;
  unreadByChannel?: Record<string, number>;
  projectId: string | null;
  channelId: string | null;
  threadId: string | null;
  activeViewId: string;
  projectViews: UiSlotEntry[];
  badges: Record<string, number | string>;
  mobileMode?: boolean;
  onSelectOrg?: (orgId: string) => void;
  onSelectProject: (id: string) => void;
  onSelectChannel: (ch: Channel) => void;
  onSelectThread: (id: string) => void;
  onSetActiveView: (id: string) => void;
  onOpenProjectCreate: () => void;
  onOpenProjectEdit: () => void;
  onOpenChannelCreate: () => void;
  onOpenThreadCreate: () => void;
  onOpenAccountSettings?: () => void;
  onOpenAgents?: () => void;
  onInspectAgent?: (agentId: string) => void;
  onEditAgent?: (agent: Agent) => void;
  onCreateAgentModal?: () => void;
  onUpdateChannel: (
    channelId: string,
    patch: { name: string; settings?: { teamMaxBatches?: number; teamMaxRuns?: number } },
  ) => Promise<void>;
  onArchiveChannel: (channel: Channel) => Promise<void>;
  onAfterNavigate?: () => void;
}

function isSidebarHidden(entry: UiSlotEntry): boolean {
  return Boolean(entry.props && entry.props.sidebarHidden === true);
}

export function SidebarProjectTree(props: SidebarProjectTreeProps) {
  const {
    orgs,
    orgId,
    user,
    projects,
    activeProject,
    channels,
    activeChannel,
    threads,
    agents,
    boundAgentIds,
    projectId,
    channelId,
    threadId,
    activeViewId,
    projectViews,
    badges,
    mobileMode = false,
    onAfterNavigate,
  } = props;

  const visibleViews = projectViews.filter((v) => !isSidebarHidden(v));
  const channelTopViews = visibleViews.filter(
    (v) => v.group === "primary" && (v.order ?? 99) <= 10,
  );
  const primaryBelowChannelViews = visibleViews.filter(
    (v) => v.group === "primary" && (v.order ?? 99) > 10,
  );
  const extraToolViews = visibleViews.filter((v) => v.group !== "primary");
  const hasExternalToolView = extraToolViews.some((v) => !v.group);
  const hasActiveToolView = extraToolViews.some((v) => v.id === activeViewId);

  const [toolsOpen, setToolsOpen] = useState(hasExternalToolView || hasActiveToolView);

  useEffect(() => {
    if (hasExternalToolView || hasActiveToolView) {
      setToolsOpen(true);
    }
  }, [hasExternalToolView, hasActiveToolView]);

  const activeThreads = threads.filter((t) => !t.archivedAt);
  const displayName = user?.displayName ?? user?.username ?? "User";

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col bg-sidebar">
      {!mobileMode ? (
        <div className="flex h-12 shrink-0 items-center justify-between border-b-2 border-border px-4">
          <h2 className="truncate font-display text-base font-bold">
            {activeProject?.name ?? "No project"}
          </h2>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="h-8 w-8"
            title="Project settings"
            aria-label="Project settings"
            disabled={!activeProject}
            onClick={props.onOpenProjectEdit}
          >
            <ChevronDown className="h-4 w-4" />
          </Button>
        </div>
      ) : null}

      <ScrollArea className="min-h-0 flex-1">
        <div className={cn("min-w-0 max-w-full", mobileMode ? "space-y-5 px-3 py-4" : "px-2 py-3")}>
          {orgs && orgs.length > 1 && props.onSelectOrg ? (
            <section className="mb-3 space-y-1">
              <div className="px-1 text-xs font-semibold uppercase text-muted-foreground">
                Organization
              </div>
              <Select
                aria-label="Organization"
                value={orgId ?? ""}
                onChange={(e) => {
                  if (e.target.value) {
                    props.onSelectOrg?.(e.target.value);
                    onAfterNavigate?.();
                  }
                }}
                className="h-8 text-xs"
              >
                {orgs.map((org) => (
                  <option key={org.id} value={org.id}>
                    {org.name}
                  </option>
                ))}
              </Select>
            </section>
          ) : null}

          {mobileMode ? (
            <section aria-label="Projects" className="min-w-0 max-w-full space-y-1">
              <div className="px-1 text-xs font-semibold uppercase text-muted-foreground">
                Projects
              </div>
              {projects.map((item) => {
                const avatar = getProjectAvatar(item.id);
                const isSelected = item.id === projectId;
                return (
                  <button
                    key={item.id}
                    type="button"
                    className={cn(
                      "flex min-h-11 min-w-0 max-w-full w-full items-center gap-3 overflow-hidden rounded-md px-2 text-left text-sm transition-colors",
                      isSelected
                        ? "bg-accent text-accent-foreground"
                        : "text-muted-foreground hover:bg-accent/50 hover:text-foreground",
                    )}
                    aria-label={item.name}
                    onClick={() => {
                      props.onSelectProject(item.id);
                      onAfterNavigate?.();
                    }}
                  >
                    <span
                      className={cn(
                        "flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border-2 border-border text-xs font-bold",
                        avatar?.emoji
                          ? cn("text-white", avatar.color || "bg-primary")
                          : "bg-card text-foreground",
                      )}
                    >
                      {avatar?.emoji ? avatar.emoji : initials(item.name)}
                    </span>
                    <span className="block min-w-0 flex-1 truncate">{item.name}</span>
                  </button>
                );
              })}
              <button
                type="button"
                className="flex min-h-11 min-w-0 max-w-full w-full items-center gap-3 overflow-hidden rounded-md px-2 text-left text-sm text-muted-foreground hover:bg-accent hover:text-accent-foreground"
                title="Create project"
                aria-label="Create project"
                onClick={props.onOpenProjectCreate}
              >
                <Plus className="h-4 w-4 shrink-0" />
                <span className="min-w-0 truncate">Create project</span>
              </button>
            </section>
          ) : null}

          <ChannelList
            channels={channels}
            selectedChannelId={channelId}
            activeViewId={activeViewId}
            topSlotViews={channelTopViews}
            badges={badges}
            unreadByChannel={props.unreadByChannel}
            onSelect={(ch) => {
              props.onSelectChannel(ch);
              onAfterNavigate?.();
            }}
            onSelectSlotView={(viewId) => {
              props.onSetActiveView(viewId);
              onAfterNavigate?.();
            }}
            onCreate={props.onOpenChannelCreate}
            onUpdate={props.onUpdateChannel}
            onArchive={props.onArchiveChannel}
          />

          {primaryBelowChannelViews.map((view, index) => {
            const Icon = resolveSlotIcon(view.icon);
            const active = activeViewId === view.id;
            const badgeValue = view.badgeKey ? badges[view.badgeKey] : undefined;
            return (
              <button
                key={`${view.pluginId}:${view.id}`}
                type="button"
                disabled={!activeProject}
                className={cn(
                  index === 0 && "mt-2",
                  "flex min-h-10 w-full items-center gap-2 rounded-md px-2 text-left text-sm transition-colors",
                  active
                    ? "bg-accent text-accent-foreground"
                    : "text-muted-foreground hover:bg-accent/50 hover:text-foreground",
                )}
                onClick={() => {
                  props.onSetActiveView(view.id);
                  onAfterNavigate?.();
                }}
              >
                <Icon className="h-4 w-4 shrink-0" />
                <span className="min-w-0 flex-1 truncate">{view.label}</span>
                {badgeValue !== undefined ? (
                  <Badge variant="default" className="h-5 min-w-5 justify-center px-1 text-[10px]">
                    {badgeValue}
                  </Badge>
                ) : null}
              </button>
            );
          })}

          {activeChannel?.type === "forum" && activeThreads.length > 0 ? (
            <Collapsible key={activeChannel.id} defaultOpen className="mt-3 space-y-0.5">
              <div className="flex items-center justify-between px-1 py-0.5">
                <CollapsibleTrigger className="group flex min-h-9 flex-1 items-center gap-1 text-xs font-semibold uppercase text-muted-foreground hover:text-foreground md:min-h-6">
                  <ChevronRight className="h-3 w-3 group-aria-expanded:rotate-90" />
                  Posts
                </CollapsibleTrigger>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  className="h-6 w-6"
                  title="New post"
                  aria-label="New post"
                  onClick={props.onOpenThreadCreate}
                >
                  <Plus className="h-3.5 w-3.5" />
                </Button>
              </div>
              <CollapsibleContent className="space-y-0.5">
                {activeThreads.map((thr) => (
                  <button
                    key={thr.id}
                    type="button"
                    className={cn(
                      "flex min-h-8 w-full items-center gap-2 rounded-md px-2 py-1 text-left text-sm transition-colors",
                      activeViewId === "chat" && threadId === thr.id
                        ? "bg-accent text-accent-foreground"
                        : "text-muted-foreground hover:bg-accent/50 hover:text-foreground",
                    )}
                    onClick={() => {
                      props.onSelectThread(thr.id);
                      onAfterNavigate?.();
                    }}
                  >
                    <MessageSquare className="h-3.5 w-3.5 shrink-0" />
                    <span className="min-w-0 flex-1 truncate">{thr.title}</span>
                  </button>
                ))}
              </CollapsibleContent>
            </Collapsible>
          ) : null}

          <AgentsSidebar
            agents={agents}
            boundAgentIds={boundAgentIds}
            onInspectAgent={(id) => {
              props.onInspectAgent?.(id);
              onAfterNavigate?.();
            }}
            onEditAgent={props.onEditAgent}
            onCreateAgent={() => {
              props.onCreateAgentModal?.();
              onAfterNavigate?.();
            }}
            onManageAgents={() => {
              props.onOpenAgents?.();
              onAfterNavigate?.();
            }}
          />

          {extraToolViews.length > 0 ? (
            <Collapsible
              open={toolsOpen}
              onOpenChange={setToolsOpen}
              className="mt-4 min-w-0 max-w-full overflow-hidden"
            >
              <CollapsibleTrigger asChild>
                <button
                  type="button"
                  className="flex min-w-0 max-w-full w-full items-center gap-1 px-1 py-1 text-xs font-semibold uppercase text-muted-foreground hover:text-foreground"
                >
                  {toolsOpen ? (
                    <ChevronDown className="h-3 w-3" />
                  ) : (
                    <ChevronRight className="h-3 w-3" />
                  )}
                  <span>Tools</span>
                </button>
              </CollapsibleTrigger>
              <CollapsibleContent className="min-w-0 max-w-full space-y-0.5 overflow-hidden">
                {extraToolViews.map((view) => {
                  const Icon = resolveSlotIcon(view.icon);
                  const active = activeViewId === view.id;
                  const badgeValue = view.badgeKey ? badges[view.badgeKey] : undefined;
                  return (
                    <button
                      key={`${view.pluginId}:${view.id}`}
                      type="button"
                      className={cn(
                        "flex min-h-10 min-w-0 max-w-full w-full items-center gap-2 overflow-hidden rounded-md px-2 py-1.5 text-left text-sm transition-colors md:min-h-8",
                        active
                          ? "bg-accent text-accent-foreground"
                          : "text-muted-foreground hover:bg-accent/50 hover:text-foreground",
                      )}
                      onClick={() => {
                        props.onSetActiveView(view.id);
                        onAfterNavigate?.();
                      }}
                    >
                      <Icon className="h-4 w-4 shrink-0" />
                      <span className="min-w-0 flex-1 truncate">{view.label}</span>
                      {badgeValue !== undefined ? (
                        <Badge
                          variant="default"
                          className="h-5 min-w-5 justify-center px-1 text-[10px]"
                        >
                          {badgeValue}
                        </Badge>
                      ) : null}
                    </button>
                  );
                })}
              </CollapsibleContent>
            </Collapsible>
          ) : null}
        </div>
      </ScrollArea>

      {!mobileMode ? (
        <div className="flex shrink-0 items-center gap-2 border-t-2 border-border bg-sidebar p-2">
          <Avatar className="h-8 w-8 border-2 border-border">
            <AvatarFallback className="bg-primary text-xs font-bold text-primary-foreground">
              {initials(displayName)}
            </AvatarFallback>
          </Avatar>
          <div className="min-w-0 flex-1 truncate">
            <p className="truncate text-sm font-medium">{displayName}</p>
            <p className="text-xs text-muted-foreground">online</p>
          </div>
          {props.onOpenAccountSettings ? (
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="h-8 w-8"
              title="User settings"
              aria-label="Account settings"
              onClick={props.onOpenAccountSettings}
            >
              <Settings className="h-4 w-4" />
            </Button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
