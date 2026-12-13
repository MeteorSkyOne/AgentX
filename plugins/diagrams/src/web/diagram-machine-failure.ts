import type { DiagramRecord } from "../schema.ts";
import {
  type ActiveChainDraft,
  type DiagramEntryState,
  draftFromRecord,
  type EditorSnapshot,
  formatSaveFailureBanner,
  nextDiagramDraftRevision,
  nextDiagramEditChainId,
  observeServerRecord,
  type PendingSaveOp,
  type SaveFailureInfo,
} from "./diagram-machine-types.ts";

function pickNewestChainDraft(entry: DiagramEntryState, op: PendingSaveOp): ActiveChainDraft {
  let best: ActiveChainDraft = {
    chainId: op.chainId,
    draft: op.draft,
    draftRevision: op.draftRevision,
    baseVersion: op.effectiveExpectedVersion,
  };
  const candidates: Array<ActiveChainDraft | null> = [
    entry.latestDraft,
    entry.unhandledFailure
      ? {
          chainId: entry.unhandledFailure.chainId,
          draft: entry.unhandledFailure.draft,
          draftRevision: entry.unhandledFailure.draftRevision,
          baseVersion: entry.unhandledFailure.baseVersion,
        }
      : null,
  ];
  for (const candidate of candidates) {
    if (
      candidate &&
      candidate.chainId === op.chainId &&
      candidate.draftRevision > best.draftRevision
    ) {
      best = candidate;
    }
  }
  return best;
}

export function commitSaveFailureToEntry(
  entry: DiagramEntryState,
  op: PendingSaveOp,
  failure: SaveFailureInfo,
): void {
  entry.pendingOps = entry.pendingOps.filter((o) => o.opId !== op.opId);
  if (failure.isConflict && failure.current) {
    observeServerRecord(entry, failure.current);
  }
  // R7 P2 #1: Explicitly abandoned operations (via `Reload latest`) MUST NOT reactivate
  // discarded drafts or restore conflict banners.
  if (op.opId <= entry.abandonedUpToOpId) {
    return;
  }
  // If a newer pending op exists or a newer failure already settled, do not clobber it.
  if (entry.pendingOps.some((o) => o.opId > op.opId)) {
    return;
  }
  if (entry.unhandledFailure && entry.unhandledFailure.opId > op.opId) {
    return;
  }

  // R6 P1 #1 + R7 P1 #1: Always retain the unresolved failed draft on the diagram entry,
  // preserving any newer draft revision edited in the same chain while this save was in flight.
  const newest = pickNewestChainDraft(entry, op);
  const existingConflictCurrent =
    entry.unhandledFailure && entry.unhandledFailure.chainId === op.chainId
      ? entry.unhandledFailure.current
      : undefined;

  entry.unhandledFailure = {
    opId: op.opId,
    chainId: op.chainId,
    draft: { ...newest.draft },
    draftRevision: newest.draftRevision,
    baseVersion: newest.baseVersion,
    isConflict: failure.isConflict,
    message: failure.message,
    current: failure.isConflict ? (failure.current ?? existingConflictCurrent) : undefined,
  };
  entry.latestDraft = {
    chainId: op.chainId,
    draft: { ...newest.draft },
    draftRevision: newest.draftRevision,
    baseVersion: newest.baseVersion,
  };
}

