import { lazy, type MutableRefObject, Suspense, useCallback, useMemo } from "react";
import type { TerminalSessionSummary } from "../schema.ts";
import type { createTerminalClient } from "./client.ts";
import type { TerminalPaneState } from "./splitPaneState.ts";
import { applyRunningResize, mergeTerminalSession } from "./state.ts";
import type { TerminalPaneControls } from "./TerminalPane.tsx";
import type { TerminalConnState } from "./wsClient.ts";

const LazyTerminalPane = lazy(() =>
  import("./TerminalPane.tsx").then((m) => ({ default: m.TerminalPane })),
);

export function TerminalPaneHost({
  pane,
  workspaceId,
  token,
  sessions,
  colsInput,
  rowsInput,
  compact,
  pendingCommands,
  client,
  paneControlsMapRef,
  onConnStateChange,
  onColsChange,
  onRowsChange,
  onSessionsChange,
  onError,
  onInitialCommandSent,
}: {
  pane: TerminalPaneState;
  workspaceId: string | undefined;
  token: string | null | undefined;
  sessions: TerminalSessionSummary[];
  colsInput: string;
  rowsInput: string;
  compact: boolean;
  pendingCommands: Record<string, string>;
  client: ReturnType<typeof createTerminalClient>;
  paneControlsMapRef: React.MutableRefObject<Record<string, TerminalPaneControls | null>>;
  onConnStateChange: (paneId: string, state: TerminalConnState) => void;
  onColsChange: (val: string) => void;
  onRowsChange: (val: string) => void;
  onSessionsChange: React.Dispatch<React.SetStateAction<TerminalSessionSummary[]>>;
  onError: (msg: string | null) => void;
  onInitialCommandSent: (sessionId: string) => void;
}) {
  const paneSession = sessions.find((s) => s.id === pane.activeSessionId) ?? null;
  const paneControlsRef = useMemo<MutableRefObject<TerminalPaneControls | null>>(
    () => ({
      get current() {
        return paneControlsMapRef.current[pane.id] ?? null;
      },
      set current(ctrl) {
        paneControlsMapRef.current[pane.id] = ctrl;
      },
    }),
    [paneControlsMapRef, pane.id],
  );
  const handleConnState = useCallback(
    (st: TerminalConnState) => onConnStateChange(pane.id, st),
    [onConnStateChange, pane.id],
  );
  if (!paneSession || !workspaceId || !token) {
    return (
      <div className="flex min-h-0 flex-1 items-center justify-center bg-background text-xs text-muted-foreground">
        Click &ldquo;+&rdquo; to start a shell in this workspace.
      </div>
    );
  }
  return (
    <Suspense
      fallback={
        <div className="flex min-h-0 flex-1 items-center justify-center bg-background text-xs text-muted-foreground">
          Loading terminal…
        </div>
      }
    >
      <LazyTerminalPane
        workspaceId={workspaceId}
        token={token}
        session={paneSession}
        colsInput={colsInput}
        rowsInput={rowsInput}
        compact={compact}
        hideToolbar
        controlsRef={paneControlsRef}
        onConnStateChange={handleConnState}
        initialCommand={pendingCommands[paneSession.id]}
        onColsChange={onColsChange}
        onRowsChange={onRowsChange}
        onSessionUpdate={(sess) =>
          onSessionsChange((prev) =>
            prev.map((s) => (s.id === sess.id ? mergeTerminalSession(s, sess) : s)),
          )
        }
        onResized={(cols, rows) =>
          onSessionsChange((prev) =>
            prev.map((s) => (s.id === paneSession.id ? applyRunningResize(s, cols, rows) : s)),
          )
        }
        onExit={(exitCode, err) =>
          onSessionsChange((prev) =>
            prev.map((s) =>
              s.id === paneSession.id
                ? { ...s, status: "exited", exitCode, ...(err ? { error: err } : {}) }
                : s,
            ),
          )
        }
        onError={onError}
        onHttpResize={(cols, rows) => {
          void client.workspaces[":workspaceId"].sessions[":sessionId"].resize
            .$post({
              param: { workspaceId, sessionId: paneSession.id },
              json: { cols, rows },
            })
            .then(async (res) => {
              if (!res.ok) return;
              const data = await res.json();
              onSessionsChange((prev) =>
                prev.map((s) =>
                  s.id === data.session.id
                    ? applyRunningResize(s, data.session.cols, data.session.rows)
                    : s,
                ),
              );
            });
        }}
        onInitialCommandSent={() => onInitialCommandSent(paneSession.id)}
      />
    </Suspense>
  );
}
