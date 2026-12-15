import { Card } from "@agentx/web-core/ui";
import { Activity, Coins, Cpu, Timer } from "lucide-react";
import type { MetricsOverviewStats } from "./format.ts";
import { formatCost, formatInteger, formatMilliseconds } from "./format.ts";

export interface MetricsSummaryCardsProps {
  overview: MetricsOverviewStats;
}

export function MetricsSummaryCards({ overview }: MetricsSummaryCardsProps) {
  const cards = [
    {
      label: "Total Runs",
      value: formatInteger(overview.totalRuns),
      testId: "metrics-stat-total-runs",
      icon: Activity,
    },
    {
      label: "Total Tokens",
      value: formatInteger(overview.totalTokens),
      testId: "metrics-stat-total-tokens",
      icon: Cpu,
    },
    {
      label: "Avg TTFT",
      value: formatMilliseconds(overview.avgTtftMs),
      testId: "metrics-stat-avg-ttft",
      icon: Timer,
    },
    {
      label: "Total Cost",
      value: formatCost(overview.totalCostUsd),
      testId: "metrics-stat-total-cost",
      icon: Coins,
    },
  ] as const;

  return (
    <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
      {cards.map((item) => {
        const Icon = item.icon;
        return (
          <Card key={item.testId} data-testid={item.testId} className="gap-1.5 p-3.5">
            <div className="flex items-center justify-between text-xs font-semibold text-muted-foreground">
              <span>{item.label}</span>
              <Icon className="h-3.5 w-3.5 text-primary" />
            </div>
            <div className="font-display text-xl font-bold tracking-tight text-foreground">
              {item.value}
            </div>
          </Card>
        );
      })}
    </div>
  );
}
