import type { ConversationContextSession } from "@agentx/protocol";
import { RotateCcw } from "lucide-react";
import { Button } from "../../ui/button.tsx";
import { cn } from "../../ui/cn.ts";
import { formatTokenCount } from "../chat/messageMetrics.ts";

export interface MembersContextCardProps {
  sessions: ConversationContextSession[];
  clearing: boolean;
  onClearContext: () => void;
}

export function MembersContextCard({
  sessions,
  clearing,
  onClearContext,
}: MembersContextCardProps) {
  return (
    <section className="space-y-2 rounded-xl border-2 border-border bg-muted/30 p-2.5">
      <div className="flex items-center justify-between gap-2">
        <span className="text-[11px] font-bold tracking-wider text-muted-foreground uppercase">
          Context Usage
        </span>
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="h-7 px-2 text-xs"
          disabled={clearing}
          onClick={onClearContext}
        >
          <RotateCcw className="h-3 w-3" />
          Reset context (/clear)
        </Button>
      </div>
      {sessions.length === 0 ? (
        <p className="text-xs text-muted-foreground">No active context sessions</p>
      ) : (
        <div className="space-y-2">
          {sessions.map((sess) => {
            const used = sess.contextTokens ?? 0;
            const windowTokens = sess.contextWindow ?? 0;
            const pct =
              windowTokens > 0
                ? Math.min(100, Math.max(0, Math.round((used / windowTokens) * 100)))
                : 0;
            return (
              <div key={`${sess.agentId}:${sess.sessionId}`} className="space-y-1 text-xs">
                <div className="flex items-center justify-between gap-2">
                  <span className="truncate font-semibold">{sess.agentName}</span>
                  <span className="shrink-0 text-muted-foreground">
                    {windowTokens > 0
                      ? `${formatTokenCount(used)} / ${formatTokenCount(windowTokens)}`
                      : formatTokenCount(used)}
                  </span>
                </div>
                <div
                  className="h-1.5 overflow-hidden rounded-full bg-muted"
                  role="progressbar"
                  aria-label={`${sess.agentName} context usage`}
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={pct}
                >
                  <div
                    className={cn(
                      "h-full rounded-full transition-[width]",
                      pct >= 90 ? "bg-destructive" : pct >= 75 ? "bg-amber-500" : "bg-primary",
                    )}
                    style={{ width: `${pct}%` }}
                  />
                </div>
                <div className="flex items-center justify-between text-[11px] text-muted-foreground">
                  <span>{sess.model ?? sess.kind}</span>
                  <span>{windowTokens > 0 ? `${pct}%` : ""}</span>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
