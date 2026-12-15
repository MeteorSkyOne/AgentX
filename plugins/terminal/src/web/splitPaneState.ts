import type { TerminalSessionSummary } from "../schema.ts";

export type TerminalSplitSide = "left" | "right";

export interface TerminalPaneState {
  id: string;
  terminalIds: string[];
  activeSessionId: string | null;
}

export const PRIMARY_PANE_ID = "terminal-pane-primary";
export const LEFT_PANE_ID = "terminal-pane-left";
export const RIGHT_PANE_ID = "terminal-pane-right";

export function createInitialTerminalPanes(): TerminalPaneState[] {
  return [{ id: PRIMARY_PANE_ID, terminalIds: [], activeSessionId: null }];
}

function pickPreferredSessionId(
  sessions: TerminalSessionSummary[],
  allowedIds: string[],
): string | null {
  const candidates = allowedIds
    .map((id) => sessions.find((s) => s.id === id))
    .filter((s): s is TerminalSessionSummary => Boolean(s));
  return candidates.find((s) => s.status === "running")?.id ?? candidates[0]?.id ?? null;
}

export function syncPanesWithSessions(
  panes: TerminalPaneState[],
  sessions: TerminalSessionSummary[],
): TerminalPaneState[] {
  const validIds = new Set(sessions.map((s) => s.id));
  if (panes.length <= 1) {
    const allIds = sessions.map((s) => s.id);
    const prevActive = panes[0]?.activeSessionId ?? null;
    const activeSessionId =
      prevActive && validIds.has(prevActive)
        ? prevActive
        : pickPreferredSessionId(sessions, allIds);
    return [{ id: PRIMARY_PANE_ID, terminalIds: allIds, activeSessionId }];
  }

  const assigned = new Set<string>();
  const normalized = panes.slice(0, 2).map((pane) => {
    const kept = pane.terminalIds.filter((id) => {
      if (!validIds.has(id) || assigned.has(id)) return false;
      assigned.add(id);
      return true;
    });
    return { ...pane, terminalIds: kept };
  });

  const unassigned = sessions.map((s) => s.id).filter((id) => !assigned.has(id));
  if (unassigned.length > 0 && normalized[0]) {
    normalized[0] = {
      ...normalized[0],
      terminalIds: [...normalized[0].terminalIds, ...unassigned],
    };
  }

  const nonEmpty = normalized
    .filter((p) => p.terminalIds.length > 0)
    .map((p) => ({
      ...p,
      activeSessionId:
        p.activeSessionId && p.terminalIds.includes(p.activeSessionId)
          ? p.activeSessionId
          : pickPreferredSessionId(sessions, p.terminalIds),
    }));

  if (nonEmpty.length <= 1) {
    const allIds = sessions.map((s) => s.id);
    const activeSessionId =
      nonEmpty[0]?.activeSessionId ?? pickPreferredSessionId(sessions, allIds);
    return [{ id: PRIMARY_PANE_ID, terminalIds: allIds, activeSessionId }];
  }
  return nonEmpty;
}

export function assignSessionToPane(
  panes: TerminalPaneState[],
  paneId: string,
  sessionId: string,
): TerminalPaneState[] {
  const exists = panes.some((p) => p.id === paneId);
  if (!exists) {
    const leftIds = panes[0]?.terminalIds.filter((id) => id !== sessionId) ?? [];
    return [
      {
        id: LEFT_PANE_ID,
        terminalIds: leftIds,
        activeSessionId: panes[0]?.activeSessionId ?? leftIds[0] ?? null,
      },
      {
        id: RIGHT_PANE_ID,
        terminalIds: [sessionId],
        activeSessionId: sessionId,
      },
    ];
  }
  return panes.map((pane) => {
    if (pane.id !== paneId) {
      return {
        ...pane,
        terminalIds: pane.terminalIds.filter((id) => id !== sessionId),
      };
    }
    return {
      ...pane,
      terminalIds: pane.terminalIds.includes(sessionId)
        ? pane.terminalIds
        : [...pane.terminalIds, sessionId],
      activeSessionId: sessionId,
    };
  });
}

