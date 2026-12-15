import type { Agent } from "@agentx/protocol";
import { ChevronDown, ChevronRight, EyeOff, Plus, Settings } from "lucide-react";
import { useMemo, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { useStreamStore } from "../../stores/streamStore.ts";
import { cn } from "../../ui/cn.ts";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "../../ui/collapsible.tsx";
import { AgentAvatar } from "../AgentAvatar.tsx";

export interface AgentsSidebarProps {
  agents: Agent[];
  boundAgentIds: ReadonlySet<string>;
  contextLoading?: boolean;
  onInspectAgent: (agentId: string) => void;
  onEditAgent?: (agent: Agent) => void;
  onCreateAgent: () => void;
  onManageAgents: () => void;
}

export function AgentsSidebar({
  agents,
  boundAgentIds,
  contextLoading = false,
  onInspectAgent,
  onCreateAgent,
  onManageAgents,
}: AgentsSidebarProps) {
  const [open, setOpen] = useState(true);
  const [showDisabled, setShowDisabled] = useState(false);
  const runningByAgent = useStreamStore(
    useShallow((s) => {
      const active: Record<string, boolean> = {};
      for (const run of Object.values(s.runs)) {
        if (!run.error) {
          active[run.agentId] = true;
        }
      }
      return active;
    }),
  );

  const disabledCount = useMemo(() => agents.filter((ag) => !ag.flags.enabled).length, [agents]);

  const visibleAgents = useMemo(() => {
    const seen = new Set<string>();
    return agents.filter((ag) => {
      if (seen.has(ag.id)) return false;
      seen.add(ag.id);
      return showDisabled || ag.flags.enabled;
    });
  }, [agents, showDisabled]);

  return (
    <section aria-label="Agents" className="min-w-0 max-w-full overflow-hidden">
      <Collapsible
        open={open}
        onOpenChange={setOpen}
        className="mt-4 min-w-0 max-w-full overflow-hidden"
      >
        <div className="flex items-center justify-between gap-1">
          <CollapsibleTrigger asChild>
            <button
              type="button"
              aria-label="Toggle agents list"
              className="flex min-w-0 max-w-full w-full items-center gap-1 px-1 py-1 text-xs font-semibold uppercase text-muted-foreground hover:text-foreground"
            >
              {open ? <ChevronDown className="h-3 w-3" /> : <ChevronRight className="h-3 w-3" />}
              <span>Agents</span>
              {contextLoading ? (
                <span className="ml-1 h-1.5 w-1.5 animate-pulse rounded-full bg-yellow-500" />
              ) : null}
            </button>
          </CollapsibleTrigger>
          {disabledCount > 0 ? (
            <button
              type="button"
              aria-label="Show disabled agents"
              aria-pressed={showDisabled}
              title={showDisabled ? "Hide disabled agents" : "Show disabled agents"}
              onClick={() => setShowDisabled((v) => !v)}
              className={cn(
                "rounded p-1 text-muted-foreground transition-colors hover:bg-accent/50 hover:text-foreground",
                showDisabled && "bg-accent text-accent-foreground",
              )}
            >
              <EyeOff className="h-3 w-3" />
            </button>
          ) : null}
        </div>

        <CollapsibleContent className="min-w-0 max-w-full space-y-0.5 overflow-hidden">
          {visibleAgents.map((agent) => {
            const joined = boundAgentIds.has(agent.id);
            const isRunning = Boolean(runningByAgent[agent.id]);
            return (
              <button
                key={agent.id}
                type="button"
                aria-label={agent.name}
                onClick={() => onInspectAgent(agent.id)}
                className="group flex min-h-10 min-w-0 max-w-full w-full items-center gap-2 overflow-hidden rounded-md px-2 py-1.5 text-sm text-muted-foreground hover:bg-accent/50 hover:text-foreground md:min-h-0"
              >
                <div className="relative shrink-0">
                  <AgentAvatar agentID={agent.id} kind={agent.kind} size="sm" className="h-5 w-5" />
                  <div
                    className={cn(
                      "absolute -right-0.5 -bottom-0.5 h-2 w-2 rounded-full border border-card",
                      joined && agent.flags.enabled ? "bg-green-500" : "bg-gray-500",
                    )}
                  />
                </div>
                <span className="min-w-0 max-w-[calc(100svw-8rem)] truncate">{agent.name}</span>
                {isRunning ? (
                  <span
                    data-testid={`agent-running-${agent.id}`}
                    title="Running"
                    className="h-2 w-2 shrink-0 animate-pulse rounded-full bg-primary"
                  />
                ) : null}
                <Settings className="ml-auto h-3 w-3 shrink-0 opacity-0 group-hover:opacity-100" />
              </button>
            );
          })}

          {visibleAgents.length === 0 ? (
            <p className="px-2 py-1.5 text-xs text-muted-foreground">No agents</p>
          ) : null}

          <button
            type="button"
            className="flex min-h-10 min-w-0 max-w-full w-full items-center gap-2 overflow-hidden rounded-md px-2 py-1.5 text-sm text-muted-foreground hover:bg-accent hover:text-accent-foreground md:min-h-0"
            onClick={onCreateAgent}
          >
            <Plus className="h-4 w-4 shrink-0" />
            <span className="min-w-0 truncate">Create agent</span>
          </button>

          <button
            type="button"
            className="flex min-h-10 min-w-0 max-w-full w-full items-center gap-2 overflow-hidden rounded-md px-2 py-1.5 text-sm text-muted-foreground hover:bg-accent hover:text-accent-foreground md:min-h-0"
            onClick={onManageAgents}
          >
            <Settings className="h-4 w-4 shrink-0" />
            <span className="min-w-0 truncate">Manage agents</span>
          </button>
        </CollapsibleContent>
      </Collapsible>
    </section>
  );
}
