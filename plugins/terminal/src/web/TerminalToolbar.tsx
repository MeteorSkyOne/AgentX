import { Button, cn, Input } from "@agentx/web-core/ui";
import { Columns2, Plus, SquareTerminal, X } from "lucide-react";
import type { MouseEvent as ReactMouseEvent } from "react";
import type { TerminalSessionSummary } from "../schema.ts";
import { TerminalTabsBar } from "./TerminalTabsBar.tsx";
import type { TerminalConnState } from "./wsClient.ts";

export interface TerminalToolbarProps {
  compact: boolean;
  workspaceReady: boolean;
  splitMode?: boolean;
  sessions: TerminalSessionSummary[];
  activeSession: TerminalSessionSummary | null;
  activeSessionId: string | null;
  connState: TerminalConnState;
  colsInput: string;
  rowsInput: string;
  errorMessage: string | null;
  onSelectSession: (id: string) => void;
  onCreateSession: () => void;
  onSplitRight?: () => void;
  onRenameSession?: (session: TerminalSessionSummary) => void;
  onCloseSession: (id: string) => void;
  onTabMouseDown?: (event: ReactMouseEvent<HTMLButtonElement>, sessionId: string) => void;
  onSplitSession?: (sessionId: string, side: "left" | "right") => void;
  onColsChange: (val: string) => void;
  onRowsChange: (val: string) => void;
  onResize: () => void;
  onCtrlC: () => void;
  onCloseDock?: () => void;
}

export function TerminalToolbar({
  compact,
  workspaceReady,
  splitMode = false,
  sessions,
  activeSession,
  activeSessionId,
  connState,
  colsInput,
  rowsInput,
  errorMessage,
  onSelectSession,
  onCreateSession,
  onSplitRight,
  onRenameSession,
  onCloseSession,
  onTabMouseDown,
  onSplitSession,
  onColsChange,
  onRowsChange,
  onResize,
  onCtrlC,
  onCloseDock,
}: TerminalToolbarProps) {
  const activeDisabled = activeSession?.status !== "running";
  const statusLabel = activeSession
    ? activeSession.status === "exited"
      ? `exited (${activeSession.exitCode ?? "?"})`
      : connState
    : null;

  return (
    <div
      className={cn(
        "flex shrink-0 items-center justify-between gap-1.5 border-b border-border bg-sidebar px-2",
        compact ? "h-9" : "h-10",
      )}
    >
      <div className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto">
        {splitMode ? (
          <div className="flex shrink-0 items-center gap-1.5 px-1 text-xs font-medium text-muted-foreground">
            <SquareTerminal className="h-3.5 w-3.5" />
            <span>Terminals</span>
          </div>
        ) : (
          <TerminalTabsBar
            sessions={sessions}
            activeSessionId={activeSessionId}
            compact={compact}
            onSelect={onSelectSession}
            onRename={onRenameSession}
            onClose={onCloseSession}
            onTabMouseDown={onTabMouseDown}
            onSplit={onSplitSession}
          />
        )}
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          className="h-7 w-7 shrink-0"
          title="New Terminal"
          aria-label="+ New Terminal"
          disabled={!workspaceReady}
          onClick={onCreateSession}
        >
          <Plus className="h-3.5 w-3.5" />
        </Button>
        {onSplitRight && !splitMode ? (
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            className="h-7 w-7 shrink-0"
            title="Split terminal"
            aria-label="Split terminal"
            disabled={!workspaceReady || !activeSession}
            onClick={onSplitRight}
          >
            <Columns2 className="h-3.5 w-3.5" />
          </Button>
        ) : null}
        {errorMessage ? (
          <span role="alert" className="truncate px-1 text-xs text-destructive">
            {errorMessage}
          </span>
        ) : null}
      </div>

      <div className="flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground">
        {statusLabel ? (
          <span
            data-testid="terminal-status"
            className={cn(
              "inline-flex items-center gap-1 rounded-full border border-border bg-background/60 px-2 py-0.5 font-mono text-[10px] font-semibold",
              activeSession?.status === "running" &&
                connState === "connected" &&
                "text-emerald-600 dark:text-emerald-400",
            )}
          >
            {statusLabel}
          </span>
        ) : null}

        {!compact && activeSession ? (
          <>
            <label htmlFor="terminal-cols-input" className="flex items-center gap-1 text-[11px]">
              <span className="hidden sm:inline">Cols</span>
              <Input
                id="terminal-cols-input"
                aria-label="Terminal cols"
                value={colsInput}
                onChange={(e) => onColsChange(e.target.value)}
                className="h-6 w-12 px-1.5 text-[11px]"
              />
            </label>
            <label htmlFor="terminal-rows-input" className="flex items-center gap-1 text-[11px]">
              <span className="hidden sm:inline">Rows</span>
              <Input
                id="terminal-rows-input"
                aria-label="Terminal rows"
                value={rowsInput}
                onChange={(e) => onRowsChange(e.target.value)}
                className="h-6 w-12 px-1.5 text-[11px]"
              />
            </label>
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="h-6 px-2 text-[11px]"
              disabled={activeDisabled}
              onClick={onResize}
            >
              Resize
            </Button>
          </>
        ) : null}

        {activeSession ? (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="h-6 px-2 text-[11px]"
            disabled={activeDisabled}
            onClick={onCtrlC}
          >
            Ctrl+C
          </Button>
        ) : null}

        {onCloseDock ? (
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            className="h-7 w-7 shrink-0"
            title="Close bottom dock"
            aria-label="Close bottom dock"
            onClick={onCloseDock}
          >
            <X className="h-3.5 w-3.5" />
          </Button>
        ) : null}
      </div>
    </div>
  );
}
