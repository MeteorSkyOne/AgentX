import type { Dispatch, MutableRefObject, SetStateAction } from "react";
import type { DiagramFormat, DiagramRecord } from "../schema.ts";
import {
  type DiagramDraftSnapshot,
  getInFlightDiagramSave,
  nextDiagramEditChainId,
  takePendingFailedDiagramSave,
} from "./queue.ts";

export const EMPTY_DIAGRAM_DRAFT: DiagramDraftSnapshot = {
  title: "",
  format: "mermaid",
  description: "",
  source: "",
};

export interface EditorSyncTarget {
  token: string;
  projectId: string;
  formatFilterRef: MutableRefObject<"" | DiagramFormat>;
  editRevisionRef: MutableRefObject<number>;
  dirtyRef: MutableRefObject<boolean>;
  draftBaseVersionRef: MutableRefObject<number | null>;
  draftChainIdRef: MutableRefObject<number>;
  selectedRecordRef: MutableRefObject<DiagramRecord | null>;
  activeSelectionRef: MutableRefObject<{
    ownerKey: string;
    diagramId: string | null;
    seq: number;
  }>;
  setDiagrams: Dispatch<SetStateAction<DiagramRecord[]>>;
  setSelectedRecord: Dispatch<SetStateAction<DiagramRecord | null>>;
  setDraft: Dispatch<SetStateAction<DiagramDraftSnapshot>>;
  setDirty: Dispatch<SetStateAction<boolean>>;
  setConflictRecord: Dispatch<SetStateAction<DiagramRecord | null>>;
  setErrorMessage: Dispatch<SetStateAction<string | null>>;
  setStatusMessage: Dispatch<SetStateAction<string | null>>;
}

/**
 * Monotonically merges an incoming diagram record into the list so stale lower-version
 * PATCH responses can never downgrade a list item refreshed to a newer server version.
 */
export function mergeDiagramMonotonic(
  prev: DiagramRecord[],
  incoming: DiagramRecord,
  formatFilter: "" | DiagramFormat,
): DiagramRecord[] {
  const existing = prev.find((d) => d.id === incoming.id);
  if (existing) {
    if (incoming.version < existing.version) return prev;
    return prev.map((d) => (d.id === incoming.id ? incoming : d));
  }
  const matchesFilter = !formatFilter || formatFilter === incoming.format;
  return matchesFilter ? [incoming, ...prev] : prev;
}

export function draftFromRecord(record: DiagramRecord): DiagramDraftSnapshot {
  return {
    title: record.title,
    format: record.format,
    description: record.description,
    source: record.source,
  };
}

export function hydrateEditorForSelection(
  target: Omit<EditorSyncTarget, "token" | "projectId"> & {
    token: string | null;
    projectId: string | null;
    ownerKey: string;
  },
  record: DiagramRecord | null,
): void {
  target.selectedRecordRef.current = record;
  target.activeSelectionRef.current = {
    ownerKey: target.ownerKey,
    diagramId: record?.id ?? null,
    seq: target.activeSelectionRef.current.seq + 1,
  };
  target.editRevisionRef.current += 1;
  target.dirtyRef.current = false;
  target.setSelectedRecord(record);

  const pending =
    record && target.token && target.projectId
      ? getInFlightDiagramSave(target.token, target.projectId, record.id)
      : null;
  const pendingFailed =
    !pending && record && target.token && target.projectId
      ? takePendingFailedDiagramSave(target.token, target.projectId, record.id)
      : null;

  if (record && pending && pending.baseVersion >= record.version) {
    target.draftChainIdRef.current = pending.chainId;
    target.draftBaseVersionRef.current = pending.baseVersion;
    target.setDraft({ ...pending.draft });
    target.setDirty(false);
    target.setConflictRecord(null);
    target.setErrorMessage(null);
  } else if (record && pendingFailed) {
    target.draftChainIdRef.current = pendingFailed.chainId;
    target.draftBaseVersionRef.current = pendingFailed.baseVersion;
    target.dirtyRef.current = true;
    target.setDraft({ ...pendingFailed.draft });
    target.setDirty(true);
    target.setConflictRecord(
      pendingFailed.isConflict && pendingFailed.current ? pendingFailed.current : null,
    );
    target.setErrorMessage(
      pendingFailed.isConflict && pendingFailed.current
        ? `Save conflict: ${pendingFailed.message}`
        : `Save diagram failed: ${pendingFailed.message}`,
    );
  } else {
    target.draftChainIdRef.current = nextDiagramEditChainId();
    target.draftBaseVersionRef.current = record?.version ?? null;
    target.setDraft(record ? draftFromRecord(record) : EMPTY_DIAGRAM_DRAFT);
    target.setDirty(false);
    target.setConflictRecord(null);
    target.setErrorMessage(null);
  }
  target.setStatusMessage(null);
}

