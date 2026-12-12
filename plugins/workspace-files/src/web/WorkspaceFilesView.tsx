import { useCallback, useEffect, useMemo, useState } from "react";
import type {
  WorkspaceFileResponse,
  WorkspaceGitDiffResponse,
  WorkspaceGitHistoryResponse,
  WorkspaceGitStatusResponse,
  WorkspaceSearchResponse,
  WorkspaceTreeEntry,
} from "../schema.ts";
import { createWorkspaceFilesClient } from "./client.ts";

export interface WorkspaceFilesViewProps {
  token?: string | null;
  orgId?: string | null;
  projectId?: string | null;
}

type ActiveTab = "files" | "search" | "git";

export function WorkspaceFilesView({ token, projectId }: WorkspaceFilesViewProps) {
  const client = useMemo(
    () => createWorkspaceFilesClient("/api/plugins/workspace-files", token),
    [token],
  );
  const [workspace, setWorkspace] = useState<{ id: string; name: string; path: string } | null>(
    null,
  );
  const [tab, setTab] = useState<ActiveTab>("files");
  const [currentDir, setCurrentDir] = useState("");
  const [entries, setEntries] = useState<WorkspaceTreeEntry[]>([]);
  const [selectedFile, setSelectedFile] = useState<WorkspaceFileResponse | null>(null);
  const [draftContent, setDraftContent] = useState("");
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const [searchQuery, setSearchQuery] = useState("");
  const [searchMode, setSearchMode] = useState<"content" | "files">("content");
  const [searchResult, setSearchResult] = useState<WorkspaceSearchResponse | null>(null);

  const [gitStatus, setGitStatus] = useState<WorkspaceGitStatusResponse | null>(null);
  const [gitHistory, setGitHistory] = useState<WorkspaceGitHistoryResponse | null>(null);
  const [gitDiff, setGitDiff] = useState<WorkspaceGitDiffResponse | null>(null);

  const loadTree = useCallback(
    async (wsId: string, relDir: string) => {
      setErrorMessage(null);
      const res = await client.workspaces[":workspaceId"].tree.$get({
        param: { workspaceId: wsId },
        query: { path: relDir },
      });
      if (!res.ok) {
        setErrorMessage(`Failed to load directory (${res.status})`);
        return;
      }
      const data = await res.json();
      setCurrentDir(data.path);
      setEntries(data.entries);
    },
    [client],
  );

  const openFile = useCallback(
    async (wsId: string, relPath: string) => {
      setErrorMessage(null);
      setStatusMessage(null);
      const res = await client.workspaces[":workspaceId"].files.$get({
        param: { workspaceId: wsId },
        query: { path: relPath },
      });
      if (!res.ok) {
        setErrorMessage(`Failed to read file (${res.status})`);
        return;
      }
      const data = await res.json();
      setSelectedFile(data);
      setDraftContent(data.content);
    },
    [client],
  );

  const loadGit = useCallback(
    async (wsId: string) => {
      setErrorMessage(null);
      const [statusRes, histRes, diffRes] = await Promise.all([
        client.workspaces[":workspaceId"].git.status.$get({ param: { workspaceId: wsId } }),
        client.workspaces[":workspaceId"].git.history.$get({
          param: { workspaceId: wsId },
          query: { limit: "20" },
        }),
        client.workspaces[":workspaceId"].git.diff.$get({
          param: { workspaceId: wsId },
          query: {},
        }),
      ]);
      if (statusRes.ok) setGitStatus(await statusRes.json());
      if (histRes.ok) setGitHistory(await histRes.json());
      if (diffRes.ok) setGitDiff(await diffRes.json());
    },
    [client],
  );

  useEffect(() => {
    setWorkspace(null);
    setEntries([]);
    setSelectedFile(null);
    setSearchResult(null);
    setGitStatus(null);
    setGitHistory(null);
    setGitDiff(null);
    if (!token || !projectId) return;
    let cancelled = false;
    void (async () => {
      const res = await client.projects[":projectId"].workspace.$get({
        param: { projectId },
      });
      if (cancelled) return;
      if (!res.ok) {
        setErrorMessage(`Failed to resolve workspace (${res.status})`);
        return;
      }
      const data = await res.json();
      if (cancelled) return;
      setWorkspace(data.workspace);
      await loadTree(data.workspace.id, "");
    })();
    return () => {
      cancelled = true;
    };
  }, [client, token, projectId, loadTree]);

  if (!projectId) {
    return (
      <div style={{ padding: 16, color: "#6b7280" }}>
        Select a project to browse workspace files.
      </div>
    );
  }

  const parentDir = currentDir.includes("/")
    ? currentDir.slice(0, currentDir.lastIndexOf("/"))
    : "";

  return (
    <div
      data-testid="workspace-files-view"
      style={{ display: "flex", flexDirection: "column", height: "100%", padding: 16, gap: 12 }}
    >
      <div
        style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}
      >
        <div>
          <h2 style={{ margin: 0, fontSize: 18 }}>Workspace Files</h2>
          <div style={{ fontSize: 12, color: "#6b7280" }}>
            {workspace ? `${workspace.name} — ${workspace.path}` : "Loading workspace…"}
          </div>
        </div>
        <div style={{ display: "flex", gap: 6 }}>
          {(["files", "search", "git"] as const).map((nextTab) => (
            <button
              key={nextTab}
              type="button"
              onClick={() => {
                setTab(nextTab);
                if (nextTab === "git" && workspace) void loadGit(workspace.id);
              }}
              style={{ fontWeight: tab === nextTab ? 700 : 400 }}
            >
              {nextTab === "files" ? "Files" : nextTab === "search" ? "Search" : "Git"}
            </button>
          ))}
        </div>
      </div>

      {errorMessage ? (
        <div role="alert" style={{ color: "#b91c1c", fontSize: 13 }}>
          {errorMessage}
        </div>
      ) : null}
      {statusMessage ? <div style={{ color: "#15803d", fontSize: 13 }}>{statusMessage}</div> : null}

      {tab === "files" && workspace ? (
        <div
          style={{
            display: "grid",
            gridTemplateColumns: "280px 1fr",
            gap: 12,
            flex: 1,
            minHeight: 0,
          }}
        >
          <div
            style={{ border: "1px solid #e5e7eb", borderRadius: 6, padding: 8, overflowY: "auto" }}
          >
            <div style={{ fontSize: 12, color: "#4b5563", marginBottom: 8 }}>
              /{currentDir}
              {currentDir ? (
                <button
                  type="button"
                  style={{ marginLeft: 8 }}
                  onClick={() => void loadTree(workspace.id, parentDir)}
                >
                  Up
                </button>
              ) : null}
            </div>
            <div style={{ display: "grid", gap: 4 }}>
              {entries.map((entry) => (
                <button
                  key={entry.path}
                  type="button"
                  data-testid={`ws-entry-${entry.path}`}
                  style={{ textAlign: "left" }}
                  onClick={() => {
                    if (entry.type === "directory") {
                      void loadTree(workspace.id, entry.path);
                    } else if (entry.type === "file") {
                      void openFile(workspace.id, entry.path);
                    }
                  }}
                >
                  {entry.type === "directory"
                    ? "[DIR] "
                    : entry.type === "symlink"
                      ? "[LINK] "
                      : ""}
                  {entry.name}
                </button>
              ))}
            </div>
          </div>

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
                <div
                  style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}
                >
                  <strong>{selectedFile.path}</strong>
                  {!selectedFile.isBinary ? (
                    <button
                      type="button"
                      onClick={async () => {
                        const res = await client.workspaces[":workspaceId"].files.$put({
                          param: { workspaceId: workspace.id },
                          json: { path: selectedFile.path, content: draftContent },
                        });
                        if (res.ok) {
                          const updated = await res.json();
                          setSelectedFile(updated);
                          setStatusMessage(`Saved ${updated.path}`);
                        } else {
                          setErrorMessage(`Save failed (${res.status})`);
                        }
                      }}
                    >
                      Save
                    </button>
                  ) : null}
                </div>
                {selectedFile.isBinary ? (
                  <div style={{ color: "#6b7280" }}>Binary file ({selectedFile.size} bytes)</div>
                ) : (
                  <textarea
                    value={draftContent}
                    onChange={(e) => setDraftContent(e.target.value)}
                    style={{ flex: 1, fontFamily: "monospace", fontSize: 12, minHeight: 240 }}
                  />
                )}
              </>
            ) : (
              <div style={{ color: "#6b7280" }}>Select a file to inspect or edit.</div>
            )}
          </div>
        </div>
      ) : null}

      {tab === "search" && workspace ? (
        <div style={{ display: "grid", gap: 8 }}>
          <form
            style={{ display: "flex", gap: 8 }}
            onSubmit={async (e) => {
              e.preventDefault();
              if (!searchQuery.trim()) return;
              const res = await client.workspaces[":workspaceId"].search.$get({
                param: { workspaceId: workspace.id },
                query: { q: searchQuery, mode: searchMode },
              });
              if (res.ok) setSearchResult(await res.json());
              else setErrorMessage(`Search failed (${res.status})`);
            }}
          >
            <input
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search workspace…"
              style={{ flex: 1 }}
            />
            <select
              value={searchMode}
              onChange={(e) => setSearchMode(e.target.value === "files" ? "files" : "content")}
            >
              <option value="content">Content</option>
              <option value="files">Files</option>
            </select>
            <button type="submit">Search</button>
          </form>
          {searchResult ? (
            <div style={{ display: "grid", gap: 4, fontSize: 12 }}>
              {searchResult.results.map((r) => (
                <button
                  key={`${r.path}:${r.line ?? 0}:${r.column ?? 0}`}
                  type="button"
                  style={{ textAlign: "left" }}
                  onClick={() => {
                    setTab("files");
                    void openFile(workspace.id, r.path);
                  }}
                >
                  <strong>{r.path}</strong>
                  {r.line ? `:${r.line}` : ""} {r.preview ?? ""}
                </button>
              ))}
            </div>
          ) : null}
        </div>
      ) : null}

      {tab === "git" && workspace ? (
        <div style={{ display: "grid", gap: 10, overflowY: "auto" }}>
          {gitStatus?.isGitRepo ? (
            <>
              <div style={{ fontSize: 13 }}>
                Branch: <strong>{gitStatus.branch || "(detached)"}</strong> · Staged:{" "}
                {gitStatus.staged.length} · Unstaged: {gitStatus.unstaged.length} · Untracked:{" "}
                {gitStatus.untracked.length}
              </div>
              {gitDiff?.diff ? (
                <pre
                  style={{
                    margin: 0,
                    padding: 8,
                    background: "#f8fafc",
                    overflowX: "auto",
                    fontSize: 12,
                  }}
                >
                  {gitDiff.diff}
                </pre>
              ) : (
                <div style={{ fontSize: 12, color: "#6b7280" }}>Working tree diff is clean.</div>
              )}
              {gitHistory?.commits.length ? (
                <div style={{ display: "grid", gap: 4, fontSize: 12 }}>
                  {gitHistory.commits.map((c) => (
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
      ) : null}
    </div>
  );
}
