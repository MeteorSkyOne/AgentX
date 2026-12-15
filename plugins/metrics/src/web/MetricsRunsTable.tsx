import { Badge, Card, ScrollArea } from "@agentx/web-core/ui";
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

export interface MetricsRunsTableProps {
  rows: readonly AgentRunMetric[];
  grouped: boolean;
}

const GROUPED_HEADERS = [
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
] as const;

const RAW_HEADERS = [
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
] as const;

export function MetricsRunsTable({ rows, grouped }: MetricsRunsTableProps) {
  const headers = grouped ? GROUPED_HEADERS : RAW_HEADERS;

  return (
    <Card className="overflow-hidden p-0">
      <ScrollArea orientation="both" className="w-full">
        <div className="min-w-[1100px]">
          <table data-testid="metrics-table" className="w-full border-collapse text-left text-xs">
            <thead>
              <tr className="border-b-2 border-border bg-muted/60 text-muted-foreground">
                {headers.map((header) => (
                  <th
                    key={header}
                    className="px-3 py-2.5 font-display text-[11px] font-bold tracking-wide uppercase whitespace-nowrap"
                  >
                    {header}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-border/50">
              {rows.map((row) => {
                const key = grouped
                  ? `${row.projectId}:${row.channelId}:${row.threadId}:${row.conversationId}:${row.agentId}:${row.provider}`
                  : row.runId;
                return (
                  <tr
                    key={key}
                    data-testid="metrics-row"
                    className="transition-colors hover:bg-accent/25"
                  >
                    <td className="px-3 py-2 whitespace-nowrap text-muted-foreground">
                      {formatTimestamp(row.startedAt)}
                    </td>
                    <td className="px-3 py-2 whitespace-nowrap text-foreground">
                      {scopeLabel(row)}
                    </td>
                    <td className="px-3 py-2 font-semibold whitespace-nowrap text-foreground">
                      {row.agentName || shortId(row.agentId)}
                    </td>
                    <td className="px-3 py-2 whitespace-nowrap">
                      <Badge variant="outline" className="text-[10px]">
                        {providerLabel(row.provider)}
                      </Badge>
                    </td>
                    <td className="max-w-40 truncate px-3 py-2 font-mono text-[11px] text-muted-foreground">
                      {row.model || "default"}
                    </td>
                    {grouped ? (
                      <>
                        <td className="px-3 py-2 font-semibold whitespace-nowrap">
                          {formatInteger(row.runCount)}
                        </td>
                        <td className="px-3 py-2 font-semibold whitespace-nowrap text-emerald-600 dark:text-emerald-400">
                          {formatInteger(row.completedRuns)}
                        </td>
                        <td className="px-3 py-2 font-semibold whitespace-nowrap text-destructive">
                          {formatInteger(row.failedRuns)}
                        </td>
                        <td className="px-3 py-2 whitespace-nowrap text-muted-foreground">
                          {formatInteger(row.canceledRuns)}
                        </td>
                      </>
                    ) : (
                      <td className="px-3 py-2 whitespace-nowrap">
                        <Badge
                          variant={row.status === "failed" ? "destructive" : "secondary"}
                          className="text-[10px]"
                        >
                          {row.status}
                        </Badge>
                      </td>
                    )}
                    <td className="px-3 py-2 whitespace-nowrap">
                      {formatMilliseconds(row.ttftMs)}
                    </td>
                    <td className="px-3 py-2 whitespace-nowrap">{formatTPS(row.tps)}</td>
                    <td className="px-3 py-2 whitespace-nowrap">
                      {formatMilliseconds(row.durationMs)}
                    </td>
                    <td className="px-3 py-2 whitespace-nowrap">
                      {formatInteger(row.inputTokens)}
                    </td>
                    <td className="px-3 py-2 whitespace-nowrap">
                      {formatInteger(row.cachedInputTokens ?? row.cacheReadInputTokens)}
                    </td>
                    <td className="px-3 py-2 whitespace-nowrap">
                      {formatPercent(row.cacheHitRate)}
                    </td>
                    <td className="px-3 py-2 whitespace-nowrap">
                      {formatInteger(row.outputTokens)}
                    </td>
                    <td className="px-3 py-2 whitespace-nowrap">
                      {formatInteger(row.reasoningOutputTokens)}
                    </td>
                    <td className="px-3 py-2 font-semibold whitespace-nowrap">
                      {formatInteger(row.totalTokens)}
                    </td>
                    <td className="px-3 py-2 font-semibold whitespace-nowrap">
                      {formatCost(row.totalCostUsd)}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </ScrollArea>
    </Card>
  );
}
