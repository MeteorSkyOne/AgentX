import type { AgentRunMetric } from "../schema.ts";
import {
  formatCost,
  formatInteger,
  formatMilliseconds,
  formatPercent,
  formatTimestamp,
  formatTPS,
  providerLabel,
  scopeLabel,
  shortId,
} from "./format.ts";

export interface MetricsTableProps {
  rows: readonly AgentRunMetric[];
  grouped: boolean;
}

export function MetricsTable({ rows, grouped }: MetricsTableProps) {
  const headers = grouped
    ? [
        "Last Run",
        "Scope",
        "Agent",
        "Provider",
        "Model",
        "Runs",
        "Completed",
        "Failed",
        "Canceled",
        "Avg TTFT",
        "TPS",
        "Avg Duration",
        "Input",
        "Cached",
        "Cache Hit",
        "Output",
        "Reasoning",
        "Total",
        "Cost",
      ]
    : [
        "Started",
        "Scope",
        "Agent",
        "Provider",
        "Model",
        "Status",
        "TTFT",
        "TPS",
        "Duration",
        "Input",
        "Cached",
        "Cache Hit",
        "Output",
        "Reasoning",
        "Total",
        "Cost",
      ];

  return (
    <div style={{ overflowX: "auto", border: "1px solid #e5e7eb", borderRadius: 8 }}>
      <table
        data-testid="metrics-table"
        style={{
          width: "100%",
          borderCollapse: "collapse",
          fontSize: 12,
          textAlign: "left",
        }}
      >
        <thead>
          <tr style={{ background: "#f9fafb", borderBottom: "1px solid #e5e7eb" }}>
            {headers.map((header) => (
              <th
                key={header}
                style={{
                  padding: "8px 10px",
                  whiteSpace: "nowrap",
                  fontWeight: 600,
                  color: "#4b5563",
                }}
              >
                {header}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => {
            const key = grouped
              ? `${row.projectId}:${row.channelId}:${row.threadId}:${row.conversationId}:${row.agentId}:${row.provider}`
              : row.runId;
            return (
              <tr key={key} data-testid="metrics-row" style={{ borderBottom: "1px solid #f3f4f6" }}>
                <td style={{ padding: "8px 10px", whiteSpace: "nowrap" }}>
                  {formatTimestamp(row.startedAt)}
                </td>
                <td style={{ padding: "8px 10px", whiteSpace: "nowrap" }}>{scopeLabel(row)}</td>
                <td style={{ padding: "8px 10px", whiteSpace: "nowrap", fontWeight: 600 }}>
                  {row.agentName || shortId(row.agentId)}
                </td>
                <td style={{ padding: "8px 10px", whiteSpace: "nowrap" }}>
                  {providerLabel(row.provider)}
                </td>
                <td
                  style={{
                    padding: "8px 10px",
                    whiteSpace: "nowrap",
                    fontFamily: "monospace",
                    color: "#6b7280",
                  }}
                >
                  {row.model || "default"}
                </td>
                {grouped ? (
                  <>
                    <td style={{ padding: "8px 10px", whiteSpace: "nowrap" }}>
                      {formatInteger(row.runCount)}
                    </td>
                    <td style={{ padding: "8px 10px", whiteSpace: "nowrap", color: "#059669" }}>
                      {formatInteger(row.completedRuns)}
                    </td>
                    <td style={{ padding: "8px 10px", whiteSpace: "nowrap", color: "#dc2626" }}>
                      {formatInteger(row.failedRuns)}
                    </td>
                    <td style={{ padding: "8px 10px", whiteSpace: "nowrap", color: "#6b7280" }}>
                      {formatInteger(row.canceledRuns)}
                    </td>
                  </>
                ) : (
                  <td style={{ padding: "8px 10px", whiteSpace: "nowrap" }}>{row.status}</td>
                )}
                <td style={{ padding: "8px 10px", whiteSpace: "nowrap" }}>
                  {formatMilliseconds(row.ttftMs)}
                </td>
                <td style={{ padding: "8px 10px", whiteSpace: "nowrap" }}>{formatTPS(row.tps)}</td>
                <td style={{ padding: "8px 10px", whiteSpace: "nowrap" }}>
                  {formatMilliseconds(row.durationMs)}
                </td>
                <td style={{ padding: "8px 10px", whiteSpace: "nowrap" }}>
                  {formatInteger(row.inputTokens)}
                </td>
                <td style={{ padding: "8px 10px", whiteSpace: "nowrap" }}>
                  {formatInteger(row.cachedInputTokens ?? row.cacheReadInputTokens)}
                </td>
                <td style={{ padding: "8px 10px", whiteSpace: "nowrap" }}>
                  {formatPercent(row.cacheHitRate)}
                </td>
                <td style={{ padding: "8px 10px", whiteSpace: "nowrap" }}>
                  {formatInteger(row.outputTokens)}
                </td>
                <td style={{ padding: "8px 10px", whiteSpace: "nowrap" }}>
                  {formatInteger(row.reasoningOutputTokens)}
                </td>
                <td style={{ padding: "8px 10px", whiteSpace: "nowrap" }}>
                  {formatInteger(row.totalTokens)}
                </td>
                <td style={{ padding: "8px 10px", whiteSpace: "nowrap" }}>
                  {formatCost(row.totalCostUsd)}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
