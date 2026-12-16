import type { AgentProviderLimits, AgentProviderLimitWindow } from "@agentx/protocol";
import { RefreshCw } from "lucide-react";
import { Badge } from "../../ui/badge.tsx";
import { Button } from "../../ui/button.tsx";
import { cn } from "../../ui/cn.ts";

export interface AgentProviderLimitsViewProps {
  limits?: AgentProviderLimits;
  error?: unknown;
  isLoading: boolean;
  isFetching: boolean;
  onRefresh: () => unknown;
}

export function AgentProviderLimitsView({
  limits,
  error,
  isLoading,
  isFetching,
  onRefresh,
}: AgentProviderLimitsViewProps) {
  const status = error ? "error" : limits?.available ? "available" : "unavailable";
  const message = providerLimitMessage(limits, error, isLoading);

  return (
    <section
      className="rounded-xl border-2 border-border bg-muted/30 p-3"
      aria-label="Usage limits"
    >
      <div className="flex min-w-0 items-center justify-between gap-2">
        <div className="min-w-0">
          <div className="flex min-w-0 items-center gap-2">
            <span className="truncate text-xs font-bold tracking-wider text-muted-foreground uppercase">
              Usage limits
            </span>
            <Badge
              variant="outline"
              className={cn("shrink-0 text-[10px]", statusToneClass(status))}
            >
              {statusLabel(status)}
            </Badge>
            {limits?.plan ? (
              <Badge variant="secondary" className="shrink-0 text-[10px]">
                {limits.plan}
              </Badge>
            ) : null}
          </div>
        </div>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          className="h-7 w-7 shrink-0"
          title="Refresh usage limits"
          aria-label="Refresh usage limits"
          disabled={isFetching}
          onClick={() => void onRefresh()}
        >
          <RefreshCw className={cn("h-3.5 w-3.5", isFetching && "animate-spin")} />
        </Button>
      </div>

      {message ? (
        <p
          className={cn(
            "mt-2 text-xs",
            status === "error" ? "text-destructive" : "text-muted-foreground",
          )}
        >
          {message}
        </p>
      ) : null}

      {limits && Array.isArray(limits.windows) && limits.windows.length > 0 ? (
        <div className="mt-3 space-y-2.5">
          {limits.windows.map((win) => (
            <ProviderLimitWindowBar key={win.label} window={win} />
          ))}
        </div>
      ) : null}
    </section>
  );
}

function ProviderLimitWindowBar({ window }: { window: AgentProviderLimitWindow }) {
  const rawUsed =
    window.usedPercent ??
    (window.remainingPercent !== undefined ? 100 - window.remainingPercent : undefined);
  const percent = clampPercent(rawUsed);

  return (
    <div className="space-y-1">
      <div className="flex items-center justify-between gap-2 text-xs">
        <span className="truncate font-semibold" title={window.label}>
          {window.label}
        </span>
        <span className="shrink-0 text-muted-foreground">{formatPercentLabel(rawUsed)}</span>
      </div>
      <div
        className="h-2 overflow-hidden rounded-full bg-muted"
        role="progressbar"
        aria-label={`${window.label} usage`}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(percent)}
      >
        <div
          className={cn("h-full rounded-full transition-[width]", barColorClass(percent))}
          style={{ width: `${percent}%` }}
        />
      </div>
      <div className="flex items-center justify-between gap-2 text-[11px] text-muted-foreground">
        <span className="truncate">{formatProviderLimitReset(window.resetAt)}</span>
        {window.detail ? <span className="shrink-0">{window.detail}</span> : null}
      </div>
    </div>
  );
}

export function formatProviderLimitReset(resetAt?: number | null, nowMs = Date.now()): string {
  if (typeof resetAt !== "number" || !Number.isFinite(resetAt)) {
    return "reset time unavailable";
  }
  const diffMs = resetAt - nowMs;
  if (diffMs <= 0) return "reset time passed";
  const totalMinutes = Math.max(1, Math.round(diffMs / 60_000));
  if (totalMinutes < 60) return `resets in ${totalMinutes}m`;
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (hours < 24) {
    return minutes > 0 ? `resets in ${hours}h ${minutes}m` : `resets in ${hours}h`;
  }
  const days = Math.floor(hours / 24);
  const remHours = hours % 24;
  return remHours > 0 ? `resets in ${days}d ${remHours}h` : `resets in ${days}d`;
}

function formatPercentLabel(value?: number): string {
  if (typeof value !== "number" || Number.isNaN(value)) return "unknown";
  return `${Math.round(clampPercent(value))}%`;
}

function providerLimitMessage(
  limits: AgentProviderLimits | undefined,
  error: unknown,
  isLoading: boolean,
): string {
  if (isLoading) return "Loading usage limits...";
  if (error instanceof Error) return error.message;
  if (error) return "Usage limits failed to load.";
  if (!limits) return "";
  if (limits.error) return limits.error;
  if (limits.available && limits.windows.length > 0) return "";
  if (!limits.available) return "Usage limits are unavailable for this runtime.";
  return "";
}

function statusLabel(status: "available" | "unavailable" | "error"): string {
  if (status === "available") return "Live";
  if (status === "error") return "Error";
  return "Unavailable";
}

function statusToneClass(status: "available" | "unavailable" | "error"): string {
  if (status === "available") {
    return "border-emerald-500/40 text-emerald-600 dark:text-emerald-400";
  }
  if (status === "error") return "border-destructive/40 text-destructive";
  return "text-muted-foreground";
}

function barColorClass(percent: number): string {
  if (percent >= 95) return "bg-destructive";
  if (percent >= 80) return "bg-amber-500";
  return "bg-primary";
}

function clampPercent(value?: number): number {
  if (typeof value !== "number" || Number.isNaN(value)) return 0;
  return Math.max(0, Math.min(100, value));
}
