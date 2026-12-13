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

export function selectDiagramInEditor(
  entry: DiagramEntryState,
  record: DiagramRecord,
): EditorSnapshot {
  const authoritative = observeServerRecord(entry, record);
  const latestPending = entry.pendingOps[entry.pendingOps.length - 1];
  if (latestPending && latestPending.effectiveExpectedVersion >= authoritative.version) {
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
    statusMessage: null,
  };
}

export function editEditorDraft(
  editor: EditorSnapshot,
  patch: Partial<DiagramDraftSnapshot>,
): EditorSnapshot {
  return {
    ...editor,
    draft: { ...editor.draft, ...patch },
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
  entry.unhandledFailure = null;

  return {
    op,
    nextEditor: {
      ...editor,
      awaitingOpId: opId,
      errorMessage: null,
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
    if (awaitedOp && awaitedOp.effectiveExpectedVersion >= authoritative.version) {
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
      return {
        nextEditor: {
          ...editor,
          server: nextServer,
          awaitingOpId: editor.awaitingOpId === op.opId ? null : editor.awaitingOpId,
          dirty: true,
          conflictRecord: conflict ?? editor.conflictRecord,
          errorMessage: banner,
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
          statusMessage: null,
        },
        handled: true,
      };
    }
  }

  return { nextEditor: editor, handled: false };
}

export function recordUnhandledSaveFailure(
  entry: DiagramEntryState,
  op: PendingSaveOp,
  failure: SaveFailureInfo,
): void {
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

export function settleSaveFailure(
  entry: DiagramEntryState,
  editor: EditorSnapshot | null,
  op: PendingSaveOp,
  diagramId: string,
  failure: SaveFailureInfo,
): { nextEditor: EditorSnapshot | null; handled: boolean } {
  commitSaveFailureToEntry(entry, op, failure);
  const res = projectSaveFailureToEditor(entry, editor, op, diagramId, failure);
  if (!res.handled) {
    recordUnhandledSaveFailure(entry, op, failure);
  }
  return res;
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
    statusMessage: null,
  };
}
