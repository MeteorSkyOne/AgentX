import type { Dispatch, MutableRefObject, SetStateAction } from "react";
import { useCallback, useState } from "react";
import type { CreateDiagramInput, DiagramFormat, DiagramRecord } from "../schema.ts";
import { DiagramsApiError, type DiagramsClient } from "./client.ts";
import {
  clearInFlightDiagramSaveIfOp,
  clearSelfSavedVersionTransitions,
  enqueueDiagramWrite,
  getInFlightDiagramSave,
  nextDiagramSaveOpId,
  notifyDiagramsMutationSettled,
  recordSelfSavedVersionTransition,
  resolveExpectedVersionFromBase,
  setInFlightDiagramSave,
} from "./queue.ts";
import type { DiagramDraftState } from "./useDiagramsStudio.ts";

export interface DiagramsMutationDeps {
  token: string | null;
  projectId: string | null;
  selectedId: string | null;
  draft: DiagramDraftState;
  client: DiagramsClient;
  mountId: number;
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
        if (ownerKeyRef.current === expectedOwner) {
          setErrorMessage(
            `Create diagram failed: ${err instanceof Error ? err.message : String(err)}`,
          );
          setCreating(false);
        }
        return false;
      }

      if (ownerKeyRef.current === expectedOwner) mutationGenRef.current += 1;
      notifyDiagramsMutationSettled(token, projectId, mountId, created.id);

      if (ownerKeyRef.current === expectedOwner) {
        setCreating(false);
        const matchesFilter =
          !formatFilterRef.current || formatFilterRef.current === created.format;
        if (matchesFilter) {
          setDiagrams((prev) => [created, ...prev.filter((d) => d.id !== created.id)]);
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
        await fetchDiagrams();
      } catch (err) {
        if (ownerKeyRef.current === expectedOwner) {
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
      if (ownerKeyRef.current === expectedOwner) {
        setSavingCount((c) => Math.max(0, c - 1));
        if (activeSelectionRef.current.diagramId === targetId) {
          if (draftChainIdRef.current === capturedChainId && !dirtyRef.current) {
            dirtyRef.current = true;
            setDirty(true);
          }
          if (err instanceof DiagramsApiError && err.status === 409 && err.current) {
            setConflictRecord(err.current);
          }
        }
        if (err instanceof DiagramsApiError && err.status === 409 && err.current) {
          setErrorMessage(`Save conflict: ${err.message}`);
        } else {
          setErrorMessage(
            `Save diagram failed: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
      return;
    }

    clearInFlightDiagramSaveIfOp(token, projectId, targetId, opId);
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
    if (ownerKeyRef.current === expectedOwner) mutationGenRef.current += 1;
    notifyDiagramsMutationSettled(token, projectId, mountId, targetId);

    if (ownerKeyRef.current === expectedOwner) {
      setSavingCount((c) => Math.max(0, c - 1));
      setDiagrams((prev) => {
        const exists = prev.some((d) => d.id === updated.id);
        if (exists) return prev.map((d) => (d.id === updated.id ? updated : d));
        const matchesFilter =
          !formatFilterRef.current || formatFilterRef.current === updated.format;
        return matchesFilter ? [updated, ...prev] : prev;
      });

      if (activeSelectionRef.current.diagramId === targetId) {
        const isMonotonic = updated.version >= (selectedRecordRef.current?.version ?? 0);
        if (isMonotonic) {
          selectedRecordRef.current = updated;
          setSelectedRecord(updated);
        }

        const sameSelection = activeSelectionRef.current.seq === submittedSelSeq;
        const sameChain = draftChainIdRef.current === capturedChainId;
        if (sameSelection) {
          if (isMonotonic) draftBaseVersionRef.current = updated.version;
          if (editRevisionRef.current === submittedEditRev) {
            dirtyRef.current = false;
            setDirty(false);
            setConflictRecord(null);
            setStatusMessage(`Saved "${updated.title}" (v${updated.version})`);
          }
        } else if (sameChain) {
          if (isMonotonic) {
            draftBaseVersionRef.current = Math.max(
              draftBaseVersionRef.current ?? 0,
              updated.version,
            );
          }
          if (!dirtyRef.current && !getInFlightDiagramSave(token, projectId, targetId)) {
            setDraft({
              title: updated.title,
              format: updated.format,
              description: updated.description,
              source: updated.source,
            });
            setConflictRecord(null);
            setStatusMessage(`Saved "${updated.title}" (v${updated.version})`);
          }
        } else if (!dirtyRef.current && isMonotonic) {
          draftBaseVersionRef.current = updated.version;
          setDraft({
            title: updated.title,
            format: updated.format,
            description: updated.description,
            source: updated.source,
          });
          setConflictRecord(null);
        }
      }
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
      if (ownerKeyRef.current === expectedOwner) {
        setErrorMessage(
          `Delete diagram failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      return;
    }

    clearSelfSavedVersionTransitions(token, projectId, targetId);
    if (ownerKeyRef.current === expectedOwner) mutationGenRef.current += 1;
    notifyDiagramsMutationSettled(token, projectId, mountId, targetId);

    if (ownerKeyRef.current === expectedOwner) {
      setDiagrams((prev) => {
        const remaining = prev.filter((d) => d.id !== targetId);
        if (activeSelectionRef.current.diagramId === targetId) {
          applyDiagramToEditor(remaining[0] ?? null);
        }
        return remaining;
      });
      setTotalCount((c) => Math.max(0, c - 1));
      setStatusMessage("Diagram deleted");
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
