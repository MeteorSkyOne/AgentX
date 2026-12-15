import {
  Button,
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
  cn,
} from "@agentx/web-core/ui";
import { Columns2, Pencil, SquareTerminal, Trash2, X } from "lucide-react";
import type { MouseEvent as ReactMouseEvent } from "react";
import type { TerminalSessionSummary } from "../schema.ts";

export interface TerminalTabsBarProps {
  sessions: TerminalSessionSummary[];
  activeSessionId: string | null;
  compact?: boolean;
  onSelect: (sessionId: string) => void;
  onRename?: (session: TerminalSessionSummary) => void;
  onClose: (sessionId: string) => void;
  onTabMouseDown?: (event: ReactMouseEvent<HTMLButtonElement>, sessionId: string) => void;
  onSplit?: (sessionId: string, side: "left" | "right") => void;
}

export function TerminalTabsBar({
  sessions,
  activeSessionId,
  onSelect,
  onRename,
  onClose,
  onTabMouseDown,
  onSplit,
}: TerminalTabsBarProps) {
  if (sessions.length === 0) return null;

  return (
    <div
      className="flex min-w-0 items-center gap-1 overflow-x-auto"
      style={{ scrollbarWidth: "none" }}
    >
      {sessions.map((s) => {
        const active = s.id === activeSessionId;
        const tabPill = (
          <div
            className={cn(
              "group inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md border px-2 text-xs transition-colors",
              active
                ? "border-border bg-background font-medium text-foreground"
                : "border-transparent text-muted-foreground hover:bg-accent/50 hover:text-foreground",
            )}
          >
            <button
              type="button"
              data-testid={`terminal-tab-${s.id}`}
              onClick={() => onSelect(s.id)}
              onDoubleClick={() => onRename?.(s)}
              onMouseDown={(e) => onTabMouseDown?.(e, s.id)}
              className="inline-flex max-w-40 items-center gap-1.5 truncate"
              title={`${s.title} (${s.status})`}
            >
              <SquareTerminal className="h-3.5 w-3.5 shrink-0" />
              <span className="truncate">{s.title}</span>
              {s.status === "exited" ? (
                <span className="shrink-0 rounded bg-muted px-1 text-[10px] text-muted-foreground">
                  exited
                </span>
              ) : null}
            </button>
            {onRename ? (
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                className="h-4 w-4 p-0 text-muted-foreground opacity-0 transition-opacity group-hover:opacity-100 hover:text-foreground focus-visible:opacity-100"
                title={`Rename ${s.title}`}
                aria-label={`Rename ${s.title}`}
                onClick={() => onRename(s)}
              >
                <Pencil className="h-3 w-3" />
              </Button>
            ) : null}
            <button
              type="button"
              title={`Close ${s.title}`}
              aria-label={`Close ${s.title}`}
              onClick={() => onClose(s.id)}
              className="inline-flex h-4 w-4 items-center justify-center rounded-sm text-muted-foreground hover:bg-accent hover:text-destructive"
            >
              <X className="h-3 w-3" />
            </button>
          </div>
        );

        return (
          <ContextMenu key={s.id}>
            <ContextMenuTrigger asChild>{tabPill}</ContextMenuTrigger>
            <ContextMenuContent>
              {onRename ? (
                <>
                  <ContextMenuItem onSelect={() => onRename(s)}>
                    <Pencil className="h-3.5 w-3.5" />
                    Rename terminal
                  </ContextMenuItem>
                  <ContextMenuSeparator />
                </>
              ) : null}
              {onSplit ? (
                <>
                  <ContextMenuItem onSelect={() => onSplit(s.id, "left")}>
                    <Columns2 className="h-3.5 w-3.5" />
                    Split left
                  </ContextMenuItem>
                  <ContextMenuItem onSelect={() => onSplit(s.id, "right")}>
                    <Columns2 className="h-3.5 w-3.5" />
                    Split right
                  </ContextMenuItem>
                  <ContextMenuSeparator />
                </>
              ) : null}
              <ContextMenuItem variant="destructive" onSelect={() => onClose(s.id)}>
                <Trash2 className="h-3.5 w-3.5" />
                Close terminal
              </ContextMenuItem>
            </ContextMenuContent>
          </ContextMenu>
        );
      })}
    </div>
  );
}
