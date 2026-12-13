import type { DiagramRecord } from "../schema.ts";
import {
  type DiagramDraftSnapshot,
  type DiagramEntryState,
  draftFromRecord,
  type EditorSnapshot,
  formatSaveFailureBanner,
  nextDiagramEditChainId,
  observeServerRecord,
  type PendingSaveOp,
  recordEntryVersionTransition,
  resolveEntryExpectedVersion,
  type SaveFailureInfo,
} from "./diagram-machine-types.ts";

export * from "./diagram-machine-types.ts";

/**
 * Computes the highest server version that `targetOp` and earlier unconfirmed ops in the
 * SAME edit chain could already have written on the server before client settlement.
 * - Single pending op at v1 (`earlier = 0`): covers only v1 (external v2/v3 NOT covered).
 * - Two queued ops on same chain (`earlier = 1`): covers up to v2 (op1's write), while
 *   external v3+ is still detected as external; if external beat op1 to v2, op1 & op2 get 409.
 */
function maxSelfCoveredVersion(entry: DiagramEntryState, targetOp: PendingSaveOp): number {
  let earlierSameChain = 0;
  for (const op of entry.pendingOps) {
    if (op.opId === targetOp.opId) break;
    if (op.chainId === targetOp.chainId) {
      earlierSameChain += 1;
    }
  }
  return targetOp.effectiveExpectedVersion + earlierSameChain;
}

