import { useCallback, useRef, useState } from "react";
import type { WorkspaceTreeEntry, WorkspaceTreeResponse } from "../schema.ts";
import type { createWorkspaceFilesClient } from "./client.ts";

export function useWorkspaceTreeState(
  client: ReturnType<typeof createWorkspaceFilesClient>,
  onError: (msg: string | null) => void,
) {
  const [includeHidden, setIncludeHidden] = useState(false);
  const [treeLoading, setTreeLoading] = useState(false);
  const [rootEntries, setRootEntries] = useState<WorkspaceTreeEntry[]>([]);
  const [childrenByDir, setChildrenByDir] = useState<Record<string, WorkspaceTreeEntry[]>>({});
  const [openDirs, setOpenDirs] = useState<Set<string>>(() => new Set());
  const [loadingDirs, setLoadingDirs] = useState<Set<string>>(() => new Set());

  const treeSeqRef = useRef(0);
  const openDirsRef = useRef<Set<string>>(openDirs);
  openDirsRef.current = openDirs;
  const includeHiddenRef = useRef(includeHidden);
  includeHiddenRef.current = includeHidden;

  const fetchDirectory = useCallback(
    async (
      wsId: string,
      relDir: string,
      hidden: boolean,
    ): Promise<WorkspaceTreeResponse | null> => {
      const res = await client.workspaces[":workspaceId"].tree.$get({
        param: { workspaceId: wsId },
        query: { path: relDir, includeHidden: hidden ? "true" : "false" },
      });
      if (!res.ok) {
        onError(`Failed to load directory (${res.status})`);
        return null;
      }
      return res.json();
    },
    [client, onError],
  );

  const loadDirectory = useCallback(
    async (wsId: string, relDir: string, hidden = includeHiddenRef.current) => {
      const seq = treeSeqRef.current;
      if (relDir === "") {
        setTreeLoading(true);
        onError(null);
      } else {
        setLoadingDirs((prev) => new Set(prev).add(relDir));
      }
      try {
        const directory = await fetchDirectory(wsId, relDir, hidden);
        if (treeSeqRef.current !== seq || !directory) return;
        const { entries } = directory;
        if (relDir === "") {
          setRootEntries(entries);
        } else {
          setChildrenByDir((prev) => ({ ...prev, [relDir]: entries }));
        }
      } finally {
        if (relDir === "") {
          if (treeSeqRef.current === seq) setTreeLoading(false);
        } else {
          setLoadingDirs((prev) => {
            if (!prev.has(relDir)) return prev;
            const next = new Set(prev);
            next.delete(relDir);
            return next;
          });
        }
      }
    },
    [fetchDirectory, onError],
  );

  const refreshTree = useCallback(
    async (wsId: string, hidden = includeHiddenRef.current, extraOpenDirs?: Iterable<string>) => {
      const seq = ++treeSeqRef.current;
      setTreeLoading(true);
      onError(null);
      if (extraOpenDirs) {
        const merged = new Set(openDirsRef.current);
        let changed = false;
        for (const dir of extraOpenDirs) {
          if (dir && !merged.has(dir)) {
            merged.add(dir);
            changed = true;
          }
        }
        if (changed) {
          openDirsRef.current = merged;
          setOpenDirs(merged);
        }
      }
      const dirsToReload = Array.from(openDirsRef.current);
      try {
        const [root, ...dirResults] = await Promise.all([
          fetchDirectory(wsId, "", hidden),
          ...dirsToReload.map(async (dir) => ({
            dir,
            entries: (await fetchDirectory(wsId, dir, hidden))?.entries,
          })),
        ]);
        if (treeSeqRef.current !== seq) return;
        if (root) setRootEntries(root.entries);
        const nextChildren: Record<string, WorkspaceTreeEntry[]> = {};
        for (const item of dirResults) {
          if (item.entries) nextChildren[item.dir] = item.entries;
        }
        setChildrenByDir(nextChildren);
        return root;
      } finally {
        if (treeSeqRef.current === seq) setTreeLoading(false);
      }
    },
    [fetchDirectory, onError],
  );

  const toggleDir = useCallback(
    (wsId: string | undefined, dirPath: string) => {
      if (!wsId) return;
      const isOpen = openDirsRef.current.has(dirPath);
      setOpenDirs((prev) => {
        const next = new Set(prev);
        if (next.has(dirPath)) next.delete(dirPath);
        else next.add(dirPath);
        return next;
      });
      if (!isOpen) {
        void loadDirectory(wsId, dirPath, includeHiddenRef.current);
      }
    },
    [loadDirectory],
  );

  const resetTree = useCallback(() => {
    treeSeqRef.current += 1;
    setTreeLoading(false);
    setRootEntries([]);
    setChildrenByDir({});
    setOpenDirs(new Set());
    setLoadingDirs(new Set());
  }, []);

  return {
    includeHidden,
    setIncludeHidden,
    treeLoading,
    rootEntries,
    childrenByDir,
    openDirs,
    loadingDirs,
    loadDirectory,
    refreshTree,
    toggleDir,
    resetTree,
  };
}
