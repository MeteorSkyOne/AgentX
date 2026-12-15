import { subscribeWebAction } from "@agentx/web-core";
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Input,
  Label,
} from "@agentx/web-core/ui";
import {
  type FormEvent,
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  DEFAULT_TERMINAL_COLS,
  DEFAULT_TERMINAL_ROWS,
  type TerminalSessionSummary,
} from "../schema.ts";
import { createTerminalClient } from "./client.ts";
import {
  applyRunningResize,
  mergeTerminalSession,
  reconcileSessionList,
  terminalUiActions,
  useTerminalUiSnapshot,
} from "./state.ts";
import type { TerminalPaneControls } from "./TerminalPane.tsx";
import { TerminalToolbar } from "./TerminalToolbar.tsx";
import type { TerminalConnState } from "./wsClient.ts";

const LazyTerminalPane = lazy(() =>
  import("./TerminalPane.tsx").then((m) => ({ default: m.TerminalPane })),
);

export interface TerminalViewProps {
  token?: string | null;
  orgId?: string | null;
  projectId?: string | null;
  compact?: boolean;
  onClose?: () => void;
}

const TERMINAL_API_BASE = "/api/plugins/terminal";

export function TerminalView({ token, projectId, compact = false, onClose }: TerminalViewProps) {
  const client = useMemo(() => createTerminalClient(TERMINAL_API_BASE, token), [token]);
  const [workspace, setWorkspace] = useState<{ id: string; name: string; path: string } | null>(
    null,
  );
  const [sessions, setSessions] = useState<TerminalSessionSummary[]>([]);
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null);
  const [colsInput, setColsInput] = useState(String(DEFAULT_TERMINAL_COLS));
  const [rowsInput, setRowsInput] = useState(String(DEFAULT_TERMINAL_ROWS));
  const [connState, setConnState] = useState<TerminalConnState>("connecting");
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [pendingCommands, setPendingCommands] = useState<Record<string, string>>({});
  const [renameTarget, setRenameTarget] = useState<TerminalSessionSummary | null>(null);
  const [renameTitle, setRenameTitle] = useState("");

  const createdIdsRef = useRef(new Set<string>());
  const closedIdsRef = useRef(new Set<string>());
  const projectSeqRef = useRef(0);
  const paneControlsRef = useRef<TerminalPaneControls | null>(null);
  const { pendingOpen, pluginBridgeActive } = useTerminalUiSnapshot();

  const activeSession = useMemo(
    () => sessions.find((s) => s.id === activeSessionId) ?? null,
    [sessions, activeSessionId],
  );

  const refreshSessions = useCallback(
    async (wsId: string, expectedSeq: number) => {
      const res = await client.workspaces[":workspaceId"].sessions.$get({
        param: { workspaceId: wsId },
      });
      if (projectSeqRef.current !== expectedSeq) return;
      if (!res.ok) {
        setErrorMessage(`Failed to load terminals (${res.status})`);
        return;
      }
      const data = await res.json();
      if (projectSeqRef.current !== expectedSeq) return;
      const created = createdIdsRef.current;
      const closed = closedIdsRef.current;
      setSessions((prev) => reconcileSessionList(prev, data.sessions, created, closed));
      setActiveSessionId((prev) => {
        if (
          prev &&
          !closed.has(prev) &&
          (created.has(prev) || data.sessions.some((s) => s.id === prev))
        ) {
          return prev;
        }
        const visible = data.sessions.filter((s) => !closed.has(s.id));
        return visible.find((s) => s.status === "running")?.id ?? visible[0]?.id ?? null;
      });
    },
    [client],
  );

  useEffect(() => {
    const seq = ++projectSeqRef.current;
    createdIdsRef.current.clear();
    closedIdsRef.current.clear();
    setWorkspace(null);
    setSessions([]);
    setActiveSessionId(null);
    setErrorMessage(null);
    if (!token || !projectId) return;
    void (async () => {
      const res = await client.projects[":projectId"].workspace.$get({ param: { projectId } });
      if (projectSeqRef.current !== seq) return;
      if (!res.ok) {
        setErrorMessage(`Failed to resolve workspace (${res.status})`);
        return;
      }
      const data = await res.json();
      if (projectSeqRef.current !== seq) return;
      setWorkspace(data.workspace);
      await refreshSessions(data.workspace.id, seq);
    })();
    return () => {
      projectSeqRef.current += 1;
    };
  }, [client, token, projectId, refreshSessions]);

  const handleCreate = useCallback(
    async (opts?: { title?: string; initialCommand?: string }) => {
      if (!workspace) return;
      const expectedSeq = projectSeqRef.current;
      setErrorMessage(null);
      const cols = Number.parseInt(colsInput, 10) || DEFAULT_TERMINAL_COLS;
      const rows = Number.parseInt(rowsInput, 10) || DEFAULT_TERMINAL_ROWS;
      const res = await client.workspaces[":workspaceId"].sessions.$post({
        param: { workspaceId: workspace.id },
        json: { cols, rows, ...(opts?.title ? { title: opts.title } : {}) },
      });
      if (projectSeqRef.current !== expectedSeq) return;
      if (!res.ok) {
        setErrorMessage(`Failed to create terminal (${res.status})`);
        return;
      }
      const data = await res.json();
      if (projectSeqRef.current !== expectedSeq) return;
      createdIdsRef.current.add(data.session.id);
      closedIdsRef.current.delete(data.session.id);
      if (opts?.initialCommand) {
        const cmd = opts.initialCommand;
        setPendingCommands((prev) => ({ ...prev, [data.session.id]: cmd }));
      }
      setSessions((prev) =>
        prev.some((s) => s.id === data.session.id)
          ? prev.map((s) => (s.id === data.session.id ? mergeTerminalSession(s, data.session) : s))
          : [...prev, data.session],
      );
      setActiveSessionId(data.session.id);
    },
    [client, workspace, colsInput, rowsInput],
  );

  useEffect(() => {
    if (pluginBridgeActive) return;
    const unsub = subscribeWebAction("terminal:open", (payload) =>
      terminalUiActions.requestOpen(payload),
    );
    return () => {
      void unsub();
    };
  }, [pluginBridgeActive]);

  useEffect(() => {
    if (!workspace || !pendingOpen) return;
    if (pendingOpen.workspaceId && pendingOpen.workspaceId !== workspace.id) return;
    terminalUiActions.clearPendingOpen();
    void handleCreate({ title: pendingOpen.title, initialCommand: pendingOpen.command });
  }, [workspace, pendingOpen, handleCreate]);

  const handleCloseSession = useCallback(
    async (sessionId: string) => {
      if (!workspace) return;
      setErrorMessage(null);
      const res = await client.workspaces[":workspaceId"].sessions[":sessionId"].$delete({
        param: { workspaceId: workspace.id, sessionId },
      });
      if (!res.ok) {
        setErrorMessage(`Failed to close terminal (${res.status})`);
        return;
      }
      closedIdsRef.current.add(sessionId);
      createdIdsRef.current.delete(sessionId);
      const nextSessions = sessions.filter((s) => s.id !== sessionId);
      setSessions(nextSessions);
      setActiveSessionId((cur) => (cur === sessionId ? (nextSessions[0]?.id ?? null) : cur));
    },
    [client, workspace, sessions],
  );

  const handleRenameSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!workspace || !renameTarget || !renameTitle.trim()) return;
    const res = await client.workspaces[":workspaceId"].sessions[":sessionId"].$patch({
      param: { workspaceId: workspace.id, sessionId: renameTarget.id },
      json: { title: renameTitle.trim() },
    });
    if (!res.ok) {
      setErrorMessage(`Failed to rename terminal (${res.status})`);
      return;
    }
    const data = await res.json();
    setSessions((prev) =>
      prev.map((s) => (s.id === data.session.id ? mergeTerminalSession(s, data.session) : s)),
    );
    setRenameTarget(null);
  };

  if (!projectId) {
    return (
      <div className="p-4 text-xs text-muted-foreground">
        Select a project to open a workspace shell.
      </div>
    );
  }

  return (
    <div
      data-testid={compact ? "terminal-dock-body" : "terminal-view"}
      className="flex h-full min-h-0 flex-col bg-background"
    >
      <TerminalToolbar
        compact={compact}
        workspaceReady={Boolean(workspace)}
        sessions={sessions}
        activeSession={activeSession}
        activeSessionId={activeSessionId}
        connState={connState}
        colsInput={colsInput}
        rowsInput={rowsInput}
        errorMessage={errorMessage}
        onSelectSession={setActiveSessionId}
        onCreateSession={() => void handleCreate()}
        onRenameSession={(s) => {
          setRenameTarget(s);
          setRenameTitle(s.title);
        }}
        onCloseSession={(id) => void handleCloseSession(id)}
        onColsChange={setColsInput}
        onRowsChange={setRowsInput}
        onResize={() => {
          const cols = Number.parseInt(colsInput, 10);
          const rows = Number.parseInt(rowsInput, 10);
          if (!Number.isFinite(cols) || !Number.isFinite(rows)) return;
          paneControlsRef.current?.sendResize(cols, rows);
        }}
        onCtrlC={() => paneControlsRef.current?.sendCtrlC()}
        onCloseDock={onClose}
      />

      {activeSession && workspace && token ? (
        <Suspense
          fallback={
            <div className="flex min-h-0 flex-1 items-center justify-center bg-background text-xs text-muted-foreground">
              Loading terminal…
            </div>
          }
        >
          <LazyTerminalPane
            workspaceId={workspace.id}
            token={token}
            session={activeSession}
            colsInput={colsInput}
            rowsInput={rowsInput}
            compact={compact}
            hideToolbar
            controlsRef={paneControlsRef}
            onConnStateChange={setConnState}
            initialCommand={pendingCommands[activeSession.id]}
            onColsChange={setColsInput}
            onRowsChange={setRowsInput}
            onSessionUpdate={(sess) =>
              setSessions((prev) =>
                prev.map((s) => (s.id === sess.id ? mergeTerminalSession(s, sess) : s)),
              )
            }
            onResized={(cols, rows) =>
              setSessions((prev) =>
                prev.map((s) =>
                  s.id === activeSession.id ? applyRunningResize(s, cols, rows) : s,
                ),
              )
            }
            onExit={(exitCode, err) =>
              setSessions((prev) =>
                prev.map((s) =>
                  s.id === activeSession.id
                    ? { ...s, status: "exited", exitCode, ...(err ? { error: err } : {}) }
                    : s,
                ),
              )
            }
            onError={setErrorMessage}
            onHttpResize={(cols, rows) => {
              void client.workspaces[":workspaceId"].sessions[":sessionId"].resize
                .$post({
                  param: { workspaceId: workspace.id, sessionId: activeSession.id },
                  json: { cols, rows },
                })
                .then(async (res) => {
                  if (!res.ok) return;
                  const data = await res.json();
                  setSessions((prev) =>
                    prev.map((s) =>
                      s.id === data.session.id
                        ? applyRunningResize(s, data.session.cols, data.session.rows)
                        : s,
                    ),
                  );
                });
            }}
            onInitialCommandSent={() =>
              setPendingCommands((prev) => {
                const next = { ...prev };
                delete next[activeSession.id];
                return next;
              })
            }
          />
        </Suspense>
      ) : (
        <div className="flex min-h-0 flex-1 items-center justify-center bg-background text-xs text-muted-foreground">
          Click &ldquo;+&rdquo; to start a shell in this workspace.
        </div>
      )}

      <Dialog open={renameTarget !== null} onOpenChange={(open) => !open && setRenameTarget(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Rename terminal</DialogTitle>
            <DialogDescription>Update the terminal tab label.</DialogDescription>
          </DialogHeader>
          <form onSubmit={(e) => void handleRenameSubmit(e)} className="grid gap-3">
            <div className="grid gap-1.5">
              <Label htmlFor="term-rename-input">Name</Label>
              <Input
                id="term-rename-input"
                value={renameTitle}
                onChange={(e) => setRenameTitle(e.target.value)}
                autoFocus
              />
            </div>
            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => setRenameTarget(null)}>
                Cancel
              </Button>
              <Button type="submit" disabled={!renameTitle.trim()}>
                Save
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </div>
  );
}
