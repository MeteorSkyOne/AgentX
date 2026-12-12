import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  DEFAULT_TERMINAL_COLS,
  DEFAULT_TERMINAL_ROWS,
  type TerminalSessionSummary,
} from "../schema.ts";
import { createTerminalClient } from "./client.ts";
import {
  clearCachedTerminalSession,
  enqueueTerminalInput,
  getCachedTerminalText,
  runTerminalStreamLoop,
  syncTerminalAuthScope,
} from "./stream.ts";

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
  const [commandInput, setCommandInput] = useState("");
  const [colsInput, setColsInput] = useState(String(DEFAULT_TERMINAL_COLS));
  const [rowsInput, setRowsInput] = useState(String(DEFAULT_TERMINAL_ROWS));
  const [connState, setConnState] = useState<
    "connecting" | "connected" | "reconnecting" | "closed"
  >("closed");
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const projectSeqRef = useRef(0);
  const outputRef = useRef<HTMLPreElement | null>(null);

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
      setSessions(data.sessions);
      setActiveSessionId((prev) => {
        if (prev && data.sessions.some((s) => s.id === prev)) return prev;
        const firstRunning = data.sessions.find((s) => s.status === "running");
        return firstRunning?.id ?? data.sessions[0]?.id ?? null;
      });
    },
    [client],
  );

  useEffect(() => {
    const seq = ++projectSeqRef.current;
    setWorkspace(null);
    setSessions([]);
    setActiveSessionId(null);
    setOutputText("");
    setErrorMessage(null);
    setConnState("closed");

    if (!token || !projectId) return;

    void (async () => {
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
        setSessions((prev) => prev.map((s) => (s.id === session.id ? session : s)));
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
          prev.map((s) => (s.id === activeSessionId ? { ...s, cols, rows } : s)),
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
    setSessions((prev) => [...prev, data.session]);
    setActiveSessionId(data.session.id);
  }, [client, workspace, colsInput, rowsInput]);

  const sendRawInput = useCallback(
    async (data: string, encoding: "utf8" | "base64" = "utf8") => {
      if (!workspace || !activeSessionId || !token) return;
      const expectedSeq = projectSeqRef.current;
      const wsId = workspace.id;
      const sid = activeSessionId;
      setErrorMessage(null);
      const res = await enqueueTerminalInput(token, sid, () =>
        client.workspaces[":workspaceId"].sessions[":sessionId"].input.$post({
          param: { workspaceId: wsId, sessionId: sid },
          json: { data, encoding },
        }),
      );
      if (projectSeqRef.current !== expectedSeq) return;
      if (!res.ok) {
        setErrorMessage(`Terminal input failed (${res.status})`);
      }
    },
    [client, token, workspace, activeSessionId],
  );

  const handleResize = useCallback(async () => {
    if (!workspace || !activeSessionId) return;
    const expectedSeq = projectSeqRef.current;
    const cols = Number.parseInt(colsInput, 10);
    const rows = Number.parseInt(rowsInput, 10);
    setErrorMessage(null);
    const res = await client.workspaces[":workspaceId"].sessions[":sessionId"].resize.$post({
      param: { workspaceId: workspace.id, sessionId: activeSessionId },
      json: { cols, rows },
    });
    if (projectSeqRef.current !== expectedSeq) return;
    if (!res.ok) {
      setErrorMessage(`Terminal resize failed (${res.status})`);
      return;
    }
    const data = await res.json();
    if (projectSeqRef.current !== expectedSeq) return;
    setSessions((prev) => prev.map((s) => (s.id === data.session.id ? data.session : s)));
  }, [client, workspace, activeSessionId, colsInput, rowsInput]);

  const handleCloseSession = useCallback(
    async (sessionId: string) => {
      if (!workspace) return;
      const expectedSeq = projectSeqRef.current;
      setErrorMessage(null);
      const res = await client.workspaces[":workspaceId"].sessions[":sessionId"].$delete({
        param: { workspaceId: workspace.id, sessionId },
      });
      if (projectSeqRef.current !== expectedSeq) return;
      if (!res.ok) {
        setErrorMessage(`Failed to close terminal (${res.status})`);
        return;
      }
      clearCachedTerminalSession(token, sessionId);
      setSessions((prev) => {
        const next = prev.filter((s) => s.id !== sessionId);
        setActiveSessionId((cur) => (cur === sessionId ? (next[0]?.id ?? null) : cur));
        return next;
      });
    },
    [client, token, workspace],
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
      <div
        style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}
      >
        <div>
          <h2 style={{ margin: 0, fontSize: 18 }}>Workspace Terminal</h2>
          <div style={{ fontSize: 12, color: "#6b7280" }}>
            {workspace ? `${workspace.name} — ${workspace.path}` : "Loading workspace…"}
          </div>
        </div>
        <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
          <button type="button" onClick={() => void handleCreate()} disabled={!workspace}>
            + New Terminal
          </button>
        </div>
      </div>

      {errorMessage ? (
        <div role="alert" style={{ color: "#b91c1c", fontSize: 13 }}>
          {errorMessage}
        </div>
      ) : null}

      <div style={{ display: "flex", gap: 6, flexWrap: "wrap", alignItems: "center" }}>
        {sessions.map((s) => (
          <div key={s.id} style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
            <button
              type="button"
              data-testid={`terminal-tab-${s.id}`}
              onClick={() => setActiveSessionId(s.id)}
              style={{ fontWeight: s.id === activeSessionId ? 700 : 400 }}
            >
              {s.title} ({s.status})
            </button>
            <button
              type="button"
              aria-label={`Close ${s.title}`}
              onClick={() => void handleCloseSession(s.id)}
            >
              ×
            </button>
          </div>
        ))}
      </div>

      {activeSession ? (
        <>
          <div
            style={{
              display: "flex",
              gap: 8,
              alignItems: "center",
              fontSize: 12,
              color: "#4b5563",
            }}
          >
            <span data-testid="terminal-status">
              {activeSession.status === "exited"
                ? `exited (${activeSession.exitCode ?? "?"})`
                : connState}
            </span>
            <label>
              Cols:{" "}
              <input
                aria-label="Terminal cols"
                value={colsInput}
                onChange={(e) => setColsInput(e.target.value)}
                style={{ width: 52 }}
              />
            </label>
            <label>
              Rows:{" "}
              <input
                aria-label="Terminal rows"
                value={rowsInput}
                onChange={(e) => setRowsInput(e.target.value)}
                style={{ width: 52 }}
              />
            </label>
            <button
              type="button"
              onClick={() => void handleResize()}
              disabled={activeSession.status !== "running"}
            >
              Resize
            </button>
            <button
              type="button"
              onClick={() => void sendRawInput(btoa("\x03"), "base64")}
              disabled={activeSession.status !== "running"}
            >
              Ctrl+C
            </button>
          </div>

          <pre
            ref={outputRef}
            data-testid="terminal-output"
            style={{
              flex: 1,
              margin: 0,
              padding: 12,
              background: "#0f172a",
              color: "#e2e8f0",
              fontFamily: "monospace",
              fontSize: 12,
              overflow: "auto",
              whiteSpace: "pre-wrap",
              wordBreak: "break-word",
              borderRadius: 6,
              minHeight: 220,
            }}
          >
            {outputText}
          </pre>

          <form
            style={{ display: "flex", gap: 8 }}
            onSubmit={(e) => {
              e.preventDefault();
              if (!commandInput) return;
              const cmd = `${commandInput}\n`;
              setCommandInput("");
              void sendRawInput(cmd, "utf8");
            }}
          >
            <input
              aria-label="Terminal command"
              value={commandInput}
              onChange={(e) => setCommandInput(e.target.value)}
              placeholder="Run shell command…"
              disabled={activeSession.status !== "running"}
              style={{ flex: 1, fontFamily: "monospace" }}
            />
            <button type="submit" disabled={activeSession.status !== "running"}>
              Send
            </button>
          </form>
        </>
      ) : (
        <div style={{ color: "#6b7280", fontSize: 13 }}>
          Click &ldquo;+ New Terminal&rdquo; to start a shell in this workspace.
        </div>
      )}
    </div>
  );
}
