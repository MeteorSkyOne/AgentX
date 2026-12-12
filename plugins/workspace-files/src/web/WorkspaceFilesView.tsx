import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  WorkspaceFileResponse,
  WorkspaceGitDiffResponse,
  WorkspaceGitHistoryResponse,
  WorkspaceGitStatusResponse,
  WorkspaceSearchResponse,
  WorkspaceTreeEntry,
} from "../schema.ts";
import { createWorkspaceFilesClient } from "./client.ts";
import {
  WorkspaceFileEditorPane,
  WorkspaceGitPanel,
  WorkspaceSearchPanel,
} from "./WorkspacePanels.tsx";

export interface WorkspaceFilesViewProps {
  token?: string | null;
  orgId?: string | null;
  projectId?: string | null;
}

type ActiveTab = "files" | "search" | "git";

/**
 * Module-scoped per-(workspaceId, path) write queue so unmounting & remounting
 * WorkspaceFilesView (e.g. navigating to Chat and back to Files) preserves
 * strict write ordering for in-flight saves to the same file.
 */
const workspaceFileSaveQueues = new Map<string, Promise<void>>();

function enqueueFileWrite<T>(key: string, send: () => Promise<T>): Promise<T> {
  const prev = workspaceFileSaveQueues.get(key) ?? Promise.resolve();
  const result = prev.then(send);
  const tail = result.then(
    () => {},
    () => {},
  );
  workspaceFileSaveQueues.set(key, tail);
  return result.finally(() => {
    if (workspaceFileSaveQueues.get(key) === tail) {
      workspaceFileSaveQueues.delete(key);
    }
  });
}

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
  const [loadingFilePath, setLoadingFilePath] = useState<string | null>(null);
  const [draftContent, setDraftContent] = useState("");
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const activeSelectionRef = useRef<{ workspaceId: string; path: string; seq: number }>({
    workspaceId: "",
    path: "",
    seq: 0,
  });
  const editRevisionRef = useRef(0);
  const treeSeqRef = useRef(0);

  const [searchQuery, setSearchQuery] = useState("");
  const [searchMode, setSearchMode] = useState<"content" | "files">("content");
  const [searchResult, setSearchResult] = useState<WorkspaceSearchResponse | null>(null);

  const [gitStatus, setGitStatus] = useState<WorkspaceGitStatusResponse | null>(null);
  const [gitHistory, setGitHistory] = useState<WorkspaceGitHistoryResponse | null>(null);
  const [gitDiff, setGitDiff] = useState<WorkspaceGitDiffResponse | null>(null);

  const loadTree = useCallback(
    async (wsId: string, relDir: string) => {
      const reqSeq = ++treeSeqRef.current;
      setErrorMessage(null);
      const res = await client.workspaces[":workspaceId"].tree.$get({
        param: { workspaceId: wsId },
        query: { path: relDir },
      });
      if (treeSeqRef.current !== reqSeq) return;
      if (!res.ok) {
        setErrorMessage(`Failed to load directory (${res.status})`);
        return;
      }
      const data = await res.json();
      if (treeSeqRef.current !== reqSeq) return;
      setCurrentDir(data.path);
      setEntries(data.entries);
    },
    [client],
  );

  const openFile = useCallback(
    async (wsId: string, relPath: string) => {
      const reqSeq = activeSelectionRef.current.seq + 1;
      activeSelectionRef.current = { workspaceId: wsId, path: relPath, seq: reqSeq };
      editRevisionRef.current += 1;
      setLoadingFilePath(relPath);
      setSelectedFile(null);
      setDraftContent("");
      setErrorMessage(null);
      setStatusMessage(null);
      const res = await client.workspaces[":workspaceId"].files.$get({
        param: { workspaceId: wsId },
        query: { path: relPath },
      });
      const isCurrent = () => {
        const cur = activeSelectionRef.current;
        return cur.seq === reqSeq && cur.workspaceId === wsId && cur.path === relPath;
      };
      if (!isCurrent()) return;
      if (!res.ok) {
        setLoadingFilePath(null);
        setErrorMessage(`Failed to read file (${res.status})`);
        return;
      }
      const data = await res.json();
      if (!isCurrent()) return;
      editRevisionRef.current += 1;
      setLoadingFilePath(null);
      setSelectedFile(data);
      setDraftContent(data.editable ? data.content : "");
    },
    [client],
  );

  const handleSave = useCallback(async () => {
    if (!workspace || !selectedFile?.editable) return;
    const saveWsId = workspace.id;
    const savePath = selectedFile.path;
    const saveHasBom = selectedFile.hasBom;
    const saveLineEnding = selectedFile.lineEnding;
    const saveSeq = activeSelectionRef.current.seq;
    const saveEditRev = editRevisionRef.current;
    const saveContent = draftContent;
    if (
      activeSelectionRef.current.workspaceId !== saveWsId ||
      activeSelectionRef.current.path !== savePath
    ) {
      return;
    }
    const isCurrentDraft = () => {
      const cur = activeSelectionRef.current;
      return (
        cur.seq === saveSeq &&
        cur.workspaceId === saveWsId &&
        cur.path === savePath &&
        editRevisionRef.current === saveEditRev
      );
    };
    const fileKey = `${saveWsId}\0${savePath}`;
    const res = await enqueueFileWrite(fileKey, () =>
      client.workspaces[":workspaceId"].files.$put({
        param: { workspaceId: saveWsId },
        json: {
          path: savePath,
          content: saveContent,
          hasBom: saveHasBom,
          lineEnding: saveLineEnding,
        },
      }),
    );
    if (!res.ok) {
      if (isCurrentDraft()) {
        setErrorMessage(`Save failed (${res.status})`);
      }
      return;
    }
    const updated = await res.json();
    if (!isCurrentDraft()) return;
    setSelectedFile((prev) =>
      prev && prev.path === updated.path
        ? {
            ...prev,
            size: updated.size,
            modifiedAt: updated.modifiedAt,
            hasBom: updated.hasBom,
            lineEnding: updated.lineEnding,
          }
        : prev,
    );
    setStatusMessage(`Saved ${updated.path}`);
  }, [client, workspace, selectedFile, draftContent]);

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
    activeSelectionRef.current = {
      workspaceId: "",
      path: "",
      seq: activeSelectionRef.current.seq + 1,
    };
    editRevisionRef.current += 1;
    treeSeqRef.current += 1;
    setWorkspace(null);
    setEntries([]);
    setSelectedFile(null);
    setLoadingFilePath(null);
    setDraftContent("");
    setStatusMessage(null);
    setErrorMessage(null);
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
      activeSelectionRef.current = {
        workspaceId: "",
        path: "",
        seq: activeSelectionRef.current.seq + 1,
      };
      treeSeqRef.current += 1;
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

          <WorkspaceFileEditorPane
            selectedFile={selectedFile}
            loadingFilePath={loadingFilePath}
            draftContent={draftContent}
            onDraftChange={(next) => {
              editRevisionRef.current += 1;
              setDraftContent(next);
              setStatusMessage(null);
            }}
            onSave={() => void handleSave()}
          />
        </div>
      ) : null}

      {tab === "search" && workspace ? (
        <WorkspaceSearchPanel
          query={searchQuery}
          mode={searchMode}
          result={searchResult}
          onQueryChange={setSearchQuery}
          onModeChange={setSearchMode}
          onSubmit={() => {
            if (!searchQuery.trim()) return;
            const wsId = workspace.id;
            void (async () => {
              const res = await client.workspaces[":workspaceId"].search.$get({
                param: { workspaceId: wsId },
                query: { q: searchQuery, mode: searchMode },
              });
              if (res.ok) setSearchResult(await res.json());
              else setErrorMessage(`Search failed (${res.status})`);
            })();
          }}
          onSelectResult={(path) => {
            setTab("files");
            void openFile(workspace.id, path);
          }}
        />
      ) : null}

      {tab === "git" && workspace ? (
        <WorkspaceGitPanel status={gitStatus} history={gitHistory} diff={gitDiff} />
      ) : null}
    </div>
  );
}
