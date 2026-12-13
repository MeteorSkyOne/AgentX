import type { DiagramRecord } from "../schema.ts";
import {
  commitSaveFailureToEntry,
  projectSaveFailureToEditor as projectSaveFailureToEditorWithReconciler,
} from "./diagram-machine-failure.ts";
import {
  type DiagramDraftSnapshot,
  type DiagramEntryState,
  draftFromRecord,
  type EditorSnapshot,
  formatSaveFailureBanner,
  nextDiagramDraftRevision,
  nextDiagramEditChainId,
  observeServerRecord,
  type PendingSaveOp,
  recordEntryVersionTransition,
  resolveEntryExpectedVersion,
  type SaveFailureInfo,
} from "./diagram-machine-types.ts";

export { commitSaveFailureToEntry, reloadLatestInEditor } from "./diagram-machine-failure.ts";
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
    const newerEdit =
      entry.latestDraft &&
      entry.latestDraft.chainId === latestPending.chainId &&
      entry.latestDraft.draftRevision > latestPending.draftRevision
        ? entry.latestDraft
        : null;
    if (newerEdit) {
      return {
        diagramId: authoritative.id,
        server: authoritative,
        draft: { ...newerEdit.draft },
        draftRevision: newerEdit.draftRevision,
        draftBaseVersion: resolveEntryExpectedVersion(
          entry,
          latestPending.chainId,
          newerEdit.baseVersion,
        ),
        draftChainId: latestPending.chainId,
        awaitingOpId: null,
        dirty: true,
        conflictRecord: null,
        errorMessage: null,
        errorOpId: null,
        statusMessage: null,
      };
    }
    return {
      diagramId: authoritative.id,
      server: authoritative,
      draft: { ...latestPending.draft },
      draftRevision: latestPending.draftRevision,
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
    const newerEdit =
      entry.latestDraft &&
      entry.latestDraft.chainId === f.chainId &&
      entry.latestDraft.draftRevision > f.draftRevision
        ? entry.latestDraft
        : null;
    return {
      diagramId: authoritative.id,
      server: authoritative,
      draft: { ...(newerEdit?.draft ?? f.draft) },
      draftRevision: newerEdit?.draftRevision ?? f.draftRevision,
      draftBaseVersion: newerEdit?.baseVersion ?? f.baseVersion,
      draftChainId: f.chainId,
      awaitingOpId: null,
      dirty: true,
      conflictRecord: f.isConflict && f.current ? f.current : null,
      errorMessage: formatSaveFailureBanner(f),
      errorOpId: f.opId,
      statusMessage: null,
    };
  }

  if (entry.latestDraft) {
    return {
      diagramId: authoritative.id,
      server: authoritative,
      draft: { ...entry.latestDraft.draft },
      draftRevision: entry.latestDraft.draftRevision,
      draftBaseVersion: resolveEntryExpectedVersion(
        entry,
        entry.latestDraft.chainId,
        entry.latestDraft.baseVersion,
      ),
      draftChainId: entry.latestDraft.chainId,
      awaitingOpId: null,
      dirty: true,
      conflictRecord: null,
      errorMessage: null,
      errorOpId: null,
      statusMessage: null,
    };
  }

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

export function editEditorDraft(
  editor: EditorSnapshot,
  patch: Partial<DiagramDraftSnapshot>,
  entry?: DiagramEntryState,
): EditorSnapshot {
  const nextDraft = { ...editor.draft, ...patch };
  const nextRevision = nextDiagramDraftRevision();
  if (entry) {
    const hasFailureInChain = entry.unhandledFailure?.chainId === editor.draftChainId;
    const hasPendingInChain = entry.pendingOps.some((o) => o.chainId === editor.draftChainId);
    const hasTrackedDraftInChain = entry.latestDraft?.chainId === editor.draftChainId;
    if (hasFailureInChain && entry.unhandledFailure) {
      entry.unhandledFailure = {
        ...entry.unhandledFailure,
        draft: { ...nextDraft },
        draftRevision: nextRevision,
        baseVersion: editor.draftBaseVersion,
      };
    }
    if (hasFailureInChain || hasPendingInChain || hasTrackedDraftInChain) {
      entry.latestDraft = {
        chainId: editor.draftChainId,
        draft: { ...nextDraft },
        draftRevision: nextRevision,
        baseVersion: editor.draftBaseVersion,
      };
    }
  }
  return {
    ...editor,
    draft: nextDraft,
    draftRevision: nextRevision,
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
    draftRevision: editor.draftRevision,
    effectiveExpectedVersion,
  };
  entry.pendingOps.push(op);
  entry.lastSubmittedOpId = Math.max(entry.lastSubmittedOpId, opId);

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
    draftRevision: nextDiagramDraftRevision(),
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
  opDraftRevision?: number,
): void {
  entry.pendingOps = entry.pendingOps.filter((o) => o.opId !== opId);
  if (entry.unhandledFailure && entry.unhandledFailure.opId <= opId) {
    entry.unhandledFailure = null;
  }
  if (entry.latestDraft && entry.latestDraft.chainId === chainId) {
    if (opDraftRevision === undefined || entry.latestDraft.draftRevision <= opDraftRevision) {
      entry.latestDraft = null;
    } else {
      entry.latestDraft = {
        ...entry.latestDraft,
        baseVersion: Math.max(entry.latestDraft.baseVersion, updated.version),
      };
    }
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
  opDraftRevision?: number,
): { nextEditor: EditorSnapshot | null; handled: boolean } {
  if (!editor || editor.diagramId !== updated.id) {
    return { nextEditor: editor, handled: false };
  }

  // An explicitly abandoned op settling with a non-newer version is a no-op; a strictly
  // newer server-confirmed version still advances monotonically below.
  if (opId <= entry.abandonedUpToOpId && updated.version <= editor.server.version) {
    return { nextEditor: editor, handled: true };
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

    const confirmsCurrentDraft =
      editor.awaitingOpId === opId ||
      (opDraftRevision !== undefined &&
        editor.draftRevision <= opDraftRevision &&
        entry.pendingOps.length === 0);

    if (confirmsCurrentDraft) {
      return {
        nextEditor: {
          ...editor,
          server: updated,
          draft: draftFromRecord(updated),
          draftRevision: nextDiagramDraftRevision(),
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
          draftRevision: nextDiagramDraftRevision(),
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
        draftRevision: nextDiagramDraftRevision(),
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
  opDraftRevision?: number,
): { nextEditor: EditorSnapshot | null; handled: boolean } {
  commitSaveSuccessToEntry(entry, opId, chainId, sentExpectedVersion, updated, opDraftRevision);
  return projectSaveSuccessToEditor(
    entry,
    editor,
    opId,
    chainId,
    sentExpectedVersion,
    updated,
    opDraftRevision,
  );
}

export function projectSaveFailureToEditor(
  entry: DiagramEntryState,
  editor: EditorSnapshot | null,
  op: PendingSaveOp,
  diagramId: string,
  failure: SaveFailureInfo,
): { nextEditor: EditorSnapshot | null; handled: boolean } {
  return projectSaveFailureToEditorWithReconciler(
    entry,
    editor,
    op,
    diagramId,
    failure,
    reconcileServerRecordInEditor,
  );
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
