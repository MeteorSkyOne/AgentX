import type { Agent } from "@agentx/protocol";
import { AgentsSidebar } from "../agents/AgentsSidebar.tsx";

export interface SidebarAgentsSectionProps {
  agents: Agent[];
  boundAgentIds: ReadonlySet<string>;
  onOpenAgents?: () => void;
  onInspectAgent?: (agentId: string) => void;
  onEditAgent?: (agent: Agent) => void;
  onCreateAgentModal?: () => void;
}

export function SidebarAgentsSection({
  agents,
  boundAgentIds,
  onOpenAgents,
  onInspectAgent,
  onEditAgent,
  onCreateAgentModal,
}: SidebarAgentsSectionProps) {
  return (
    <AgentsSidebar
      agents={agents}
      boundAgentIds={boundAgentIds}
      onInspectAgent={(id) => onInspectAgent?.(id)}
      onEditAgent={onEditAgent}
      onCreateAgent={() => onCreateAgentModal?.()}
      onManageAgents={() => onOpenAgents?.()}
    />
  );
}
