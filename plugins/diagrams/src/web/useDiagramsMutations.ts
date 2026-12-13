import type { Dispatch, MutableRefObject, SetStateAction } from "react";
import { useCallback, useState } from "react";
import type { CreateDiagramInput, DiagramFormat, DiagramRecord } from "../schema.ts";
import { DiagramsApiError, type DiagramsClient } from "./client.ts";
import {
  applySaveFailedToEditor,
  applySaveSucceededToEditor,
  type EditorSyncTarget,
  mergeDiagramMonotonic,
} from "./editor-sync.ts";
import {
  clearInFlightDiagramSaveIfOp,
  clearPendingFailedDiagramSave,
  clearSelfSavedVersionTransitions,
  enqueueDiagramWrite,
  getInFlightDiagramSave,
  nextDiagramSaveOpId,
  notifyDiagramsMutationSettled,
  recordSelfSavedVersionTransition,
  resolveExpectedVersionFromBase,
  setInFlightDiagramSave,
  setPendingFailedDiagramSave,
} from "./queue.ts";
import type { DiagramDraftState } from "./useDiagramsStudio.ts";

export interface DiagramsMutationDeps {
  token: string | null;
  projectId: string | null;
  selectedId: string | null;
  draft: DiagramDraftState;
  client: DiagramsClient;
  mountId: number;
  mountedRef: MutableRefObject<boolean>;
  ownerKeyRef: MutableRefObject<string>;
  formatFilterRef: MutableRefObject<"" | DiagramFormat>;
  mutationGenRef: MutableRefObject<number>;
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
  setDraft: Dispatch<SetStateAction<DiagramDraftState>>;
  setTotalCount: Dispatch<SetStateAction<number>>;
  setDirty: Dispatch<SetStateAction<boolean>>;
  setConflictRecord: Dispatch<SetStateAction<DiagramRecord | null>>;
  setErrorMessage: Dispatch<SetStateAction<string | null>>;
  setStatusMessage: Dispatch<SetStateAction<string | null>>;
  applyDiagramToEditor: (record: DiagramRecord | null) => void;
  fetchDiagrams: (targetFilter?: "" | DiagramFormat) => Promise<void>;
}

