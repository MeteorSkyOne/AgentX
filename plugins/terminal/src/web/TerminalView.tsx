import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  DEFAULT_TERMINAL_COLS,
  DEFAULT_TERMINAL_ROWS,
  type TerminalSessionSummary,
} from "../schema.ts";
import { createTerminalClient } from "./client.ts";
import { applyRunningResize, mergeTerminalSession, reconcileSessionList } from "./state.ts";
import {
  clearCachedTerminalSession,
  enqueueTerminalInput,
  getCachedTerminalText,
  runTerminalStreamLoop,
  syncTerminalAuthScope,
} from "./stream.ts";
import { TerminalHeader, TerminalPane } from "./TerminalPane.tsx";

export interface TerminalViewProps {
  token?: string | null;
  orgId?: string | null;
  projectId?: string | null;
}

const TERMINAL_API_BASE = "/api/plugins/terminal";

export function TerminalView({ token, projectId }: TerminalViewProps) {
  syncTerminalAuthScope(token);
  const client = useMemo(() => createTerminalClient(TERMINAL_API_BASE, token), [token]);

  const [workspace, setWorkspace] = useState<{ id: string; name: string; path: string } | null>(
    null,
  );
  const [sessions, setSessions] = useState<TerminalSessionSummary[]>([]);
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null);
  const [outputText, setOutputText] = useState("");
  const [draftsBySession, setDraftsBySession] = useState<Record<string, string>>({});
  const [inputErrorsBySession, setInputErrorsBySession] = useState<Record<string, string>>({});
  const [colsInput, setColsInput] = useState(String(DEFAULT_TERMINAL_COLS));
  const [rowsInput, setRowsInput] = useState(String(DEFAULT_TERMINAL_ROWS));
  const [connState, setConnState] = useState<
    "connecting" | "connected" | "reconnecting" | "closed"
  >("closed");
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const projectSeqRef = useRef(0);
  const listReqSeqRef = useRef(0);
  const createdIdsRef = useRef(new Set<string>());
  const closedIdsRef = useRef(new Set<string>());
  const resizeReqSeqRef = useRef(new Map<string, number>());
  const outputRef = useRef<HTMLPreElement | null>(null);

  const activeSession = useMemo(
    () => sessions.find((s) => s.id === activeSessionId) ?? null,
    [sessions, activeSessionId],
  );
  const commandInput = activeSessionId ? (draftsBySession[activeSessionId] ?? "") : "";
  const displayedError =
    (activeSessionId ? inputErrorsBySession[activeSessionId] : undefined) ?? errorMessage;

  const clearSessionInputError = useCallback((sid: string) => {
    setInputErrorsBySession((prev) => {
      if (!(sid in prev)) return prev;
      const next = { ...prev };
      delete next[sid];
      return next;
    });
  }, []);

  const setSessionDraft = useCallback(
    (sid: string, value: string, clearError = true) => {
      setDraftsBySession((prev) => (prev[sid] === value ? prev : { ...prev, [sid]: value }));
      if (clearError) clearSessionInputError(sid);
    },
    [clearSessionInputError],
  );

  const refreshSessions = useCallback(
    async (wsId: string, expectedSeq: number) => {
      const listSeq = ++listReqSeqRef.current;
      try {
        const res = await client.workspaces[":workspaceId"].sessions.$get({
          param: { workspaceId: wsId },
        });
        if (projectSeqRef.current !== expectedSeq || listReqSeqRef.current !== listSeq) return;
        if (!res.ok) {
          setErrorMessage(`Failed to load terminals (${res.status})`);
          return;
        }
        const data = await res.json();
        if (projectSeqRef.current !== expectedSeq || listReqSeqRef.current !== listSeq) return;
        const createdIds = createdIdsRef.current;
        const closedIds = closedIdsRef.current;
        setSessions((prev) => reconcileSessionList(prev, data.sessions, createdIds, closedIds));
        setActiveSessionId((prev) => {
          if (
            prev &&
            !closedIds.has(prev) &&
            (createdIds.has(prev) || data.sessions.some((s) => s.id === prev))
          ) {
            return prev;
          }
          const visible = data.sessions.filter((s) => !closedIds.has(s.id));
          const firstRunning = visible.find((s) => s.status === "running");
          return firstRunning?.id ?? visible[0]?.id ?? null;
        });
      } catch (err) {
        if (projectSeqRef.current !== expectedSeq || listReqSeqRef.current !== listSeq) return;
        setErrorMessage(
          `Failed to load terminals (${err instanceof Error ? err.message : String(err)})`,
        );
      }
    },
    [client],
  );

  useEffect(() => {
    const seq = ++projectSeqRef.current;
    listReqSeqRef.current += 1;
    createdIdsRef.current.clear();
    closedIdsRef.current.clear();
    resizeReqSeqRef.current.clear();
    setWorkspace(null);
    setSessions([]);
    setActiveSessionId(null);
    setDraftsBySession({});
    setInputErrorsBySession({});
    setOutputText("");
    setErrorMessage(null);
    setConnState("closed");

    if (!token || !projectId) return;

    void (async () => {
      try {
        const res = await client.projects[":projectId"].workspace.$get({
          param: { projectId },
        });
        if (projectSeqRef.current !== seq) return;
        if (!res.ok) {
          setErrorMessage(`Failed to resolve workspace (${res.status})`);
          return;
        }
        const data = await res.json();
        if (projectSeqRef.current !== seq) return;
        setWorkspace(data.workspace);
        await refreshSessions(data.workspace.id, seq);
      } catch (err) {
        if (projectSeqRef.current !== seq) return;
        setErrorMessage(
          `Failed to resolve workspace (${err instanceof Error ? err.message : String(err)})`,
        );
      }
    })();

    return () => {
      projectSeqRef.current += 1;
    };
  }, [client, token, projectId, refreshSessions]);

  useEffect(() => {
    if (!token || !workspace || !activeSessionId) {
      setOutputText("");
      setConnState("closed");
      return;
    }
    const cached = getCachedTerminalText(token, activeSessionId);
    setOutputText(cached.text);
    setErrorMessage(null);

    const abortCtrl = new AbortController();
    void runTerminalStreamLoop({
      baseUrl: TERMINAL_API_BASE,
      token,
      workspaceId: workspace.id,
      sessionId: activeSessionId,
      signal: abortCtrl.signal,
      onReady: (session, _truncated, text) => {
        setSessions((prev) =>
          prev.map((s) => (s.id === session.id ? mergeTerminalSession(s, session) : s)),
        );
        setColsInput(String(session.cols));
        setRowsInput(String(session.rows));
        setOutputText(text);
      },
      onText: (text) => {
        setOutputText(text);
      },
      onResized: (cols, rows) => {
        setColsInput(String(cols));
        setRowsInput(String(rows));
        setSessions((prev) =>
          prev.map((s) => (s.id === activeSessionId ? applyRunningResize(s, cols, rows) : s)),
        );
      },
      onExit: (exitCode, err) => {
        setSessions((prev) =>
          prev.map((s) =>
            s.id === activeSessionId
              ? { ...s, status: "exited", exitCode, ...(err ? { error: err } : {}) }
              : s,
          ),
        );
      },
      onConnectionState: setConnState,
      onFatalError: setErrorMessage,
    });

    return () => {
      abortCtrl.abort();
    };
  }, [token, workspace, activeSessionId]);

  useEffect(() => {
    void outputText;
    const el = outputRef.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
    }
  }, [outputText]);

  const handleCreate = useCallback(async () => {
    if (!workspace) return;
    const expectedSeq = projectSeqRef.current;
    setErrorMessage(null);
    const cols = Number.parseInt(colsInput, 10) || DEFAULT_TERMINAL_COLS;
    const rows = Number.parseInt(rowsInput, 10) || DEFAULT_TERMINAL_ROWS;
    try {
      const res = await client.workspaces[":workspaceId"].sessions.$post({
        param: { workspaceId: workspace.id },
        json: { cols, rows },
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
      setSessions((prev) => {
        if (prev.some((s) => s.id === data.session.id)) {
          return prev.map((s) =>
            s.id === data.session.id ? mergeTerminalSession(s, data.session) : s,
          );
        }
        return [...prev, data.session];
      });
      setActiveSessionId(data.session.id);
    } catch (err) {
      if (projectSeqRef.current !== expectedSeq) return;
      setErrorMessage(
        `Failed to create terminal (${err instanceof Error ? err.message : String(err)})`,
      );
    }
  }, [client, workspace, colsInput, rowsInput]);

  const sendRawInput = useCallback(
    async (
      data: string,
      encoding: "utf8" | "base64" = "utf8",
      options?: { restoreDraft?: string },
    ) => {
      if (!workspace || !activeSessionId || !token) return;
      const expectedSeq = projectSeqRef.current;
      const wsId = workspace.id;
      const sid = activeSessionId;
      clearSessionInputError(sid);
      setErrorMessage(null);
      const restoreIfEmpty = () => {
        if (options?.restoreDraft === undefined) return;
        const draftToRestore = options.restoreDraft;
        setDraftsBySession((prev) => (prev[sid] ? prev : { ...prev, [sid]: draftToRestore }));
      };
      const reportInputError = (message: string) => {
        setInputErrorsBySession((prev) => ({ ...prev, [sid]: message }));
      };
      try {
        const res = await enqueueTerminalInput(token, sid, () =>
          client.workspaces[":workspaceId"].sessions[":sessionId"].input.$post({
            param: { workspaceId: wsId, sessionId: sid },
            json: { data, encoding },
          }),
        );
        if (projectSeqRef.current !== expectedSeq || closedIdsRef.current.has(sid)) return;
        if (!res.ok) {
          restoreIfEmpty();
          reportInputError(
            res.status >= 500 || res.status === 429
              ? `Terminal input failed (${res.status}). Delivery status is uncertain; command was not automatically resent.`
              : `Terminal input failed (${res.status})`,
          );
        }
      } catch (err) {
        if (projectSeqRef.current !== expectedSeq || closedIdsRef.current.has(sid)) return;
        restoreIfEmpty();
        const reason = err instanceof Error ? err.message : String(err);
        reportInputError(
          `Failed to deliver terminal command (${reason}). Delivery status is unknown; command was not automatically resent.`,
        );
      }
    },
    [client, token, workspace, activeSessionId, clearSessionInputError],
  );

  const handleResize = useCallback(async () => {
    if (!workspace || !activeSessionId) return;
    const expectedSeq = projectSeqRef.current;
    const sid = activeSessionId;
    const resizeSeq = (resizeReqSeqRef.current.get(sid) ?? 0) + 1;
    resizeReqSeqRef.current.set(sid, resizeSeq);
    const cols = Number.parseInt(colsInput, 10);
    const rows = Number.parseInt(rowsInput, 10);
    setErrorMessage(null);
    try {
      const res = await client.workspaces[":workspaceId"].sessions[":sessionId"].resize.$post({
        param: { workspaceId: workspace.id, sessionId: sid },
        json: { cols, rows },
      });
      if (projectSeqRef.current !== expectedSeq) return;
      if (!res.ok) {
        setErrorMessage(`Terminal resize failed (${res.status})`);
        return;
      }
      const data = await res.json();
      if (projectSeqRef.current !== expectedSeq || resizeReqSeqRef.current.get(sid) !== resizeSeq) {
        return;
      }
      // Only update dimensions if the session is still running; never regress SSE-confirmed exit state.
      setSessions((prev) =>
        prev.map((s) =>
          s.id === data.session.id
            ? applyRunningResize(s, data.session.cols, data.session.rows)
            : s,
        ),
      );
    } catch (err) {
      if (projectSeqRef.current !== expectedSeq) return;
      setErrorMessage(
        `Terminal resize failed (${err instanceof Error ? err.message : String(err)})`,
      );
    }
  }, [client, workspace, activeSessionId, colsInput, rowsInput]);

  const handleCloseSession = useCallback(
    async (sessionId: string) => {
      if (!workspace) return;
      const expectedSeq = projectSeqRef.current;
      setErrorMessage(null);
      try {
        const res = await client.workspaces[":workspaceId"].sessions[":sessionId"].$delete({
          param: { workspaceId: workspace.id, sessionId },
        });
        if (projectSeqRef.current !== expectedSeq) return;
        if (!res.ok) {
          setErrorMessage(`Failed to close terminal (${res.status})`);
          return;
        }
        closedIdsRef.current.add(sessionId);
        createdIdsRef.current.delete(sessionId);
        clearCachedTerminalSession(token, sessionId);
        clearSessionInputError(sessionId);
        setDraftsBySession((prev) => {
          if (!(sessionId in prev)) return prev;
          const next = { ...prev };
          delete next[sessionId];
          return next;
        });
        setSessions((prev) => {
          const next = prev.filter((s) => s.id !== sessionId);
          setActiveSessionId((cur) => (cur === sessionId ? (next[0]?.id ?? null) : cur));
          return next;
        });
      } catch (err) {
        if (projectSeqRef.current !== expectedSeq) return;
        setErrorMessage(
          `Failed to close terminal (${err instanceof Error ? err.message : String(err)})`,
        );
      }
    },
    [client, token, workspace, clearSessionInputError],
  );

  if (!projectId) {
    return (
      <div style={{ padding: 16, color: "#6b7280" }}>
        Select a project to open a workspace shell.
      </div>
    );
  }

  return (
    <div
      data-testid="terminal-view"
      style={{ display: "flex", flexDirection: "column", height: "100%", padding: 16, gap: 10 }}
    >
      <TerminalHeader
        workspace={workspace}
        errorMessage={displayedError}
        sessions={sessions}
        activeSessionId={activeSessionId}
        onCreate={() => void handleCreate()}
        onSelectSession={setActiveSessionId}
        onCloseSession={(id) => void handleCloseSession(id)}
      />

      {activeSession ? (
        <TerminalPane
          session={activeSession}
          connState={connState}
          colsInput={colsInput}
          rowsInput={rowsInput}
          outputText={outputText}
          commandInput={commandInput}
          outputRef={outputRef}
          onColsChange={setColsInput}
          onRowsChange={setRowsInput}
          onResize={() => void handleResize()}
          onCtrlC={() => void sendRawInput(btoa("\x03"), "base64")}
          onCommandChange={(val) => {
            if (activeSessionId) setSessionDraft(activeSessionId, val);
          }}
          onCommandSubmit={() => {
            if (!activeSessionId || !commandInput) return;
            const rawDraft = commandInput;
            setSessionDraft(activeSessionId, "");
            void sendRawInput(`${rawDraft}\n`, "utf8", { restoreDraft: rawDraft });
          }}
        />
      ) : (
        <div style={{ color: "#6b7280", fontSize: 13 }}>
          Click &ldquo;+ New Terminal&rdquo; to start a shell in this workspace.
        </div>
      )}
    </div>
  );
}
