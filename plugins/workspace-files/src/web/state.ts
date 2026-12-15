import { useSyncExternalStore } from "react";
import type { WorkspaceFileResponse } from "../schema.ts";

export type MarkdownViewMode = "edit" | "preview" | "split";

export interface OpenFileTab {
  path: string;
  name: string;
  file: WorkspaceFileResponse | null;
  draftContent: string;
  dirty: boolean;
  preview?: boolean;
  viewMode?: MarkdownViewMode;
  viewState?: unknown;
  loading: boolean;
  error: string | null;
  revealLine?: number;
  revealColumn?: number;
  revealSeq: number;
}

export interface PendingOpenPathRequest {
  workspaceId?: string;
  path: string;
  line?: number;
  column?: number;
  seq: number;
}

export interface PendingOpenDiffRequest {
  workspaceId?: string;
  path: string;
  scope?: string;
  seq: number;
}

interface WorkspaceFilesUiSnapshot {
  pluginBridgeActive: boolean;
  pendingOpen: PendingOpenPathRequest | null;
  pendingDiff: PendingOpenDiffRequest | null;
}

let actionSeq = 0;
let snapshot: WorkspaceFilesUiSnapshot = {
  pluginBridgeActive: false,
  pendingOpen: null,
  pendingDiff: null,
};
const listeners = new Set<() => void>();

function updateSnapshot(patch: Partial<WorkspaceFilesUiSnapshot>): void {
  snapshot = { ...snapshot, ...patch };
  for (const listener of listeners) listener();
}

export const workspaceFilesUiActions = {
  setPluginBridgeActive(pluginBridgeActive: boolean) {
    updateSnapshot({ pluginBridgeActive });
  },
  requestOpenPath(req: Omit<PendingOpenPathRequest, "seq">) {
    updateSnapshot({ pendingOpen: { ...req, seq: ++actionSeq } });
  },
  clearPendingOpen() {
    if (snapshot.pendingOpen !== null) updateSnapshot({ pendingOpen: null });
  },
  requestOpenDiff(req: Omit<PendingOpenDiffRequest, "seq">) {
    updateSnapshot({ pendingDiff: { ...req, seq: ++actionSeq } });
  },
  clearPendingDiff() {
    if (snapshot.pendingDiff !== null) updateSnapshot({ pendingDiff: null });
  },
  getSnapshot() {
    return snapshot;
  },
};

export function useWorkspaceFilesUiSnapshot(): WorkspaceFilesUiSnapshot {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    () => snapshot,
    () => snapshot,
  );
}

const workspaceFileSaveQueues = new Map<string, Promise<void>>();

export function enqueueFileWrite<T>(key: string, send: () => Promise<T>): Promise<T> {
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