export function useDiagramsMutations(deps: DiagramsMutationDeps) {
  const [creating, setCreating] = useState(false);
  const [savingCount, setSavingCount] = useState(0);

  const {
    token,
    projectId,
    selectedId,
    draft,
    client,
    mountId,
    mountedRef,
    ownerKeyRef,
    formatFilterRef,
    mutationGenRef,
    editRevisionRef,
    dirtyRef,
    draftBaseVersionRef,
    draftChainIdRef,
    selectedRecordRef,
    activeSelectionRef,
    setDiagrams,
    setSelectedRecord,
    setDraft,
    setTotalCount,
    setDirty,
    setConflictRecord,
    setErrorMessage,
    setStatusMessage,
    applyDiagramToEditor,
    fetchDiagrams,
  } = deps;

  const isSameLiveMount = (expectedOwner: string): boolean =>
    mountedRef.current && ownerKeyRef.current === expectedOwner;

  const makeSyncTarget = (activeToken: string, activeProjectId: string): EditorSyncTarget => ({
    token: activeToken,
    projectId: activeProjectId,
    formatFilterRef,
    editRevisionRef,
    dirtyRef,
    draftBaseVersionRef,
    draftChainIdRef,
    selectedRecordRef,
    activeSelectionRef,
    setDiagrams,
    setSelectedRecord,
    setDraft,
    setDirty,
    setConflictRecord,
    setErrorMessage,
    setStatusMessage,
  });

  const handleCreate = useCallback(
    async (input: CreateDiagramInput): Promise<boolean> => {
      if (!token || !projectId) return false;
      const expectedOwner = `${token}\0${projectId}`;
      const submittedSelSeq = activeSelectionRef.current.seq;
      const submittedEditRev = editRevisionRef.current;
      const hadDirtyDraftAtSubmit = dirtyRef.current;
      setCreating(true);
      setErrorMessage(null);
      setStatusMessage(null);

      let created: DiagramRecord;
      try {
        created = await enqueueDiagramWrite(token, projectId, "__create__", () =>
          client.createDiagram(projectId, input),
        );
      } catch (err) {
        if (mountedRef.current && ownerKeyRef.current === expectedOwner) {
          setErrorMessage(
            `Create diagram failed: ${err instanceof Error ? err.message : String(err)}`,
          );
          setCreating(false);
        }
        return false;
      }

      if (mountedRef.current && ownerKeyRef.current === expectedOwner) mutationGenRef.current += 1;
      notifyDiagramsMutationSettled(token, projectId, {
        kind: "created",
        originMountId: mountId,
        diagram: created,
      });

      if (mountedRef.current && ownerKeyRef.current === expectedOwner) {
        setCreating(false);
        const matchesFilter =
          !formatFilterRef.current || formatFilterRef.current === created.format;
        if (matchesFilter) {
          setDiagrams((prev) => mergeDiagramMonotonic(prev, created, formatFilterRef.current));
          setTotalCount((c) => c + 1);
          const canAutoSelect =
            activeSelectionRef.current.seq === submittedSelSeq &&
            editRevisionRef.current === submittedEditRev &&
            !hadDirtyDraftAtSubmit &&
            !dirtyRef.current;
          if (canAutoSelect) {
            applyDiagramToEditor(created);
          }
        }
        setStatusMessage(`Created "${created.title}"`);
      }

      try {
        if (mountedRef.current && ownerKeyRef.current === expectedOwner) {
          await fetchDiagrams();
        }
      } catch (err) {
        if (mountedRef.current && ownerKeyRef.current === expectedOwner) {
          setErrorMessage(
            `Created "${created.title}", but refreshing list failed: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
      return true;
    },
    [
      activeSelectionRef,
      applyDiagramToEditor,
      client,
      dirtyRef,
      editRevisionRef,
      fetchDiagrams,
      formatFilterRef,
      mountId,
      mountedRef,
      mutationGenRef,
      ownerKeyRef,
      projectId,
      setDiagrams,
      setErrorMessage,
      setStatusMessage,
      setTotalCount,
      token,
    ],
  );

  const handleSaveSelected = async () => {
    if (!token || !projectId || !selectedId) return;
    const targetId = selectedId;
    const expectedOwner = `${token}\0${projectId}`;
    const submittedSelSeq = activeSelectionRef.current.seq;
    const submittedEditRev = editRevisionRef.current;
    const capturedBaseVersion = draftBaseVersionRef.current;
    const capturedChainId = draftChainIdRef.current;
    const opId = nextDiagramSaveOpId();
    const patch = {
      title: draft.title.trim(),
      format: draft.format,
      description: draft.description.trim(),
      source: draft.source,
    };
    if (!patch.title || !patch.source.trim()) return;

    if (capturedBaseVersion !== null) {
      setInFlightDiagramSave(token, projectId, targetId, {
        opId,
        chainId: capturedChainId,
        baseVersion: capturedBaseVersion,
        draft: patch,
      });
    }

    setSavingCount((c) => c + 1);
    setErrorMessage(null);
    setStatusMessage(null);

    let sentExpectedVersion: number | undefined;
    let updated: DiagramRecord;
    try {
      updated = await enqueueDiagramWrite(token, projectId, targetId, () => {
        sentExpectedVersion =
          capturedBaseVersion !== null
            ? resolveExpectedVersionFromBase(
                token,
                projectId,
                targetId,
                capturedChainId,
                capturedBaseVersion,
              )
            : undefined;
        return client.updateDiagram(targetId, {
          ...patch,
          ...(sentExpectedVersion !== undefined ? { expectedVersion: sentExpectedVersion } : {}),
        });
      });
    } catch (err) {
      clearInFlightDiagramSaveIfOp(token, projectId, targetId, opId);
      const isConflict =
        err instanceof DiagramsApiError && err.status === 409 && Boolean(err.current);
      const current = isConflict && err instanceof DiagramsApiError ? err.current : undefined;
      const message = err instanceof Error ? err.message : String(err);

      const sameLive = isSameLiveMount(expectedOwner);
      if (sameLive) {
        setSavingCount((c) => Math.max(0, c - 1));
        applySaveFailedToEditor(makeSyncTarget(token, projectId), {
          diagramId: targetId,
          chainId: capturedChainId,
          isConflict,
          message,
          current,
          showBannerEvenIfDifferentDiagram: true,
        });
      }

      const handledByOtherMount = notifyDiagramsMutationSettled(token, projectId, {
        kind: "save_failed",
        originMountId: mountId,
        diagramId: targetId,
        chainId: capturedChainId,
        opId,
        isConflict,
        message,
        current,
      });

      if (
        !sameLive &&
        !handledByOtherMount &&
        capturedBaseVersion !== null &&
        !getInFlightDiagramSave(token, projectId, targetId)
      ) {
        setPendingFailedDiagramSave(token, projectId, targetId, {
          opId,
          chainId: capturedChainId,
          baseVersion: capturedBaseVersion,
          draft: patch,
          isConflict,
          message,
          current,
        });
      }
      return;
    }

    clearInFlightDiagramSaveIfOp(token, projectId, targetId, opId);
    clearPendingFailedDiagramSave(token, projectId, targetId);
    if (sentExpectedVersion !== undefined) {
      recordSelfSavedVersionTransition(
        token,
        projectId,
        targetId,
        capturedChainId,
        sentExpectedVersion,
        updated.version,
      );
    }

    const sameLive = isSameLiveMount(expectedOwner);
    if (sameLive) mutationGenRef.current += 1;

    notifyDiagramsMutationSettled(token, projectId, {
      kind: "save_succeeded",
      originMountId: mountId,
      diagramId: targetId,
      chainId: capturedChainId,
      opId,
      updated,
    });

    if (sameLive) {
      setSavingCount((c) => Math.max(0, c - 1));
      applySaveSucceededToEditor(makeSyncTarget(token, projectId), {
        updated,
        chainId: capturedChainId,
        submittedSelSeq,
        submittedEditRev,
      });
    }
  };

  const handleDeleteSelected = async () => {
    if (!token || !projectId || !selectedId) return;
    const targetId = selectedId;
    const expectedOwner = `${token}\0${projectId}`;
    setErrorMessage(null);
    setStatusMessage(null);

    try {
      await enqueueDiagramWrite(token, projectId, targetId, () => client.deleteDiagram(targetId));
    } catch (err) {
      if (isSameLiveMount(expectedOwner)) {
        setErrorMessage(
          `Delete diagram failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      return;
    }

    clearSelfSavedVersionTransitions(token, projectId, targetId);
    if (isSameLiveMount(expectedOwner)) mutationGenRef.current += 1;
    notifyDiagramsMutationSettled(token, projectId, {
      kind: "deleted",
      originMountId: mountId,
      diagramId: targetId,
    });

    if (isSameLiveMount(expectedOwner)) {
      setTotalCount((c) => Math.max(0, c - 1));
      setDiagrams((prev) => prev.filter((d) => d.id !== targetId));
      if (activeSelectionRef.current.diagramId === targetId) {
        applyDiagramToEditor(null);
      }
      setStatusMessage("Diagram deleted");
    }

    try {
      if (isSameLiveMount(expectedOwner)) {
        await fetchDiagrams();
      }
    } catch (err) {
      if (isSameLiveMount(expectedOwner)) {
        setErrorMessage(
          `Deleted diagram, but refreshing list failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  };

  return {
    creating,
    saving: savingCount > 0,
    handleCreate,
    handleSaveSelected,
    handleDeleteSelected,
  };
}
