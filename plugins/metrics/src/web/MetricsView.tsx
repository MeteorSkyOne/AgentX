import { Button, Card, cn, Select } from "@agentx/web-core/ui";
import { BarChart3, RefreshCw } from "lucide-react";
import { providerLabel } from "./format.ts";
import { MetricsAgentCards } from "./MetricsAgentCards.tsx";
import { MetricsRunsTable } from "./MetricsRunsTable.tsx";
import { MetricsSummaryCards } from "./MetricsSummaryCards.tsx";
import { useMetricsData } from "./useMetricsData.ts";

export interface MetricsViewProps {
  token?: string | null;
  orgId?: string | null;
  projectId?: string | null;
}

export function MetricsView({ token, projectId }: MetricsViewProps) {
  const data = useMetricsData(token, projectId);

  if (!projectId) {
    return (
      <div
        data-testid="metrics-view"
        className="flex h-full flex-col items-center justify-center gap-3 bg-background p-6 text-sm text-muted-foreground"
      >
        <BarChart3 className="h-9 w-9 opacity-60" />
        <span>Select a project to inspect Agent run metrics.</span>
      </div>
    );
  }

  return (
    <div
      data-testid="metrics-view"
      className="flex h-full flex-col gap-4 overflow-y-auto bg-background p-4 text-foreground md:p-5"
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="font-display text-lg font-bold">Metrics</h2>
          <p className="text-xs text-muted-foreground">
            Token usage, TTFT, throughput (TPS), cache hit rate, and cost across agent runs.
          </p>
        </div>
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={data.refresh}
          disabled={data.loading}
        >
          <RefreshCw className={cn("h-3.5 w-3.5", data.loading && "animate-spin")} />
          {data.loading ? "Loading..." : "Refresh"}
        </Button>
      </div>

      <Card className="flex-row flex-wrap items-center gap-2.5 p-3">
        <div className="inline-flex rounded-xl border-2 border-border bg-muted/50 p-0.5">
          {(
            [
              ["project", "Project", false],
              ["channel", "Channel", data.channels.length === 0],
              ["conversation", "Thread", data.threads.length === 0],
            ] as const
          ).map(([id, label, disabled]) => (
            <Button
              key={id}
              type="button"
              variant={data.scope === id ? "secondary" : "ghost"}
              size="sm"
              disabled={disabled}
              className="h-7 rounded-lg px-2.5 text-xs"
              onClick={() => data.setScope(id)}
            >
              {label}
            </Button>
          ))}
        </div>

        {data.scope === "channel" && data.channels.length > 0 ? (
          <Select
            aria-label="Metrics channel"
            className="w-44"
            selectClassName="h-8 text-xs"
            value={data.selectedChannelId}
            onChange={(e) => data.setSelectedChannelId(e.target.value)}
          >
            {data.channels.map((ch) => (
              <option key={ch.id} value={ch.id}>
                {ch.type === "forum" ? `Forum: ${ch.name}` : `#${ch.name}`}
              </option>
            ))}
          </Select>
        ) : null}

        {data.scope === "conversation" && data.threads.length > 0 ? (
          <Select
            aria-label="Metrics thread"
            className="w-48"
            selectClassName="h-8 text-xs"
            value={data.selectedThreadId}
            onChange={(e) => data.setSelectedThreadId(e.target.value)}
          >
            {data.threads.map((thr) => (
              <option key={thr.id} value={thr.id}>
                {thr.title}
              </option>
            ))}
          </Select>
        ) : null}

        <div className="inline-flex rounded-xl border-2 border-border bg-muted/50 p-0.5">
          <Button
            type="button"
            variant={data.grouped ? "secondary" : "ghost"}
            size="sm"
            className="h-7 rounded-lg px-2.5 text-xs"
            onClick={() => data.setGroup("agent")}
          >
            By Agent
          </Button>
          <Button
            type="button"
            variant={!data.grouped ? "secondary" : "ghost"}
            size="sm"
            className="h-7 rounded-lg px-2.5 text-xs"
            onClick={() => data.setGroup("")}
          >
            All Runs
          </Button>
        </div>

        <Select
          aria-label="Metrics provider"
          className="w-40"
          selectClassName="h-8 text-xs"
          value={data.provider}
          onChange={(e) => data.setProvider(e.target.value)}
        >
          <option value="">All providers</option>
          {data.providerOptions.map((item) => (
            <option key={item} value={item}>
              {providerLabel(item)}
            </option>
          ))}
        </Select>

        <span className="ml-auto text-xs font-medium text-muted-foreground">
          {data.grouped ? `${data.rows.length} agents` : `${data.rows.length} runs`}
        </span>
      </Card>

      <MetricsSummaryCards overview={data.overview} />

      {data.errorMessage ? (
        <div
          role="alert"
          className="rounded-xl border-2 border-destructive/40 bg-destructive/10 px-3 py-2 text-xs font-semibold text-destructive"
        >
          {data.errorMessage}
        </div>
      ) : data.loading && data.rows.length === 0 ? (
        <Card className="items-center justify-center py-8 text-center text-sm text-muted-foreground">
          Loading metrics...
        </Card>
      ) : data.rows.length === 0 ? (
        <Card
          data-testid="metrics-empty"
          className="items-center justify-center gap-2 py-8 text-center text-sm text-muted-foreground"
        >
          <BarChart3 className="h-8 w-8 opacity-60" />
          <span>No metrics recorded yet for this scope.</span>
        </Card>
      ) : (
        <>
          {data.grouped ? <MetricsAgentCards rows={data.rows} /> : null}
          <MetricsRunsTable rows={data.rows} grouped={data.grouped} />
        </>
      )}
    </div>
  );
}
