import { Badge, Card } from "@agentx/web-core/ui";
import type { AgentRunMetric } from "../schema.ts";
import {
  formatCost,
  formatInteger,
  formatMilliseconds,
  formatTPS,
  providerLabel,
  scopeLabel,
  shortId,
} from "./format.ts";

export interface MetricsAgentCardsProps {
  rows: readonly AgentRunMetric[];
}

export function MetricsAgentCards({ rows }: MetricsAgentCardsProps) {
  if (rows.length === 0) return null;

  return (
    <div data-testid="metrics-agent-cards" className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
      {rows.map((row) => {
        const key = `${row.projectId}:${row.channelId}:${row.threadId}:${row.conversationId}:${row.agentId}:${row.provider}`;
        return (
          <Card
            key={key}
            data-testid={`metrics-agent-card-${row.agentId}`}
            className="gap-2.5 p-3.5"
          >
            <div className="flex items-start justify-between gap-2">
              <div className="min-w-0">
                <div className="truncate font-display text-sm font-bold text-foreground">
                  {row.agentName || shortId(row.agentId)}
                </div>
                <div className="truncate text-[11px] text-muted-foreground">
                  {scopeLabel(row)} · <span className="font-mono">{row.model || "default"}</span>
                </div>
              </div>
              <Badge variant="secondary" className="shrink-0 text-[10px]">
                {providerLabel(row.provider)}
              </Badge>
            </div>

            <div className="grid grid-cols-3 gap-2 rounded-lg border border-border/60 bg-muted/40 px-2.5 py-2 text-xs">
              <div>
                <div className="text-[10px] text-muted-foreground">TTFT</div>
                <div className="font-semibold text-foreground">
                  {formatMilliseconds(row.ttftMs)}
                </div>
              </div>
              <div>
                <div className="text-[10px] text-muted-foreground">TPS</div>
                <div className="font-semibold text-foreground">{formatTPS(row.tps)}</div>
              </div>
              <div>
                <div className="text-[10px] text-muted-foreground">Cost</div>
                <div className="font-semibold text-foreground">{formatCost(row.totalCostUsd)}</div>
              </div>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-muted-foreground">
              <span>
                Runs: <strong className="text-foreground">{formatInteger(row.runCount)}</strong> (
                <span className="text-emerald-600 dark:text-emerald-400">
                  {formatInteger(row.completedRuns)} ok
                </span>
                {(row.failedRuns ?? 0) > 0 ? (
                  <span className="text-destructive"> · {formatInteger(row.failedRuns)} err</span>
                ) : null}
                )
              </span>
              <span>
                Tokens:{" "}
                <strong className="text-foreground">{formatInteger(row.totalTokens)}</strong>
              </span>
            </div>
          </Card>
        );
      })}
    </div>
  );
}
