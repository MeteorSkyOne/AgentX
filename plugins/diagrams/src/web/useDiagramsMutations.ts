import type { Dispatch, MutableRefObject, SetStateAction } from "react";
import { useCallback, useState } from "react";
import type { CreateDiagramInput, DiagramFormat, DiagramRecord } from "../schema.ts";
import { DiagramsApiError, type DiagramsClient } from "./client.ts";
import {
  clearSelfSavedVersionTransitions,
  enqueueDiagramWrite,
  notifyDiagramsMutationSettled,
  recordSelfSavedVersionTransition,
  resolveExpectedVersionFromBase,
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
  selectedRecordRef: MutableRefObject<DiagramRecord | null>;
  activeSelectionRef: MutableRefObject<{
    ownerKey: string;
    diagramId: string | null;
    seq: number;
  }>;
  setDiagrams: Dispatch<SetStateAction<DiagramRecord[]>>;
  setSelectedRecord: Dispatch<SetStateAction<DiagramRecord | null>>;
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
    selectedRecordRef,
    activeSelectionRef,
    setDiagrams,
    setSelectedRecord,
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
    const patch = {
      title: draft.title.trim(),
      format: draft.format,
      description: draft.description.trim(),
      source: draft.source,
    };
    if (!patch.title || !patch.source.trim()) return;

    setSavingCount((c) => c + 1);
    setErrorMessage(null);
    setStatusMessage(null);

    let sentExpectedVersion: number | undefined;
    let updated: DiagramRecord;
    try {
      updated = await enqueueDiagramWrite(token, projectId, targetId, () => {
        sentExpectedVersion =
          capturedBaseVersion !== null
            ? resolveExpectedVersionFromBase(token, projectId, targetId, capturedBaseVersion)
            : undefined;
        return client.updateDiagram(targetId, {
          ...patch,
          ...(sentExpectedVersion !== undefined ? { expectedVersion: sentExpectedVersion } : {}),
        });
      });
    } catch (err) {
      if (ownerKeyRef.current === expectedOwner) {
        setSavingCount((c) => Math.max(0, c - 1));
        if (err instanceof DiagramsApiError && err.status === 409 && err.current) {
          if (activeSelectionRef.current.diagramId === targetId) setConflictRecord(err.current);
          setErrorMessage(`Save conflict: ${err.message}`);
        } else {
          setErrorMessage(
            `Save diagram failed: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
      return;
    }

    if (sentExpectedVersion !== undefined) {
      recordSelfSavedVersionTransition(
        token,
        projectId,
        targetId,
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
      if (
        activeSelectionRef.current.seq === submittedSelSeq &&
        activeSelectionRef.current.diagramId === targetId
      ) {
        selectedRecordRef.current = updated;
        setSelectedRecord(updated);
        draftBaseVersionRef.current = updated.version;
        if (editRevisionRef.current === submittedEditRev) {
          dirtyRef.current = false;
          setDirty(false);
          setConflictRecord(null);
          setStatusMessage(`Saved "${updated.title}" (v${updated.version})`);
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
