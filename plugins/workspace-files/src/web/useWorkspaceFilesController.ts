import { subscribeWebAction } from "@agentx/web-core";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { WorkspaceGitScope, WorkspaceSearchResponse } from "../schema.ts";
import { createWorkspaceFilesClient } from "./client.ts";
import { disposeWorkspaceModels } from "./monacoSetup.ts";
import { useWorkspaceFilesUiSnapshot, workspaceFilesUiActions } from "./state.ts";
import {
  ancestorDirsToExpand,
  postWorkspaceUpload,
  UploadConflictError,
  type WorkspaceUploadConflict,
  type WorkspaceUploadItem,
} from "./uploadFiles.ts";
import { useWorkspaceGitController } from "./useWorkspaceGitController.ts";
import { useWorkspaceTabsState } from "./useWorkspaceTabsState.ts";
import { useWorkspaceTreeState } from "./useWorkspaceTreeState.ts";

export type WorkspacePaneView = "files" | "changes";

export function useWorkspaceFilesController(
  token?: string | null,
  projectId?: string | null,
  directWorkspace?: { workspaceId?: string | null; workspacePath?: string; initialPath?: string },
  onOpenDiff?: () => void,
) {
  const client = useMemo(
    () => createWorkspaceFilesClient("/api/plugins/workspace-files", token),
    [token],
  );
  const [workspace, setWorkspace] = useState<{ id: string; name: string; path: string } | null>(
    null,
  );
  const [paneView, setPaneView] = useState<WorkspacePaneView>("files");
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [uploading, setUploading] = useState(false);
  const [uploadStatus, setUploadStatus] = useState<string | null>(null);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [uploadConflict, setUploadConflict] = useState<WorkspaceUploadConflict | null>(null);

  const [searchQuery, setSearchQuery] = useState("");
  const [searchMode, setSearchMode] = useState<"content" | "files">("content");
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [wholeWord, setWholeWord] = useState(false);
  const [regex, setRegex] = useState(false);
  const [searchLoading, setSearchLoading] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [searchResult, setSearchResult] = useState<WorkspaceSearchResponse | null>(null);

  const onPaneFiles = useCallback(() => setPaneView("files"), []);
  const tree = useWorkspaceTreeState(client, setErrorMessage);
  const git = useWorkspaceGitController(client, token, workspace?.id);
  const tabsState = useWorkspaceTabsState(
    client,
    workspace?.id,
    onPaneFiles,
    setStatusMessage,
    setErrorMessage,
  );

  const { resetGitState, loadGitStatus, loadGitDiff, setGitScope } = git;
  const { resetTree, refreshTree, includeHidden } = tree;
  const { openFile, removeTabsMatching, resetTabs, activeFilePath, activeTab } = tabsState;

  const searchSeqRef = useRef(0);
  const { pendingOpen, pendingDiff, pluginBridgeActive } = useWorkspaceFilesUiSnapshot();

  const dismissUploadMessage = useCallback(() => {
    setUploadStatus(null);
    setUploadError(null);
  }, []);

  const uploadFiles = useCallback(
    async (items: WorkspaceUploadItem[], targetDir = "", options?: { overwrite?: boolean }) => {
      if (!workspace || items.length === 0) return;
      const wsId = workspace.id;
      setUploading(true);
      setUploadError(null);
      setUploadStatus(null);
      try {
        const res = await postWorkspaceUpload({
          token,
          workspaceId: wsId,
          targetDir,
          items,
          overwrite: options?.overwrite,
        });
        setUploadConflict(null);
        setPaneView("files");
        const uploadedPaths = res.entries.map((entry) => entry.path);
        const dirsToOpen = ancestorDirsToExpand(res.targetDir, uploadedPaths);
        await refreshTree(wsId, undefined, dirsToOpen);
        if (
          options?.overwrite &&
          activeFilePath &&
          !activeTab?.dirty &&
          uploadedPaths.includes(activeFilePath)
        ) {
          await openFile(wsId, activeFilePath, { preview: activeTab?.preview ?? false });
        }
        const single = res.entries.length === 1 ? res.entries[0] : undefined;
        setUploadStatus(
          single
            ? `Uploaded ${single.path}`
            : `Uploaded ${res.entries.length} files${res.targetDir ? ` to ${res.targetDir}` : ""}`,
        );
      } catch (err) {
        if (err instanceof UploadConflictError) {
          setUploadConflict({ targetDir, items, conflicts: err.conflicts });
        } else {
          setUploadError(err instanceof Error ? err.message : "Upload failed");
        }
      } finally {
        setUploading(false);
      }
    },
    [workspace, token, refreshTree, activeFilePath, activeTab, openFile],
  );

  const confirmReplaceUpload = useCallback(async () => {
    if (!uploadConflict) return;
    await uploadFiles(uploadConflict.items, uploadConflict.targetDir, { overwrite: true });
  }, [uploadConflict, uploadFiles]);

  const cancelReplaceUpload = useCallback(() => {
    setUploadConflict(null);
  }, []);

  const createEntry = useCallback(
    async (path: string, type: "file" | "directory") => {
      if (!workspace) return;
      const res = await client.workspaces[":workspaceId"].entries.$post({
        param: { workspaceId: workspace.id },
        json: { path, type },
      });
      if (!res.ok) throw new Error(`Create failed (${res.status})`);
      await refreshTree(workspace.id);
      if (type === "file") {
        await openFile(workspace.id, path, { preview: false });
      }
    },
    [client, workspace, refreshTree, openFile],
  );

  const moveEntry = useCallback(
    async (fromPath: string, toPath: string) => {
      if (!workspace) return;
      const res = await client.workspaces[":workspaceId"].entries.$patch({
        param: { workspaceId: workspace.id },
        json: { fromPath, toPath },
      });
      if (!res.ok) throw new Error(`Rename failed (${res.status})`);
      await refreshTree(workspace.id);
    },
    [client, workspace, refreshTree],
  );

  const deleteEntry = useCallback(
    async (path: string, recursive: boolean) => {
      if (!workspace) return;
      const wsId = workspace.id;
      const res = await client.workspaces[":workspaceId"].entries.$delete({
        param: { workspaceId: wsId },
        query: { path, recursive: recursive ? "true" : "false" },
      });
      if (!res.ok) throw new Error(`Delete failed (${res.status})`);
      removeTabsMatching(wsId, path, recursive);
      setStatusMessage(`Deleted ${path}`);
      await refreshTree(wsId);
    },
    [client, workspace, removeTabsMatching, refreshTree],
  );

  const runSearch = useCallback(
    async (overrideQuery?: string) => {
      const q = (overrideQuery ?? searchQuery).trim();
      if (!workspace || !q) {
        searchSeqRef.current += 1;
        setSearchResult(null);
        setSearchError(null);
        setSearchLoading(false);
        return;
      }
      const seq = ++searchSeqRef.current;
      setSearchLoading(true);
      setSearchError(null);
      try {
        const res = await client.workspaces[":workspaceId"].search.$get({
          param: { workspaceId: workspace.id },
          query: {
            q,
            mode: searchMode,
            caseSensitive: caseSensitive ? "true" : "false",
            wholeWord: wholeWord ? "true" : "false",
            regex: regex ? "true" : "false",
            includeHidden: includeHidden ? "true" : "false",
          },
        });
        if (searchSeqRef.current !== seq) return;
        if (res.ok) {
          setSearchResult(await res.json());
        } else {
          setSearchError(`Search failed (${res.status})`);
        }
      } catch (err) {
        if (searchSeqRef.current === seq) {
          setSearchError(err instanceof Error ? err.message : "Search failed");
        }
      } finally {
        if (searchSeqRef.current === seq) setSearchLoading(false);
      }
    },
    [client, workspace, searchQuery, searchMode, caseSensitive, wholeWord, regex, includeHidden],
  );

  const clearSearch = useCallback(() => {
    searchSeqRef.current += 1;
    setSearchQuery("");
    setSearchResult(null);
    setSearchError(null);
    setSearchLoading(false);
  }, []);

  const fetchFileBlob = useCallback(
    async (relPath: string): Promise<Blob> => {
      if (!workspace) throw new Error("No workspace");
      const url = `/api/plugins/workspace-files/workspaces/${encodeURIComponent(workspace.id)}/files/content?path=${encodeURIComponent(relPath)}`;
      const res = await fetch(url, {
        headers: token ? { authorization: `Bearer ${token}` } : undefined,
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return res.blob();
    },
    [workspace, token],
  );

  const handleDownload = useCallback(
    async (relPath: string) => {
      if (!workspace) return;
      const url = `/api/plugins/workspace-files/workspaces/${encodeURIComponent(workspace.id)}/files/content?path=${encodeURIComponent(relPath)}&download=1`;
      const res = await fetch(url, {
        headers: token ? { authorization: `Bearer ${token}` } : undefined,
      });
      if (!res.ok) return;
      const blob = await res.blob();
      const objUrl = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = objUrl;
      a.download = relPath.split("/").pop() || "file";
      a.click();
      URL.revokeObjectURL(objUrl);
    },
    [workspace, token],
  );

  useEffect(() => {
    const wsId = workspace?.id;
    return () => {
      if (wsId) queueMicrotask(() => disposeWorkspaceModels(wsId));
    };
  }, [workspace?.id]);

  const explicitWorkspaceId = directWorkspace?.workspaceId ?? null;
  const explicitWorkspacePath = directWorkspace?.workspacePath ?? "";
  const explicitInitialPath = directWorkspace?.initialPath;

  useEffect(() => {
    resetTree();
    resetTabs();
    setWorkspace(null);
    setStatusMessage(null);
    setErrorMessage(null);
    setUploading(false);
    setUploadStatus(null);
    setUploadError(null);
    setUploadConflict(null);
    setSearchResult(null);
    setSearchError(null);
    resetGitState();
    if (!token) return;
    if (!explicitWorkspaceId && !projectId) return;
    let cancelled = false;
    void (async () => {
      let targetWs: { id: string; name: string; path: string } | null = null;
      if (explicitWorkspaceId) {
        targetWs = {
          id: explicitWorkspaceId,
          name: "Workspace",
          path: explicitWorkspacePath,
        };
      } else if (projectId) {
        const res = await client.projects[":projectId"].workspace.$get({ param: { projectId } });
        if (cancelled) return;
        if (!res.ok) {
          setErrorMessage(`Failed to resolve workspace (${res.status})`);
          return;
        }
        const data = await res.json();
        targetWs = data.workspace;
      }
      if (cancelled || !targetWs) return;
      setWorkspace(targetWs);
      const root = await refreshTree(targetWs.id);
      if (cancelled || !root || !explicitInitialPath) return;
      // A complete root listing can rule out a missing default instruction file.
      if (
        root.truncated ||
        explicitInitialPath.includes("/") ||
        explicitInitialPath.startsWith(".") ||
        root.entries.some(
          (entry) => entry.path === explicitInitialPath && entry.type !== "directory",
        )
      ) {
        await openFile(targetWs.id, explicitInitialPath, { preview: false }).catch(() => {});
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [
    client,
    token,
    projectId,
    explicitWorkspaceId,
    explicitWorkspacePath,
    explicitInitialPath,
    openFile,
    refreshTree,
    resetTree,
    resetTabs,
    resetGitState,
  ]);

  useEffect(() => {
    if (pluginBridgeActive) return;
    const unsubOpen = subscribeWebAction("workspace:openPath", (payload) =>
      workspaceFilesUiActions.requestOpenPath(payload),
    );
    const unsubDiff = subscribeWebAction("workspace:openDiff", (payload) =>
      workspaceFilesUiActions.requestOpenDiff(payload),
    );
    return () => {
      void unsubOpen();
      void unsubDiff();
    };
  }, [pluginBridgeActive]);

  useEffect(() => {
    if (!workspace || !pendingOpen) return;
    if (pendingOpen.workspaceId && pendingOpen.workspaceId !== workspace.id) return;
    workspaceFilesUiActions.clearPendingOpen();
    void openFile(workspace.id, pendingOpen.path, {
      line: pendingOpen.line,
      column: pendingOpen.column,
      preview: false,
    });
  }, [workspace, pendingOpen, openFile]);

  const openDiff = useCallback(
    (options: Parameters<typeof loadGitDiff>[1]) => {
      if (!workspace) return;
      onOpenDiff?.();
      void loadGitDiff(workspace.id, options);
    },
    [workspace, onOpenDiff, loadGitDiff],
  );

  useEffect(() => {
    if (!workspace || !pendingDiff) return;
    if (pendingDiff.workspaceId && pendingDiff.workspaceId !== workspace.id) return;
    const scope = (pendingDiff.scope as WorkspaceGitScope | undefined) ?? "working_tree";
    workspaceFilesUiActions.clearPendingDiff();
    setPaneView("changes");
    setGitScope(scope);
    void loadGitStatus(workspace.id, scope);
    openDiff({ path: pendingDiff.path, scope });
  }, [workspace, pendingDiff, setGitScope, loadGitStatus, openDiff]);

  return {
    client,
    workspace,
    paneView,
    setPaneView,
    ...tree,
    ...tabsState,
    statusMessage,
    setStatusMessage,
    errorMessage,
    setErrorMessage,
    searchQuery,
    setSearchQuery,
    searchMode,
    setSearchMode,
    caseSensitive,
    setCaseSensitive,
    wholeWord,
    setWholeWord,
    regex,
    setRegex,
    searchLoading,
    searchError,
    searchResult,
    runSearch,
    clearSearch,
    ...git,
    openDiff,
    createEntry,
    moveEntry,
    deleteEntry,
    uploading,
    uploadStatus,
    uploadError,
    uploadConflict,
    dismissUploadMessage,
    uploadFiles,
    confirmReplaceUpload,
    cancelReplaceUpload,
    fetchFileBlob,
    handleDownload,
  };
}

export type WorkspaceFilesController = ReturnType<typeof useWorkspaceFilesController>;