export function selectDiagramInEditor(
  entry: DiagramEntryState,
  record: DiagramRecord,
): EditorSnapshot {
  const authoritative = observeServerRecord(entry, record);
  const latestPending = entry.pendingOps[entry.pendingOps.length - 1];
  if (latestPending && maxSelfCoveredVersion(entry, latestPending) >= authoritative.version) {
    return {
      diagramId: authoritative.id,
      server: authoritative,
      draft: { ...latestPending.draft },
      draftBaseVersion: latestPending.effectiveExpectedVersion,
      draftChainId: latestPending.chainId,
      awaitingOpId: latestPending.opId,
      dirty: false,
      conflictRecord: null,
      errorMessage: null,
      errorOpId: null,
      statusMessage: null,
    };
  }

  if (entry.unhandledFailure) {
    const f = entry.unhandledFailure;
    return {
      diagramId: authoritative.id,
      server: authoritative,
      draft: { ...f.draft },
      draftBaseVersion: f.baseVersion,
      draftChainId: f.chainId,
      awaitingOpId: null,
      dirty: true,
      conflictRecord: f.isConflict && f.current ? f.current : null,
      errorMessage: formatSaveFailureBanner(f),
      errorOpId: f.opId,
      statusMessage: null,
    };
  }

  return {
    diagramId: authoritative.id,
    server: authoritative,
    draft: draftFromRecord(authoritative),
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

export function editEditorDraft(
  editor: EditorSnapshot,
  patch: Partial<DiagramDraftSnapshot>,
  entry?: DiagramEntryState,
): EditorSnapshot {
  const nextDraft = { ...editor.draft, ...patch };
  if (entry?.unhandledFailure && entry.unhandledFailure.chainId === editor.draftChainId) {
    entry.unhandledFailure = {
      ...entry.unhandledFailure,
      draft: { ...nextDraft },
      baseVersion: editor.draftBaseVersion,
    };
  }
  return {
    ...editor,
    draft: nextDraft,
    awaitingOpId: null,
    dirty: true,
    statusMessage: null,
  };
}

export function submitEditorSave(
  entry: DiagramEntryState,
  editor: EditorSnapshot,
  opId: number,
  patch: DiagramDraftSnapshot,
): { nextEditor: EditorSnapshot; op: PendingSaveOp } {
  const effectiveExpectedVersion = resolveEntryExpectedVersion(
    entry,
    editor.draftChainId,
    editor.draftBaseVersion,
  );
  const op: PendingSaveOp = {
    opId,
    chainId: editor.draftChainId,
    draft: { ...patch },
    effectiveExpectedVersion,
  };
  entry.pendingOps.push(op);

  return {
    op,
    nextEditor: {
      ...editor,
      awaitingOpId: opId,
      errorMessage: null,
      errorOpId: null,
      statusMessage: null,
    },
  };
}

export function reconcileServerRecordInEditor(
  entry: DiagramEntryState,
  editor: EditorSnapshot | null,
  record: DiagramRecord,
): EditorSnapshot | null {
  const authoritative = observeServerRecord(entry, record);
  if (!editor || editor.diagramId !== authoritative.id) return editor;
  if (authoritative.version < editor.server.version) return editor;

  if (editor.dirty) {
    return { ...editor, server: authoritative };
  }

  if (editor.awaitingOpId !== null) {
    const awaitedOp = entry.pendingOps.find((o) => o.opId === editor.awaitingOpId);
    if (awaitedOp && maxSelfCoveredVersion(entry, awaitedOp) >= authoritative.version) {
      return { ...editor, server: authoritative };
    }
  }

  const versionAdvanced = authoritative.version > editor.draftBaseVersion;
  return {
    ...editor,
    server: authoritative,
    draft: draftFromRecord(authoritative),
    draftBaseVersion: authoritative.version,
    draftChainId: versionAdvanced ? nextDiagramEditChainId() : editor.draftChainId,
    awaitingOpId: null,
    conflictRecord: null,
  };
}

export function commitSaveSuccessToEntry(
  entry: DiagramEntryState,
  opId: number,
  chainId: number,
  sentExpectedVersion: number,
  updated: DiagramRecord,
): void {
  entry.pendingOps = entry.pendingOps.filter((o) => o.opId !== opId);
  if (entry.unhandledFailure && entry.unhandledFailure.opId <= opId) {
    entry.unhandledFailure = null;
  }
  observeServerRecord(entry, updated);
  recordEntryVersionTransition(entry, chainId, sentExpectedVersion, updated.version);

  // Advance effectiveExpectedVersion for all later queued ops in the SAME edit chain!
  for (const queued of entry.pendingOps) {
    if (queued.chainId === chainId && queued.effectiveExpectedVersion === sentExpectedVersion) {
      queued.effectiveExpectedVersion = updated.version;
    }
  }
}

export function projectSaveSuccessToEditor(
  entry: DiagramEntryState,
  editor: EditorSnapshot | null,
  opId: number,
  chainId: number,
  sentExpectedVersion: number,
  updated: DiagramRecord,
): { nextEditor: EditorSnapshot | null; handled: boolean } {
  if (!editor || editor.diagramId !== updated.id) {
    return { nextEditor: editor, handled: false };
  }

  const isMonotonic = updated.version >= editor.server.version;
  const sameChain = editor.draftChainId === chainId;
  const supersedesError = editor.errorOpId !== null && editor.errorOpId < opId;

  if (!isMonotonic) {
    if (sameChain && editor.dirty && editor.draftBaseVersion === sentExpectedVersion) {
      return {
        nextEditor: { ...editor, draftBaseVersion: updated.version },
        handled: true,
      };
    }
    return { nextEditor: editor, handled: true };
  }

  if (sameChain) {
    const nextBase = Math.max(editor.draftBaseVersion, updated.version);
    const nextErrorMessage = supersedesError ? null : editor.errorMessage;
    const nextErrorOpId = supersedesError ? null : editor.errorOpId;

    if (editor.awaitingOpId === opId) {
      return {
        nextEditor: {
          ...editor,
          server: updated,
          draft: draftFromRecord(updated),
          draftBaseVersion: nextBase,
          awaitingOpId: null,
          dirty: false,
          conflictRecord: null,
          errorMessage: nextErrorMessage,
          errorOpId: nextErrorOpId,
          statusMessage: `Saved "${updated.title}" (v${updated.version})`,
        },
        handled: true,
      };
    }
    if (!editor.dirty && editor.awaitingOpId === null && entry.pendingOps.length === 0) {
      return {
        nextEditor: {
          ...editor,
          server: updated,
          draft: draftFromRecord(updated),
          draftBaseVersion: nextBase,
          conflictRecord: null,
          errorMessage: nextErrorMessage,
          errorOpId: nextErrorOpId,
          statusMessage: `Saved "${updated.title}" (v${updated.version})`,
        },
        handled: true,
      };
    }
    return {
      nextEditor: {
        ...editor,
        server: updated,
        draftBaseVersion: nextBase,
        errorMessage: nextErrorMessage,
        errorOpId: nextErrorOpId,
      },
      handled: true,
    };
  }

  if (!editor.dirty && editor.awaitingOpId === null && entry.pendingOps.length === 0) {
    return {
      nextEditor: {
        ...editor,
        server: updated,
        draft: draftFromRecord(updated),
        draftBaseVersion: updated.version,
        draftChainId: nextDiagramEditChainId(),
        conflictRecord: null,
        errorMessage: supersedesError ? null : editor.errorMessage,
        errorOpId: supersedesError ? null : editor.errorOpId,
      },
      handled: true,
    };
  }

  return {
    nextEditor: { ...editor, server: updated },
    handled: true,
  };
}

export function settleSaveSuccess(
  entry: DiagramEntryState,
  editor: EditorSnapshot | null,
  opId: number,
  chainId: number,
  sentExpectedVersion: number,
  updated: DiagramRecord,
): { nextEditor: EditorSnapshot | null; handled: boolean } {
  commitSaveSuccessToEntry(entry, opId, chainId, sentExpectedVersion, updated);
  return projectSaveSuccessToEditor(entry, editor, opId, chainId, sentExpectedVersion, updated);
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
  // R6 P1 #1: Always retain the unresolved failed draft on the diagram entry whenever no later
  // pending op supersedes it, regardless of whether the diagram is currently selected.
  if (entry.pendingOps.length === 0) {
    entry.unhandledFailure = {
      opId: op.opId,
      chainId: op.chainId,
      draft: { ...op.draft },
      baseVersion: op.effectiveExpectedVersion,
      isConflict: failure.isConflict,
      message: failure.message,
      current: failure.current,
    };
  }
}

export function projectSaveFailureToEditor(
  entry: DiagramEntryState,
  editor: EditorSnapshot | null,
  op: PendingSaveOp,
  diagramId: string,
  failure: SaveFailureInfo,
): { nextEditor: EditorSnapshot | null; handled: boolean } {
  const banner = formatSaveFailureBanner(failure);
  const conflict = failure.isConflict && failure.current ? failure.current : null;

  if (editor && editor.diagramId === diagramId) {
    const nextServer =
      conflict && conflict.version >= editor.server.version ? conflict : editor.server;

    if (editor.draftChainId === op.chainId) {
      // Keep unhandledFailure draft synchronized if the user edited further before this failure settled.
      if (entry.unhandledFailure && entry.unhandledFailure.opId === op.opId && editor.dirty) {
        entry.unhandledFailure = {
          ...entry.unhandledFailure,
          draft: { ...editor.draft },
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
      return {
        nextEditor: {
          ...editor,
          server: nextServer,
          draft: { ...op.draft },
          draftBaseVersion: op.effectiveExpectedVersion,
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

export function settleSaveFailure(
  entry: DiagramEntryState,
  editor: EditorSnapshot | null,
  op: PendingSaveOp,
  diagramId: string,
  failure: SaveFailureInfo,
): { nextEditor: EditorSnapshot | null; handled: boolean } {
  commitSaveFailureToEntry(entry, op, failure);
  return projectSaveFailureToEditor(entry, editor, op, diagramId, failure);
}

export function reloadLatestInEditor(
  entry: DiagramEntryState,
  latest: DiagramRecord,
): EditorSnapshot {
  entry.pendingOps = [];
  entry.transitionsByChain.clear();
  entry.unhandledFailure = null;
  const authoritative = observeServerRecord(entry, latest);
  return {
    diagramId: authoritative.id,
    server: authoritative,
    draft: draftFromRecord(authoritative),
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
