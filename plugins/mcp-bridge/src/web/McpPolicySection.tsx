import { Badge, Button, Card, Select } from "@agentx/web-core/ui";
import { Shield, Wrench } from "lucide-react";
import { useState } from "react";
import type { McpAgentPolicySummary, McpPolicy, McpToolOverviewItem } from "../schema.ts";

export interface McpPolicySectionProps {
  tools: McpToolOverviewItem[];
  projectPolicy: McpPolicy;
  agents: McpAgentPolicySummary[];
  canManage: boolean;
  busy: boolean;
  onToggleProjectTool: (toolName: string, currentlyDisabled: boolean) => void;
  onToggleAgentTool: (agentId: string, toolName: string, currentlyBlocked: boolean) => void;
}

export function McpPolicySection({
  tools,
  projectPolicy,
  agents,
  canManage,
  busy,
  onToggleProjectTool,
  onToggleAgentTool,
}: McpPolicySectionProps) {
  const [selectedAgentId, setSelectedAgentId] = useState<string>("");

  const disabledSet = new Set(projectPolicy.disabledTools ?? []);
  const selectedAgent = agents.find((a) => a.id === selectedAgentId) ?? null;
  const agentDisabledSet = new Set(selectedAgent?.mcpConfig?.disabledTools ?? []);

  const handleToggleAgentTool = (toolName: string) => {
    if (!selectedAgent || !canManage) return;
    onToggleAgentTool(selectedAgent.id, toolName, agentDisabledSet.has(toolName));
  };

  return (
    <div className="grid gap-4">
      <Card className="p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-start gap-2">
            <Wrench className="mt-0.5 h-4 w-4 shrink-0 text-primary" />
            <div>
              <h3 className="font-display text-sm font-bold text-foreground">
                MCP Tool Catalog ({tools.length})
              </h3>
              <p className="text-xs text-muted-foreground">
                {canManage
                  ? "Toggle tools on or off for this project. Policies apply to both tools/list and tools/call."
                  : "Read-only view of MCP tools available in this project."}
              </p>
            </div>
          </div>
          {!canManage ? (
            <Badge variant="outline" data-testid="mcp-readonly-badge">
              Read-only
            </Badge>
          ) : null}
        </div>

        {tools.length === 0 ? (
          <p className="text-xs text-muted-foreground">No MCP tools registered.</p>
        ) : (
          <div className="divide-y divide-border/60">
            {tools.map((tool) => {
              const isProjectDisabled = disabledSet.has(tool.name);
              return (
                <div
                  key={tool.name}
                  data-testid={`mcp-tool-row-${tool.name}`}
                  className="flex items-start justify-between gap-3 py-2.5 first:pt-0 last:pb-0"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-xs font-semibold text-foreground">
                        {tool.name}
                      </code>
                      <Badge variant="outline" className="text-[10px]">
                        {tool.pluginId}
                      </Badge>
                      {tool.readOnly ? (
                        <Badge variant="secondary" className="text-[10px]">
                          read-only
                        </Badge>
                      ) : null}
                      {tool.requiredRole === "admin" ? (
                        <Badge
                          variant="outline"
                          className="text-[10px] text-amber-600 dark:text-amber-400"
                        >
                          admin
                        </Badge>
                      ) : null}
                      <Badge
                        variant={tool.enabledInProject ? "default" : "destructive"}
                        data-testid={`mcp-tool-status-${tool.name}`}
                        className="text-[10px]"
                      >
                        {tool.enabledInProject ? "Enabled" : "Disabled"}
                      </Badge>
                    </div>
                    <p className="mt-1 text-xs text-muted-foreground">{tool.description}</p>
                  </div>
                  {canManage ? (
                    <Button
                      type="button"
                      variant={isProjectDisabled ? "default" : "outline"}
                      size="sm"
                      disabled={busy}
                      data-testid={`mcp-tool-toggle-${tool.name}`}
                      onClick={() => onToggleProjectTool(tool.name, isProjectDisabled)}
                      className="shrink-0"
                    >
                      {isProjectDisabled ? "Enable" : "Disable"}
                    </Button>
                  ) : null}
                </div>
              );
            })}
          </div>
        )}
      </Card>

      {canManage && agents.length > 0 ? (
        <Card className="p-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-start gap-2">
              <Shield className="mt-0.5 h-4 w-4 shrink-0 text-primary" />
              <div>
                <h3 className="font-display text-sm font-bold text-foreground">
                  Per-Agent MCP Policy
                </h3>
                <p className="text-xs text-muted-foreground">
                  Agent rules intersect with project policy (never bypass project restrictions).
                </p>
              </div>
            </div>
            <Select
              aria-label="Select agent for MCP policy"
              data-testid="mcp-agent-select"
              className="w-52"
              selectClassName="h-8 text-xs"
              value={selectedAgentId}
              onChange={(e) => setSelectedAgentId(e.target.value)}
            >
              <option value="">Select agent...</option>
              {agents.map((a) => (
                <option key={a.id} value={a.id}>
                  @{a.handle} ({a.name})
                </option>
              ))}
            </Select>
          </div>

          {selectedAgent ? (
            <div className="flex flex-wrap gap-2">
              {tools.map((tool) => {
                const blocked = agentDisabledSet.has(tool.name);
                return (
                  <Button
                    key={tool.name}
                    type="button"
                    variant={blocked ? "destructive" : "outline"}
                    size="sm"
                    disabled={busy}
                    data-testid={`mcp-agent-tool-toggle-${tool.name}`}
                    onClick={() => handleToggleAgentTool(tool.name)}
                    className="h-7 text-xs"
                  >
                    {tool.name}: {blocked ? "blocked" : "allowed"}
                  </Button>
                );
              })}
            </div>
          ) : null}
        </Card>
      ) : null}
    </div>
  );
}
