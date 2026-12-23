import { subscribeWebAction } from "@agentx/web-core";
import {
  Button,
  cn,
  ResizableHandle,
  ResizablePanel,
  ResizablePanelGroup,
} from "@agentx/web-core/ui";
import { Plus } from "lucide-react";
import { type FormEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  DEFAULT_TERMINAL_COLS,
  DEFAULT_TERMINAL_ROWS,
  type TerminalSessionSummary,
} from "../schema.ts";
import { createTerminalClient } from "./client.ts";
import {
  assignSessionToPane,
  compactPanesAfterClose,
  createInitialTerminalPanes,
  LEFT_PANE_ID,
  PRIMARY_PANE_ID,
  RIGHT_PANE_ID,
  selectPaneSession,
  splitTerminalPanes,
  syncPanesWithSessions,
  type TerminalPaneState,
  type TerminalSplitSide,
} from "./splitPaneState.ts";
import {
  mergeTerminalSession,
  reconcileSessionList,
  terminalUiActions,
  useTerminalUiSnapshot,
} from "./state.ts";
import { TerminalMobileKeysBar } from "./TerminalMobileKeysBar.tsx";
import type { TerminalPaneControls } from "./TerminalPane.tsx";
import { TerminalPaneHost } from "./TerminalPaneHost.tsx";
import { TerminalRenameDialog } from "./TerminalRenameDialog.tsx";
import { TerminalTabsBar } from "./TerminalTabsBar.tsx";
import { TerminalToolbar } from "./TerminalToolbar.tsx";
import { observeTerminalViewport } from "./terminalViewport.ts";
import { useTerminalSplitDrag } from "./useTerminalSplitDrag.ts";
import type { TerminalConnState } from "./wsClient.ts";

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
  const [panes, setPanes] = useState<TerminalPaneState[]>(() => createInitialTerminalPanes());
  const [activePaneId, setActivePaneId] = useState(PRIMARY_PANE_ID);
  const [colsInput, setColsInput] = useState(String(DEFAULT_TERMINAL_COLS));
  const [rowsInput, setRowsInput] = useState(String(DEFAULT_TERMINAL_ROWS));
  const [connStateByPane, setConnStateByPane] = useState<Record<string, TerminalConnState>>({});
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [pendingCommands, setPendingCommands] = useState<Record<string, string>>({});
  const [renameTarget, setRenameTarget] = useState<TerminalSessionSummary | null>(null);
  const [renameTitle, setRenameTitle] = useState("");

  const createdIdsRef = useRef(new Set<string>());
  const closedIdsRef = useRef(new Set<string>());
  const projectSeqRef = useRef(0);
  const paneControlsMapRef = useRef<Record<string, TerminalPaneControls | null>>({});
  const sessionsRef = useRef(sessions);
  sessionsRef.current = sessions;
  const panesRef = useRef(panes);
  panesRef.current = panes;
  const { pendingOpen, pluginBridgeActive } = useTerminalUiSnapshot();

  const splitMode = panes.length > 1;
  const activePane = panes.find((p) => p.id === activePaneId) ?? panes[0];
  const activeSessionId = activePane?.activeSessionId ?? null;
  const activeSession = useMemo(
    () => sessions.find((s) => s.id === activeSessionId) ?? null,
    [sessions, activeSessionId],
  );
  const connState = connStateByPane[activePane?.id ?? PRIMARY_PANE_ID] ?? "connecting";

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
      const reconciled = reconcileSessionList(sessionsRef.current, data.sessions, created, closed);
      setSessions(reconciled);
      setPanes((curPanes) => syncPanesWithSessions(curPanes, reconciled));
    },
    [client],
  );

  useEffect(() => {
    const seq = ++projectSeqRef.current;
    createdIdsRef.current.clear();
    closedIdsRef.current.clear();
    setWorkspace(null);
    setSessions([]);
    setPanes(createInitialTerminalPanes());
    setActivePaneId(PRIMARY_PANE_ID);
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
    async (opts?: { title?: string; initialCommand?: string; targetPaneId?: string }) => {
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
      const destPaneId = opts?.targetPaneId ?? activePane?.id ?? PRIMARY_PANE_ID;
      setSessions((prev) =>
        prev.some((s) => s.id === data.session.id)
          ? prev.map((s) => (s.id === data.session.id ? mergeTerminalSession(s, data.session) : s))
          : [...prev, data.session],
      );
      setPanes((prev) => assignSessionToPane(prev, destPaneId, data.session.id));
      setActivePaneId(destPaneId);
    },
    [client, workspace, colsInput, rowsInput, activePane?.id],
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
      const nextPanes = compactPanesAfterClose(panesRef.current, nextSessions, sessionId);
      setSessions(nextSessions);
      setPanes(nextPanes);
      setActivePaneId((cur) =>
        nextPanes.some((p) => p.id === cur) ? cur : (nextPanes[0]?.id ?? PRIMARY_PANE_ID),
      );
    },
    [client, workspace, sessions],
  );

  const handleSplitSession = useCallback(
    (sessionId: string, side: TerminalSplitSide) => {
      const targetId = side === "left" ? LEFT_PANE_ID : RIGHT_PANE_ID;
      setPanes((prev) => splitTerminalPanes(prev, sessions, sessionId, side));
      setActivePaneId(targetId);
    },
    [sessions],
  );

  const handleSplitRight = useCallback(() => {
    if (!activeSession) return;
    if (sessions.length >= 2) {
      handleSplitSession(activeSession.id, "right");
      return;
    }
    void handleCreate({ targetPaneId: RIGHT_PANE_ID });
  }, [activeSession, sessions.length, handleSplitSession, handleCreate]);

  const { dropSide, splitDropzoneRef, suppressTabClickRef, startTabMouseDrag } =
    useTerminalSplitDrag(sessions.length, handleSplitSession);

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

  const handlePaneConnStateChange = useCallback((pid: string, st: TerminalConnState) => {
    setConnStateByPane((prev) => (prev[pid] === st ? prev : { ...prev, [pid]: st }));
  }, []);

  if (!projectId) {
    return (
      <div className="p-4 text-xs text-muted-foreground">
        Select a project to open a workspace shell.
      </div>
    );
  }

  const renderHost = (pane: TerminalPaneState) => (
    <TerminalPaneHost
      pane={pane}
      workspaceId={workspace?.id}
      token={token}
      sessions={sessions}
      colsInput={colsInput}
      rowsInput={rowsInput}
      compact={compact}
      pendingCommands={pendingCommands}
      client={client}
      paneControlsMapRef={paneControlsMapRef}
      onConnStateChange={handlePaneConnStateChange}
      onColsChange={setColsInput}
      onRowsChange={setRowsInput}
      onSessionsChange={setSessions}
      onError={setErrorMessage}
      onInitialCommandSent={(sid) =>
        setPendingCommands((prev) => {
          const next = { ...prev };
          delete next[sid];
          return next;
        })
      }
    />
  );

  return (
    <div
      ref={observeTerminalViewport}
      data-testid={compact ? "terminal-dock-body" : "terminal-view"}
      className="flex h-full min-h-0 flex-col bg-background"
    >
      <TerminalToolbar
        compact={compact}
        workspaceReady={Boolean(workspace)}
        splitMode={splitMode}
        sessions={sessions}
        activeSession={activeSession}
        activeSessionId={activeSessionId}
        connState={connState}
        colsInput={colsInput}
        rowsInput={rowsInput}
        errorMessage={errorMessage}
        onSelectSession={(id) => {
          if (suppressTabClickRef.current) return;
          setPanes((prev) => selectPaneSession(prev, activePane?.id ?? PRIMARY_PANE_ID, id));
        }}
        onCreateSession={() => void handleCreate()}
        onSplitRight={handleSplitRight}
        onRenameSession={(s) => {
          setRenameTarget(s);
          setRenameTitle(s.title);
        }}
        onCloseSession={(id) => void handleCloseSession(id)}
        onTabMouseDown={startTabMouseDrag}
        onSplitSession={handleSplitSession}
        onColsChange={setColsInput}
        onRowsChange={setRowsInput}
        onResize={() => {
          const cols = Number.parseInt(colsInput, 10);
          const rows = Number.parseInt(rowsInput, 10);
          if (!Number.isFinite(cols) || !Number.isFinite(rows)) return;
          paneControlsMapRef.current[activePane?.id ?? PRIMARY_PANE_ID]?.sendResize(cols, rows);
        }}
        onCtrlC={() => paneControlsMapRef.current[activePane?.id ?? PRIMARY_PANE_ID]?.sendCtrlC()}
        onCloseDock={onClose}
      />

      <div
        ref={splitDropzoneRef}
        data-testid="terminal-split-dropzone"
        className="relative flex min-h-0 flex-1 flex-col"
      >
        {splitMode ? (
          <ResizablePanelGroup direction="horizontal" className="h-full min-h-0">
            {panes.map((pane, idx) => {
              const paneSessions = pane.terminalIds
                .map((id) => sessions.find((s) => s.id === id))
                .filter((s): s is TerminalSessionSummary => Boolean(s));
              return (
                <div key={pane.id} className="contents">
                  {idx > 0 ? <ResizableHandle withHandle /> : null}
                  <ResizablePanel id={pane.id} order={idx + 1} defaultSize={50} minSize={25}>
                    <div
                      data-testid="terminal-pane-group"
                      className={cn(
                        "flex h-full min-h-0 flex-col",
                        activePaneId === pane.id && "ring-1 ring-inset ring-primary/30",
                      )}
                      onPointerDown={() => setActivePaneId(pane.id)}
                    >
                      <div className="flex h-8 shrink-0 items-center gap-1 border-b border-border bg-sidebar px-2">
                        <TerminalTabsBar
                          sessions={paneSessions}
                          activeSessionId={pane.activeSessionId}
                          compact={compact}
                          onSelect={(id) => {
                            if (suppressTabClickRef.current) return;
                            setActivePaneId(pane.id);
                            setPanes((prev) => selectPaneSession(prev, pane.id, id));
                          }}
                          onRename={(s) => {
                            setRenameTarget(s);
                            setRenameTitle(s.title);
                          }}
                          onClose={(id) => void handleCloseSession(id)}
                          onTabMouseDown={startTabMouseDrag}
                          onSplit={handleSplitSession}
                        />
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon-sm"
                          className="h-6 w-6 shrink-0"
                          title={`New terminal in ${pane.id}`}
                          aria-label={`New terminal in ${pane.id}`}
                          disabled={!workspace}
                          onClick={() => void handleCreate({ targetPaneId: pane.id })}
                        >
                          <Plus className="h-3 w-3" />
                        </Button>
                      </div>
                      {renderHost(pane)}
                    </div>
                  </ResizablePanel>
                </div>
              );
            })}
          </ResizablePanelGroup>
        ) : panes[0] ? (
          renderHost(panes[0])
        ) : null}

        {dropSide ? (
          <div
            data-testid={`terminal-drop-preview-${dropSide}`}
            className={cn(
              "pointer-events-none absolute inset-y-0 z-20 border-2 border-primary/70 bg-primary/10",
              dropSide === "left" ? "left-0 w-1/2" : "right-0 w-1/2",
            )}
          />
        ) : null}
      </div>

      {activeSession ? (
        <TerminalMobileKeysBar
          disabled={activeSession.status !== "running"}
          onSendInput={(data) =>
            paneControlsMapRef.current[activePane?.id ?? PRIMARY_PANE_ID]?.sendInput(data)
          }
        />
      ) : null}

      <TerminalRenameDialog
        open={renameTarget !== null}
        title={renameTitle}
        onTitleChange={setRenameTitle}
        onClose={() => setRenameTarget(null)}
        onSubmit={(e) => void handleRenameSubmit(e)}
      />
    </div>
  );
}
