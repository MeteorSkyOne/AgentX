import { useState } from "react";
import type {
  McpAgentPolicySummary,
  McpPolicy,
  McpSetupCommands,
  McpToolOverviewItem,
} from "../schema.ts";

export interface McpPolicyPanelProps {
  tools: McpToolOverviewItem[];
  projectPolicy: McpPolicy;
  agents: McpAgentPolicySummary[];
  setup: McpSetupCommands;
  canManage: boolean;
  busy: boolean;
  onToggleProjectTool: (toolName: string, currentlyDisabled: boolean) => void;
  onSaveAgentPolicy: (agentId: string, policy: McpPolicy) => void;
}

export function McpPolicyPanel({
  tools,
  projectPolicy,
  agents,
  setup,
  canManage,
  busy,
  onToggleProjectTool,
  onSaveAgentPolicy,
}: McpPolicyPanelProps) {
  const [selectedAgentId, setSelectedAgentId] = useState<string>("");
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const disabledSet = new Set(projectPolicy.disabledTools ?? []);
  const selectedAgent = agents.find((a) => a.id === selectedAgentId) ?? null;
  const agentDisabledSet = new Set(selectedAgent?.mcpConfig?.disabledTools ?? []);

  const handleCopy = (key: string, text: string) => {
    void navigator.clipboard?.writeText(text).catch(() => undefined);
    setCopiedKey(key);
    setTimeout(() => {
      setCopiedKey((prev) => (prev === key ? null : prev));
    }, 1_500);
  };

  const handleToggleAgentTool = (toolName: string) => {
    if (!selectedAgent || !canManage) return;
    const current = selectedAgent.mcpConfig ?? {};
    const nextDisabled = new Set(current.disabledTools ?? []);
    if (nextDisabled.has(toolName)) {
      nextDisabled.delete(toolName);
    } else {
      nextDisabled.add(toolName);
    }
    onSaveAgentPolicy(selectedAgent.id, {
      ...current,
      disabledTools: Array.from(nextDisabled).sort(),
    });
  };

  return (
    <div className="space-y-4">
      <section className="rounded border border-slate-700 bg-slate-900/60 p-4">
        <div className="mb-3 flex items-center justify-between gap-2">
          <div>
            <h3 className="text-sm font-semibold text-slate-100">
              MCP Tool Catalog ({tools.length})
            </h3>
            <p className="text-xs text-slate-400">
              {canManage
                ? "Toggle tools on or off for this project. Policies apply to both tools/list and tools/call."
                : "Read-only view of MCP tools available in this project."}
            </p>
          </div>
          {!canManage && (
            <span
              data-testid="mcp-readonly-badge"
              className="rounded border border-slate-600 bg-slate-800 px-2 py-0.5 text-xs text-slate-300"
            >
              Read-only
            </span>
          )}
        </div>

        {tools.length === 0 ? (
          <p className="text-xs text-slate-400">No MCP tools registered.</p>
        ) : (
          <div className="divide-y divide-slate-800">
            {tools.map((tool) => {
              const isProjectDisabled = disabledSet.has(tool.name);
              return (
                <div
                  key={tool.name}
                  data-testid={`mcp-tool-row-${tool.name}`}
                  className="flex items-start justify-between gap-3 py-2.5"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <code className="text-xs font-semibold text-sky-300">{tool.name}</code>
                      <span className="rounded bg-slate-800 px-1.5 py-0.5 text-[11px] text-slate-300">
                        {tool.pluginId}
                      </span>
                      {tool.readOnly && (
                        <span className="rounded bg-emerald-950/70 px-1.5 py-0.5 text-[11px] text-emerald-300">
                          read-only
                        </span>
                      )}
                      {tool.requiredRole === "admin" && (
                        <span className="rounded bg-amber-950/70 px-1.5 py-0.5 text-[11px] text-amber-300">
                          admin
                        </span>
                      )}
                      {!tool.enabledInProject && (
                        <span
                          data-testid={`mcp-tool-status-${tool.name}`}
                          className="rounded bg-rose-950/70 px-1.5 py-0.5 text-[11px] text-rose-300"
                        >
                          Disabled
                        </span>
                      )}
                      {tool.enabledInProject && (
                        <span
                          data-testid={`mcp-tool-status-${tool.name}`}
                          className="rounded bg-emerald-950/70 px-1.5 py-0.5 text-[11px] text-emerald-300"
                        >
                          Enabled
                        </span>
                      )}
                    </div>
                    <p className="mt-1 text-xs text-slate-400">{tool.description}</p>
                  </div>
                  {canManage && (
                    <button
                      type="button"
                      disabled={busy}
                      data-testid={`mcp-tool-toggle-${tool.name}`}
                      onClick={() => onToggleProjectTool(tool.name, isProjectDisabled)}
                      className={`shrink-0 rounded px-2.5 py-1 text-xs font-medium ${
                        isProjectDisabled
                          ? "bg-emerald-700 text-white hover:bg-emerald-600"
                          : "bg-slate-700 text-slate-100 hover:bg-slate-600"
                      } disabled:opacity-50`}
                    >
                      {isProjectDisabled ? "Enable" : "Disable"}
                    </button>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </section>

      {canManage && agents.length > 0 && (
        <section className="rounded border border-slate-700 bg-slate-900/60 p-4">
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
            <div>
              <h3 className="text-sm font-semibold text-slate-100">Per-Agent MCP Policy</h3>
              <p className="text-xs text-slate-400">
                Agent rules intersect with project policy (never bypass project restrictions).
              </p>
            </div>
            <select
              aria-label="Select agent for MCP policy"
              data-testid="mcp-agent-select"
              value={selectedAgentId}
              onChange={(e) => setSelectedAgentId(e.target.value)}
              className="rounded border border-slate-700 bg-slate-950 px-2.5 py-1 text-xs text-slate-100"
            >
              <option value="">Select agent...</option>
              {agents.map((a) => (
                <option key={a.id} value={a.id}>
                  @{a.handle} ({a.name})
                </option>
              ))}
            </select>
          </div>
          {selectedAgent && (
            <div className="flex flex-wrap gap-2">
              {tools.map((tool) => {
                const blocked = agentDisabledSet.has(tool.name);
                return (
                  <button
                    key={tool.name}
                    type="button"
                    disabled={busy}
                    onClick={() => handleToggleAgentTool(tool.name)}
                    className={`rounded border px-2 py-1 text-xs ${
                      blocked
                        ? "border-rose-700 bg-rose-950/60 text-rose-200"
                        : "border-slate-700 bg-slate-800 text-slate-200"
                    }`}
                  >
                    {tool.name}: {blocked ? "blocked" : "allowed"}
                  </button>
                );
              })}
            </div>
          )}
        </section>
      )}

      <section className="rounded border border-slate-700 bg-slate-900/60 p-4">
        <h3 className="mb-2 text-sm font-semibold text-slate-100">CLI MCP Connection Commands</h3>
        <p className="mb-3 text-xs text-slate-400">
          Connect external coding agents directly to this project via stdio JSON-RPC 2.0.
        </p>
        <div className="space-y-2">
          {(
            [
              ["stdio", "Stdio Bridge", setup.command],
              ["claude", "Claude Code", setup.claudeCommand],
              ["codex", "Codex CLI", setup.codexCommand],
              ["pi", "Pi Agent", setup.piCommand],
              ["agy", "Antigravity CLI", setup.agyCommand],
            ] as const
          ).map(([key, label, cmd]) => (
            <div
              key={key}
              className="flex items-center justify-between gap-2 rounded border border-slate-800 bg-slate-950 px-3 py-2"
            >
              <div className="min-w-0 flex-1">
                <div className="text-[11px] font-medium text-slate-400">{label}</div>
                <code
                  data-testid={`mcp-setup-${key}`}
                  className="block truncate text-xs text-slate-200"
                >
                  {cmd}
                </code>
              </div>
              <button
                type="button"
                onClick={() => handleCopy(key, cmd)}
                className="shrink-0 rounded border border-slate-700 bg-slate-800 px-2 py-1 text-xs text-slate-200 hover:bg-slate-700"
              >
                {copiedKey === key ? "Copied" : "Copy"}
              </button>
            </div>
          ))}
        </div>
      </section>
    </div>
  );
}