export function splitTerminalPanes(
  panes: TerminalPaneState[],
  sessions: TerminalSessionSummary[],
  sessionId: string,
  side: TerminalSplitSide,
): TerminalPaneState[] {
  if (!sessions.some((s) => s.id === sessionId)) return panes;

  if (panes.length <= 1) {
    const remainingIds = (panes[0]?.terminalIds ?? sessions.map((s) => s.id)).filter(
      (id) => id !== sessionId,
    );
    if (remainingIds.length === 0) return panes;
    const otherActive = pickPreferredSessionId(sessions, remainingIds);
    const targetPane: TerminalPaneState = {
      id: side === "left" ? LEFT_PANE_ID : RIGHT_PANE_ID,
      terminalIds: [sessionId],
      activeSessionId: sessionId,
    };
    const sourcePane: TerminalPaneState = {
      id: side === "left" ? RIGHT_PANE_ID : LEFT_PANE_ID,
      terminalIds: remainingIds,
      activeSessionId: otherActive,
    };
    return side === "left" ? [targetPane, sourcePane] : [sourcePane, targetPane];
  }

  const targetIdx = side === "left" ? 0 : 1;
  const otherIdx = side === "left" ? 1 : 0;
  const movedOther = (panes[otherIdx]?.terminalIds ?? []).filter((id) => id !== sessionId);
  if (movedOther.length === 0 && (panes[targetIdx]?.terminalIds ?? []).includes(sessionId)) {
    return panes;
  }

  const updated = panes.slice(0, 2).map((pane, idx) => {
    if (idx === targetIdx) {
      const ids = pane.terminalIds.includes(sessionId)
        ? pane.terminalIds
        : [...pane.terminalIds, sessionId];
      return {
        id: idx === 0 ? LEFT_PANE_ID : RIGHT_PANE_ID,
        terminalIds: ids,
        activeSessionId: sessionId,
      };
    }
    const ids = pane.terminalIds.filter((id) => id !== sessionId);
    const active =
      pane.activeSessionId && ids.includes(pane.activeSessionId)
        ? pane.activeSessionId
        : pickPreferredSessionId(sessions, ids);
    return {
      id: idx === 0 ? LEFT_PANE_ID : RIGHT_PANE_ID,
      terminalIds: ids,
      activeSessionId: active,
    };
  });

  const targetPane = updated[targetIdx];
  const otherPane = updated[otherIdx];
  if (otherPane && otherPane.terminalIds.length === 0) {
    const movedOut = targetPane?.terminalIds.filter((id) => id !== sessionId) ?? [];
    if (movedOut.length > 0 && targetPane) {
      updated[targetIdx] = { ...targetPane, terminalIds: [sessionId], activeSessionId: sessionId };
      updated[otherIdx] = {
        ...otherPane,
        terminalIds: movedOut,
        activeSessionId: pickPreferredSessionId(sessions, movedOut),
      };
      return updated;
    }
    return syncPanesWithSessions(
      [{ id: PRIMARY_PANE_ID, terminalIds: [], activeSessionId: sessionId }],
      sessions,
    );
  }
  return updated;
}

export function selectPaneSession(
  panes: TerminalPaneState[],
  paneId: string,
  sessionId: string,
): TerminalPaneState[] {
  return panes.map((pane) => (pane.id === paneId ? { ...pane, activeSessionId: sessionId } : pane));
}

export function compactPanesAfterClose(
  panes: TerminalPaneState[],
  remainingSessions: TerminalSessionSummary[],
  closedSessionId: string,
): TerminalPaneState[] {
  const cleaned = panes.map((pane) => {
    const ids = pane.terminalIds.filter((id) => id !== closedSessionId);
    const active =
      pane.activeSessionId &&
      pane.activeSessionId !== closedSessionId &&
      ids.includes(pane.activeSessionId)
        ? pane.activeSessionId
        : pickPreferredSessionId(remainingSessions, ids);
    return { ...pane, terminalIds: ids, activeSessionId: active };
  });
  return syncPanesWithSessions(cleaned, remainingSessions);
}
