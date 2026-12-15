import type { McpSetupCommands } from "../schema.ts";
import { McpPolicySection, type McpPolicySectionProps } from "./McpPolicySection.tsx";
import { McpSetupSection } from "./McpSetupSection.tsx";

export interface McpPolicyPanelProps extends McpPolicySectionProps {
  setup: McpSetupCommands;
}

export function McpPolicyPanel({ setup, ...rest }: McpPolicyPanelProps) {
  return (
    <div className="grid gap-4">
      <McpPolicySection {...rest} />
      <McpSetupSection setup={setup} />
    </div>
  );
}
