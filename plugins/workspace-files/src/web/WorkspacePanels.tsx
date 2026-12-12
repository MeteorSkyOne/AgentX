import type {
  WorkspaceFileResponse,
  WorkspaceGitDiffResponse,
  WorkspaceGitHistoryResponse,
  WorkspaceGitStatusResponse,
  WorkspaceSearchResponse,
} from "../schema.ts";

export interface FileEditorPaneProps {
  selectedFile: WorkspaceFileResponse | null;
  loadingFilePath: string | null;
  draftContent: string;
  onDraftChange: (next: string) => void;
  onSave: () => void;
}

export function WorkspaceFileEditorPane({
  selectedFile,
  loadingFilePath,
  draftContent,
  onDraftChange,
  onSave,
}: FileEditorPaneProps) {
  return (
    <div
      style={{
        border: "1px solid #e5e7eb",
        borderRadius: 6,
        padding: 12,
        display: "flex",
        flexDirection: "column",
        gap: 8,
      }}
    >
      {selectedFile ? (
        <>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
            <strong data-testid="ws-selected-file-path">{selectedFile.path}</strong>
            {selectedFile.editable ? (
              <button type="button" onClick={onSave}>
                Save
              </button>
            ) : null}
          </div>
          {selectedFile.isBinary ? (
            <div data-testid="ws-file-readonly" style={{ color: "#6b7280" }}>
              Binary file ({selectedFile.size} bytes)
            </div>
          ) : !selectedFile.editable ? (
            <div style={{ display: "flex", flexDirection: "column", gap: 8, flex: 1 }}>
              <div data-testid="ws-file-readonly" style={{ color: "#6b7280" }}>
                {selectedFile.lineEnding === "mixed"
                  ? `Mixed line endings (CRLF/LF); file is read-only to preserve exact bytes (${selectedFile.size} bytes)`
                  : `Unsupported text encoding (not valid UTF-8); file is read-only (${selectedFile.size} bytes)`}
              </div>
              {selectedFile.lineEnding === "mixed" ? (
                <pre
                  style={{
                    margin: 0,
                    padding: 8,
                    background: "#f8fafc",
                    overflow: "auto",
                    fontSize: 12,
                    flex: 1,
                  }}
                >
                  {selectedFile.content}
                </pre>
              ) : null}
            </div>
          ) : (
            <textarea
              value={draftContent}
              onChange={(e) => onDraftChange(e.target.value)}
              style={{ flex: 1, fontFamily: "monospace", fontSize: 12, minHeight: 240 }}
            />
          )}
        </>
      ) : loadingFilePath ? (
        <div style={{ color: "#6b7280" }}>Loading {loadingFilePath}…</div>
      ) : (
        <div style={{ color: "#6b7280" }}>Select a file to inspect or edit.</div>
      )}
    </div>
  );
}

export interface SearchPanelProps {
  query: string;
  mode: "content" | "files";
  result: WorkspaceSearchResponse | null;
  onQueryChange: (value: string) => void;
  onModeChange: (value: "content" | "files") => void;
  onSubmit: () => void;
  onSelectResult: (path: string) => void;
}

export function WorkspaceSearchPanel({
  query,
  mode,
  result,
  onQueryChange,
  onModeChange,
  onSubmit,
  onSelectResult,
}: SearchPanelProps) {
  return (
    <div style={{ display: "grid", gap: 8 }}>
      <form
        style={{ display: "flex", gap: 8 }}
        onSubmit={(e) => {
          e.preventDefault();
          onSubmit();
        }}
      >
        <input
          value={query}
          onChange={(e) => onQueryChange(e.target.value)}
          placeholder="Search workspace…"
          style={{ flex: 1 }}
        />
        <select
          value={mode}
          onChange={(e) => onModeChange(e.target.value === "files" ? "files" : "content")}
        >
          <option value="content">Content</option>
          <option value="files">Files</option>
        </select>
        <button type="submit">Search</button>
      </form>
      {result ? (
        <div style={{ display: "grid", gap: 4, fontSize: 12 }}>
          {result.results.map((r) => (
            <button
              key={`${r.path}:${r.line ?? 0}:${r.column ?? 0}`}
              type="button"
              style={{ textAlign: "left" }}
              onClick={() => onSelectResult(r.path)}
            >
              <strong>{r.path}</strong>
              {r.line ? `:${r.line}` : ""} {r.preview ?? ""}
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}

export interface GitPanelProps {
  status: WorkspaceGitStatusResponse | null;
  history: WorkspaceGitHistoryResponse | null;
  diff: WorkspaceGitDiffResponse | null;
}

export function WorkspaceGitPanel({ status, history, diff }: GitPanelProps) {
  return (
    <div style={{ display: "grid", gap: 10, overflowY: "auto" }}>
      {status?.isGitRepo ? (
        <>
          <div style={{ fontSize: 13 }}>
            Branch: <strong>{status.branch || "(detached)"}</strong> · Staged:{" "}
            {status.staged.length} · Unstaged: {status.unstaged.length} · Untracked:{" "}
            {status.untracked.length}
          </div>
          {diff?.diff ? (
            <pre
              style={{
                margin: 0,
                padding: 8,
                background: "#f8fafc",
                overflowX: "auto",
                fontSize: 12,
              }}
            >
              {diff.diff}
            </pre>
          ) : (
            <div style={{ fontSize: 12, color: "#6b7280" }}>Working tree diff is clean.</div>
          )}
          {history?.commits.length ? (
            <div style={{ display: "grid", gap: 4, fontSize: 12 }}>
              {history.commits.map((c) => (
                <div key={c.hash}>
                  <code>{c.shortHash}</code> {c.subject} — {c.author}
                </div>
              ))}
            </div>
          ) : null}
        </>
      ) : (
        <div style={{ color: "#6b7280", fontSize: 13 }}>
          This workspace is not a Git repository.
        </div>
      )}
    </div>
  );
}