export function syncCleanEditorFromRecord(target: EditorSyncTarget, record: DiagramRecord): void {
  const currentVersion = target.selectedRecordRef.current?.version ?? 0;
  if (record.version < currentVersion) return;

  target.selectedRecordRef.current = record;
  target.setSelectedRecord(record);
  const pending = getInFlightDiagramSave(target.token, target.projectId, record.id);
  const hasPendingCovering = Boolean(pending && pending.baseVersion >= record.version);
  if (!target.dirtyRef.current && !hasPendingCovering) {
    if (record.version > (target.draftBaseVersionRef.current ?? 0)) {
      target.draftChainIdRef.current = nextDiagramEditChainId();
    }
    target.draftBaseVersionRef.current = record.version;
    target.setDraft(draftFromRecord(record));
    target.setConflictRecord(null);
  }
}

export function applySaveSucceededToEditor(
  target: EditorSyncTarget,
  opts: {
    updated: DiagramRecord;
    chainId: number;
    submittedSelSeq?: number;
    submittedEditRev?: number;
  },
): boolean {
  const { updated, chainId, submittedSelSeq, submittedEditRev } = opts;
  target.setDiagrams((prev) =>
    mergeDiagramMonotonic(prev, updated, target.formatFilterRef.current),
  );

  if (target.activeSelectionRef.current.diagramId !== updated.id) {
    return false;
  }

  const currentVersion = target.selectedRecordRef.current?.version ?? 0;
  const isMonotonic = updated.version >= currentVersion;
  const sameSelection =
    submittedSelSeq !== undefined && target.activeSelectionRef.current.seq === submittedSelSeq;
  const sameChain = target.draftChainIdRef.current === chainId;

  if (!isMonotonic) {
    // Stale lower-version PATCH response: never overwrite selectedRecord, draft, or status.
    // Only if still on the exact same unswitched selection holding that chain's dirty draft,
    // advance draftBaseVersion to updated.version (< currentVersion) so saving triggers 409.
    if (sameSelection && sameChain) {
      target.draftBaseVersionRef.current = Math.max(
        target.draftBaseVersionRef.current ?? 0,
        updated.version,
      );
    }
    return true;
  }

  target.selectedRecordRef.current = updated;
  target.setSelectedRecord(updated);

  if (sameSelection) {
    target.draftBaseVersionRef.current = Math.max(
      target.draftBaseVersionRef.current ?? 0,
      updated.version,
    );
    if (submittedEditRev !== undefined && target.editRevisionRef.current === submittedEditRev) {
      target.dirtyRef.current = false;
      target.setDirty(false);
      target.setConflictRecord(null);
      target.setStatusMessage(`Saved "${updated.title}" (v${updated.version})`);
    }
    return true;
  }

  if (sameChain) {
    target.draftBaseVersionRef.current = Math.max(
      target.draftBaseVersionRef.current ?? 0,
      updated.version,
    );
    if (
      !target.dirtyRef.current &&
      !getInFlightDiagramSave(target.token, target.projectId, updated.id)
    ) {
      target.setDraft({
        title: updated.title,
        format: updated.format,
        description: updated.description,
        source: updated.source,
      });
      target.setConflictRecord(null);
      target.setStatusMessage(`Saved "${updated.title}" (v${updated.version})`);
    }
    return true;
  }

  if (!target.dirtyRef.current) {
    target.draftChainIdRef.current = nextDiagramEditChainId();
    target.draftBaseVersionRef.current = updated.version;
    target.setDraft({
      title: updated.title,
      format: updated.format,
      description: updated.description,
      source: updated.source,
    });
    target.setConflictRecord(null);
  }
  return true;
}

export function applySaveFailedToEditor(
  target: EditorSyncTarget,
  opts: {
    diagramId: string;
    chainId: number;
    isConflict: boolean;
    message: string;
    current?: DiagramRecord;
    showBannerEvenIfDifferentDiagram?: boolean;
  },
): boolean {
  const { diagramId, chainId, isConflict, message, current, showBannerEvenIfDifferentDiagram } =
    opts;
  if (isConflict && current) {
    target.setDiagrams((prev) =>
      mergeDiagramMonotonic(prev, current, target.formatFilterRef.current),
    );
  }

  const banner =
    isConflict && current ? `Save conflict: ${message}` : `Save diagram failed: ${message}`;
  const matchesDiagram = target.activeSelectionRef.current.diagramId === diagramId;
  const matchesChain = target.draftChainIdRef.current === chainId;

  if (matchesDiagram && matchesChain) {
    if (!target.dirtyRef.current) {
      target.dirtyRef.current = true;
      target.setDirty(true);
    }
    if (isConflict && current) {
      target.setConflictRecord(current);
    }
    target.setErrorMessage(banner);
    return true;
  }

  if (showBannerEvenIfDifferentDiagram) {
    target.setErrorMessage(banner);
  }
  return false;
}
