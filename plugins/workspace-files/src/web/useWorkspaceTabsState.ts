import { useCallback, useMemo, useRef, useState } from "react";
import type { createWorkspaceFilesClient } from "./client.ts";
import { disposeWorkspaceFileModel } from "./monacoSetup.ts";
import { enqueueFileWrite, type MarkdownViewMode, type OpenFileTab } from "./state.ts";

export function useWorkspaceTabsState(
  client: ReturnType<typeof createWorkspaceFilesClient>,
  workspaceId: string | undefined,
  onPaneFiles: () => void,
  onStatus: (msg: string | null) => void,
  onError: (msg: string | null) => void,
) {
  const [tabs, setTabs] = useState<OpenFileTab[]>([]);
  const [activeFilePath, setActiveFilePath] = useState<string | null>(null);
  const openSeqRef = useRef(0);
  const resetGenRef = useRef(0);
  const workspaceIdRef = useRef(workspaceId);
  workspaceIdRef.current = workspaceId;

  const activeTab = useMemo(
    () => tabs.find((t) => t.path === activeFilePath) ?? null,
    [tabs, activeFilePath],
  );

  const activeTabRef = useRef(activeTab);
  activeTabRef.current = activeTab;

  const openFile = useCallback(
    async (
      wsId: string,
      relPath: string,
      opts?: { line?: number; column?: number; preview?: boolean },
    ) => {
      const trimmed = relPath.trim().replace(/^\/+/, "");
      if (!trimmed) return;
      const seq = ++openSeqRef.current;
      const resetGen = resetGenRef.current;
      const isStaleWorkspace = () =>
        resetGenRef.current !== resetGen ||
        (workspaceIdRef.current !== undefined && workspaceIdRef.current !== wsId);
      const name = trimmed.split("/").pop() || trimmed;
      const asPreview = opts?.preview ?? false;
      onPaneFiles();
      onError(null);
      onStatus(null);
      setActiveFilePath(trimmed);

      let replacedPreviewPath: string | null = null;
      setTabs((prev) => {
        const existing = prev.find((t) => t.path === trimmed);
        if (existing) {
          return prev.map((t) =>
            t.path === trimmed
              ? {
                  ...t,
                  preview: asPreview ? t.preview : false,
                  revealLine: opts?.line,
                  revealColumn: opts?.column,
                  revealSeq: seq,
                }
              : t,
          );
        }
        const nextTab: OpenFileTab = {
          path: trimmed,
          name,
          file: null,
          draftContent: "",
          dirty: false,
          preview: asPreview,
          viewMode: "edit",
          loading: true,
          error: null,
          revealLine: opts?.line,
          revealColumn: opts?.column,
          revealSeq: seq,
        };
        if (asPreview) {
          const previewIdx = prev.findIndex((t) => t.preview && !t.dirty);
          if (previewIdx >= 0) {
            replacedPreviewPath = prev[previewIdx]?.path ?? null;
            const copy = [...prev];
            copy[previewIdx] = nextTab;
            return copy;
          }
        }
        return [...prev, nextTab];
      });

      if (replacedPreviewPath) {
        const disposedPath = replacedPreviewPath;
        queueMicrotask(() => disposeWorkspaceFileModel(wsId, disposedPath));
      }

      const res = await client.workspaces[":workspaceId"].files.$get({
        param: { workspaceId: wsId },
        query: { path: trimmed },
      });
      if (isStaleWorkspace()) return;
      if (!res.ok) {
        let detail = `Failed to read file (${res.status})`;
        try {
          const payload = (await res.json()) as { error?: unknown; message?: unknown };
          if (typeof payload.error === "string" && payload.error.trim()) {
            detail = payload.error;
          } else if (typeof payload.message === "string" && payload.message.trim()) {
            detail = payload.message;
          }
        } catch {
          // keep fallback status message
        }
        if (isStaleWorkspace()) return;
        setTabs((prev) =>
          prev.map((t) => (t.path === trimmed ? { ...t, loading: false, error: detail } : t)),
        );
        onError(detail);
        return;
      }
      const data = await res.json();
      if (isStaleWorkspace()) return;
      setTabs((prev) =>
        prev.map((t) =>
          t.path === trimmed
            ? {
                ...t,
                file: data,
                draftContent: t.dirty ? t.draftContent : data.editable ? data.content : "",
                loading: false,
                error: null,
              }
            : t,
        ),
      );
    },
    [client, onPaneFiles, onStatus, onError],
  );

  const pinTab = useCallback((path: string) => {
    setTabs((prev) => prev.map((t) => (t.path === path ? { ...t, preview: false } : t)));
  }, []);

  const reorderTabs = useCallback((fromIndex: number, toIndex: number) => {
    setTabs((prev) => {
      if (fromIndex < 0 || fromIndex >= prev.length || toIndex < 0 || toIndex >= prev.length) {
        return prev;
      }
      const next = [...prev];
      const [moved] = next.splice(fromIndex, 1);
      if (!moved) return prev;
      next.splice(toIndex, 0, moved);
      return next;
    });
  }, []);

  const saveTabViewState = useCallback((path: string, viewState: unknown) => {
    setTabs((prev) => prev.map((t) => (t.path === path ? { ...t, viewState } : t)));
  }, []);

  const setTabViewMode = useCallback((path: string, viewMode: MarkdownViewMode) => {
    setTabs((prev) => prev.map((t) => (t.path === path ? { ...t, viewMode } : t)));
  }, []);

  const closeTab = useCallback(
    (path: string) => {
      setTabs((prev) => {
        const idx = prev.findIndex((t) => t.path === path);
        const next = prev.filter((t) => t.path !== path);
        if (activeFilePath === path) {
          const fallback = next[Math.min(Math.max(idx, 0), next.length - 1)]?.path ?? null;
          setActiveFilePath(fallback);
        }
        return next;
      });
      if (workspaceId) queueMicrotask(() => disposeWorkspaceFileModel(workspaceId, path));
    },
    [workspaceId, activeFilePath],
  );

  const closeOtherTabs = useCallback(
    (path: string) => {
      const closed = tabs.filter((t) => t.path !== path).map((t) => t.path);
      setTabs((prev) => prev.filter((t) => t.path === path));
      setActiveFilePath(path);
      if (workspaceId) {
        queueMicrotask(() => {
          for (const closedPath of closed) disposeWorkspaceFileModel(workspaceId, closedPath);
        });
      }
    },
    [workspaceId, tabs],
  );

  const closeAllTabs = useCallback(() => {
    const closed = tabs.map((t) => t.path);
    setTabs([]);
    setActiveFilePath(null);
    if (workspaceId) {
      queueMicrotask(() => {
        for (const closedPath of closed) disposeWorkspaceFileModel(workspaceId, closedPath);
      });
    }
  }, [workspaceId, tabs]);

  const removeTabsMatching = useCallback(
    (wsId: string, path: string, recursive: boolean) => {
      const removedPaths: string[] = [];
      setTabs((prev) =>
        prev.filter((t) => {
          const match = t.path === path || (recursive && t.path.startsWith(`${path}/`));
          if (match) removedPaths.push(t.path);
          return !match;
        }),
      );
      if (activeFilePath === path || (recursive && activeFilePath?.startsWith(`${path}/`))) {
        setActiveFilePath(null);
      }
      queueMicrotask(() => {
        for (const closedPath of removedPaths) disposeWorkspaceFileModel(wsId, closedPath);
      });
    },
    [activeFilePath],
  );

  const updateDraft = useCallback(
    (path: string, next: string) => {
      onStatus(null);
      setTabs((prev) =>
        prev.map((t) =>
          t.path === path
            ? { ...t, draftContent: next, dirty: next !== (t.file?.content ?? ""), preview: false }
            : t,
        ),
      );
    },
    [onStatus],
  );

  const handleSave = useCallback(async () => {
    if (!workspaceId || !activeTab?.file?.editable) return;
    const saveWsId = workspaceId;
    const savePath = activeTab.path;
    const saveContent = activeTab.draftContent;
    const generation = resetGenRef.current;
    onStatus(null);
    const result = await enqueueFileWrite(`${saveWsId}\0${savePath}`, async () => {
      const res = await client.workspaces[":workspaceId"].files.$put({
        param: { workspaceId: saveWsId },
        json: {
          path: savePath,
          content: saveContent,
          hasBom: activeTab.file?.hasBom,
          lineEnding: activeTab.file?.lineEnding,
        },
      });
      // Keep response parsing in the queue so a later save cannot commit its metadata first.
      if (!res.ok) return { ok: false as const, status: res.status };
      return { ok: true as const, updated: await res.json() };
    });
    if (resetGenRef.current !== generation || workspaceIdRef.current !== saveWsId) return;
    if (!result.ok) {
      onError(`Save failed (${result.status})`);
      return;
    }
    const { updated } = result;
    setTabs((prev) =>
      prev.map((t) =>
        t.path === savePath
          ? {
              ...t,
              dirty: t.draftContent !== saveContent,
              preview: false,
              file: t.file
                ? {
                    ...t.file,
                    content: saveContent,
                    size: updated.size,
                    modifiedAt: updated.modifiedAt,
                    hasBom: updated.hasBom,
                    lineEnding: updated.lineEnding,
                  }
                : t.file,
            }
          : t,
      ),
    );
    const current = activeTabRef.current;
    if (current?.path === savePath && current.draftContent === saveContent) {
      onError(null);
      onStatus(`Saved ${updated.path}`);
    }
  }, [client, workspaceId, activeTab, onError, onStatus]);

  const resetTabs = useCallback(() => {
    resetGenRef.current += 1;
    setTabs([]);
    setActiveFilePath(null);
  }, []);

  return {
    tabs,
    activeTab,
    activeFilePath,
    setActiveFilePath,
    openFile,
    pinTab,
    reorderTabs,
    saveTabViewState,
    setTabViewMode,
    closeTab,
    closeOtherTabs,
    closeAllTabs,
    removeTabsMatching,
    updateDraft,
    handleSave,
    resetTabs,
  };
}
