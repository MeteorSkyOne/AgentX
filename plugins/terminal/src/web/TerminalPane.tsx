import type { RefObject } from "react";
import type { TerminalSessionSummary } from "../schema.ts";

export interface TerminalHeaderProps {
  workspace: { id: string; name: string; path: string } | null;
  errorMessage: string | null;
  sessions: TerminalSessionSummary[];
  activeSessionId: string | null;
  onCreate: () => void;
  onSelectSession: (sessionId: string) => void;
  onCloseSession: (sessionId: string) => void;
}

export function TerminalHeader({
  workspace,
  errorMessage,
  sessions,
  activeSessionId,
  onCreate,
  onSelectSession,
  onCloseSession,
}: TerminalHeaderProps) {
  return (
    <>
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
          <button type="button" onClick={onCreate} disabled={!workspace}>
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
              onClick={() => onSelectSession(s.id)}
              style={{ fontWeight: s.id === activeSessionId ? 700 : 400 }}
            >
              {s.title} ({s.status})
            </button>
            <button
              type="button"
              aria-label={`Close ${s.title}`}
              onClick={() => onCloseSession(s.id)}
            >
              ×
            </button>
          </div>
        ))}
      </div>
    </>
  );
}

export interface TerminalPaneProps {
  session: TerminalSessionSummary;
  connState: "connecting" | "connected" | "reconnecting" | "closed";
  colsInput: string;
  rowsInput: string;
  outputText: string;
  commandInput: string;
  outputRef: RefObject<HTMLPreElement | null>;
  onColsChange: (value: string) => void;
  onRowsChange: (value: string) => void;
  onResize: () => void;
  onCtrlC: () => void;
  onCommandChange: (value: string) => void;
  onCommandSubmit: () => void;
}

export function TerminalPane({
  session,
  connState,
  colsInput,
  rowsInput,
  outputText,
  commandInput,
  outputRef,
  onColsChange,
  onRowsChange,
  onResize,
  onCtrlC,
  onCommandChange,
  onCommandSubmit,
}: TerminalPaneProps) {
  const disabled = session.status !== "running";

  return (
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
          {session.status === "exited" ? `exited (${session.exitCode ?? "?"})` : connState}
        </span>
        <label>
          Cols:{" "}
          <input
            aria-label="Terminal cols"
            value={colsInput}
            onChange={(e) => onColsChange(e.target.value)}
            style={{ width: 52 }}
          />
        </label>
        <label>
          Rows:{" "}
          <input
            aria-label="Terminal rows"
            value={rowsInput}
            onChange={(e) => onRowsChange(e.target.value)}
            style={{ width: 52 }}
          />
        </label>
        <button type="button" onClick={onResize} disabled={disabled}>
          Resize
        </button>
        <button type="button" onClick={onCtrlC} disabled={disabled}>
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
          onCommandSubmit();
        }}
      >
        <input
          aria-label="Terminal command"
          value={commandInput}
          onChange={(e) => onCommandChange(e.target.value)}
          placeholder="Run shell command…"
          disabled={disabled}
          style={{ flex: 1, fontFamily: "monospace" }}
        />
        <button type="submit" disabled={disabled}>
          Send
        </button>
      </form>
    </>
  );
}