export function projectSaveFailureToEditor(
  entry: DiagramEntryState,
  editor: EditorSnapshot | null,
  op: PendingSaveOp,
  diagramId: string,
  failure: SaveFailureInfo,
  reconcileServerRecord: (
    entry: DiagramEntryState,
    editor: EditorSnapshot | null,
    record: DiagramRecord,
  ) => EditorSnapshot | null,
): { nextEditor: EditorSnapshot | null; handled: boolean } {
  // R7 P2 #1: Abandoned ops never reactivate discarded drafts or banners; still keep server
  // version monotonic if a strictly newer conflict record arrived.
  if (op.opId <= entry.abandonedUpToOpId) {
    if (
      editor &&
      editor.diagramId === diagramId &&
      failure.isConflict &&
      failure.current &&
      failure.current.version > editor.server.version
    ) {
      return {
        nextEditor: reconcileServerRecord(entry, editor, failure.current),
        handled: true,
      };
    }
    return { nextEditor: editor, handled: false };
  }

  if (entry.unhandledFailure && entry.unhandledFailure.opId > op.opId) {
    return { nextEditor: editor, handled: false };
  }

  const banner = formatSaveFailureBanner(failure);
  const conflict = failure.isConflict && failure.current ? failure.current : null;

  if (editor && editor.diagramId === diagramId) {
    const nextServer =
      conflict && conflict.version >= editor.server.version ? conflict : editor.server;

    if (editor.draftChainId === op.chainId) {
      if (
        entry.unhandledFailure &&
        entry.unhandledFailure.chainId === op.chainId &&
        editor.draftRevision > entry.unhandledFailure.draftRevision
      ) {
        entry.unhandledFailure = {
          ...entry.unhandledFailure,
          draft: { ...editor.draft },
          draftRevision: editor.draftRevision,
          baseVersion: editor.draftBaseVersion,
        };
      }
      if (
        entry.latestDraft &&
        entry.latestDraft.chainId === op.chainId &&
        editor.draftRevision > entry.latestDraft.draftRevision
      ) {
        entry.latestDraft = {
          chainId: op.chainId,
          draft: { ...editor.draft },
          draftRevision: editor.draftRevision,
          baseVersion: editor.draftBaseVersion,
        };
      }
      return {
        nextEditor: {
          ...editor,
          server: nextServer,
          awaitingOpId: editor.awaitingOpId === op.opId ? null : editor.awaitingOpId,
          dirty: true,
          conflictRecord: conflict ?? editor.conflictRecord,
          errorMessage: banner,
          errorOpId: op.opId,
        },
        handled: true,
      };
    }

    if (!editor.dirty && entry.pendingOps.length === 0) {
      const recovered =
        entry.unhandledFailure && entry.unhandledFailure.chainId === op.chainId
          ? entry.unhandledFailure
          : null;
      return {
        nextEditor: {
          ...editor,
          server: nextServer,
          draft: { ...(recovered?.draft ?? op.draft) },
          draftRevision: recovered?.draftRevision ?? op.draftRevision,
          draftBaseVersion: recovered?.baseVersion ?? op.effectiveExpectedVersion,
          draftChainId: op.chainId,
          awaitingOpId: null,
          dirty: true,
          conflictRecord: conflict,
          errorMessage: banner,
          errorOpId: op.opId,
          statusMessage: null,
        },
        handled: true,
      };
    }
  }

  return { nextEditor: editor, handled: false };
}

export function reloadLatestInEditor(
  entry: DiagramEntryState,
  latest: DiagramRecord,
): EditorSnapshot {
  const maxPendingOpId = entry.pendingOps.reduce((max, o) => Math.max(max, o.opId), 0);
  entry.abandonedUpToOpId = Math.max(
    entry.abandonedUpToOpId,
    entry.lastSubmittedOpId,
    maxPendingOpId,
    entry.unhandledFailure?.opId ?? 0,
  );
  entry.pendingOps = [];
  entry.transitionsByChain.clear();
  entry.unhandledFailure = null;
  entry.latestDraft = null;
  const authoritative = observeServerRecord(entry, latest);
  return {
    diagramId: authoritative.id,
    server: authoritative,
    draft: draftFromRecord(authoritative),
    draftRevision: nextDiagramDraftRevision(),
    draftBaseVersion: authoritative.version,
    draftChainId: nextDiagramEditChainId(),
    awaitingOpId: null,
    dirty: false,
    conflictRecord: null,
    errorMessage: null,
    errorOpId: null,
    statusMessage: null,
  };
}
