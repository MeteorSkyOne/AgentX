import { useSyncExternalStore } from "react";
import type { TerminalSessionSummary } from "../schema.ts";

/**
 * Merges an incoming server session summary into existing client state without
 * ever regressing a terminal from confirmed `exited` back to `running` or
 * rolling back `latestSeq`.
 */
export function mergeTerminalSession(
  existing: TerminalSessionSummary,
  incoming: TerminalSessionSummary,
): TerminalSessionSummary {
  const latestSeq = Math.max(existing.latestSeq, incoming.latestSeq);
  if (existing.status === "exited") {
    return {
      ...incoming,
      status: "exited",
      exitCode: existing.exitCode,
      ...(existing.error !== undefined ? { error: existing.error } : {}),
      exitedAt: existing.exitedAt ?? incoming.exitedAt,
      updatedAt: Math.max(existing.updatedAt, incoming.updatedAt),
      lastActiveAt: Math.max(existing.lastActiveAt, incoming.lastActiveAt),
      latestSeq,
    };
  }
  if (incoming.status === "exited") {
    return { ...incoming, latestSeq };
  }
  const newer = incoming.updatedAt >= existing.updatedAt ? incoming : existing;
  return {
    ...newer,
    latestSeq,
    lastActiveAt: Math.max(existing.lastActiveAt, incoming.lastActiveAt),
  };
}

/**
 * Reconciles a potentially delayed `GET /sessions` response with current UI state:
 * - Never drops sessions created locally while the list request was in flight.
 * - Never resurrects sessions closed locally while the list request was in flight.
 * - Never regresses confirmed exited sessions back to running.
 */
export function reconcileSessionList(
  current: TerminalSessionSummary[],
  incoming: TerminalSessionSummary[],
  createdIds: ReadonlySet<string>,
  closedIds: ReadonlySet<string>,
): TerminalSessionSummary[] {
  const currentById = new Map(current.map((s) => [s.id, s]));
  const result = new Map<string, TerminalSessionSummary>();

  for (const item of incoming) {
    if (closedIds.has(item.id)) continue;
    const prev = currentById.get(item.id);
    result.set(item.id, prev ? mergeTerminalSession(prev, item) : item);
  }

  for (const existing of current) {
    if (closedIds.has(existing.id)) continue;
    if (createdIds.has(existing.id) && !result.has(existing.id)) {
      result.set(existing.id, existing);
    }
  }

  return Array.from(result.values()).sort((a, b) => a.createdAt - b.createdAt);
}

/**
 * Applies a resize update only while the session is still running, never
 * overwriting terminal status or exit fields with a stale HTTP response.
 */
export function applyRunningResize(
  existing: TerminalSessionSummary,
  cols: number,
  rows: number,
): TerminalSessionSummary {
  if (existing.status !== "running") return existing;
  return { ...existing, cols, rows };
}

export interface PendingTerminalOpenRequest {
  workspaceId?: string;
  command?: string;
  title?: string;
  seq: number;
}

interface TerminalUiSnapshot {
  pluginBridgeActive: boolean;
  pendingOpen: PendingTerminalOpenRequest | null;
}

let openSeq = 0;
let snapshot: TerminalUiSnapshot = { pluginBridgeActive: false, pendingOpen: null };
const listeners = new Set<() => void>();

function updateSnapshot(patch: Partial<TerminalUiSnapshot>): void {
  snapshot = { ...snapshot, ...patch };
  for (const l of listeners) l();
}

export const terminalUiActions = {
  setPluginBridgeActive(pluginBridgeActive: boolean) {
    updateSnapshot({ pluginBridgeActive });
  },
  requestOpen(req: Omit<PendingTerminalOpenRequest, "seq">) {
    updateSnapshot({ pendingOpen: { ...req, seq: ++openSeq } });
  },
  clearPendingOpen() {
    if (snapshot.pendingOpen !== null) updateSnapshot({ pendingOpen: null });
  },
};

export function useTerminalUiSnapshot(): TerminalUiSnapshot {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    () => snapshot,
    () => snapshot,
  );
}
