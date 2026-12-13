import type { Dispatch, MutableRefObject, SetStateAction } from "react";
import { useCallback, useState } from "react";
import type { CreateDiagramInput, DiagramFormat, DiagramRecord } from "../schema.ts";
import { DiagramsApiError, type DiagramsClient } from "./client.ts";
import {
  commitSaveFailureToEntry,
  commitSaveSuccessToEntry,
  type EditorSnapshot,
  mergeDiagramListMonotonic,
  nextDiagramSaveOpId,
  projectSaveFailureToEditor,
  projectSaveSuccessToEditor,
  recordUnhandledSaveFailure,
  resolveEntryExpectedVersion,
  type SaveFailureInfo,
  submitEditorSave,
} from "./diagram-machine.ts";
import {
  clearDiagramEntry,
  enqueueDiagramWrite,
  getOrCreateDiagramEntry,
  notifyDiagramsMutationSettled,
} from "./queue.ts";

export interface DiagramsMutationDeps {
  token: string | null;
  projectId: string | null;
  client: DiagramsClient;
  mountId: number;
  mountedRef: MutableRefObject<boolean>;
  ownerKeyRef: MutableRefObject<string>;
  formatFilterRef: MutableRefObject<"" | DiagramFormat>;
  mutationGenRef: MutableRefObject<number>;
  selectionSeqRef: MutableRefObject<number>;
  editRevRef: MutableRefObject<number>;
  editorRef: MutableRefObject<EditorSnapshot | null>;
  commitEditor: (next: EditorSnapshot | null) => void;
  setDiagrams: Dispatch<SetStateAction<DiagramRecord[]>>;
  setTotalCount: Dispatch<SetStateAction<number>>;
  setViewError: Dispatch<SetStateAction<string | null>>;
  setViewStatus: Dispatch<SetStateAction<string | null>>;
  applyDiagramToEditor: (record: DiagramRecord | null) => void;
  fetchDiagrams: (targetFilter?: "" | DiagramFormat) => Promise<void>;
}

export function useDiagramsMutations(deps: DiagramsMutationDeps) {
  const [creating, setCreating] = useState(false);
  const [savingCount, setSavingCount] = useState(0);

  const {
    token,
    projectId,
    client,
    mountId,
    mountedRef,
    ownerKeyRef,
    formatFilterRef,
    mutationGenRef,
    selectionSeqRef,
    editRevRef,
    editorRef,
    commitEditor,
    setDiagrams,
    setTotalCount,
    setViewError,
    setViewStatus,
    applyDiagramToEditor,
    fetchDiagrams,
  } = deps;

  const isSameLiveMount = (expectedOwner: string): boolean =>
    mountedRef.current && ownerKeyRef.current === expectedOwner;

  const handleCreate = useCallback(
    async (input: CreateDiagramInput): Promise<boolean> => {
      if (!token || !projectId) return false;
      const expectedOwner = `${token}\0${projectId}`;
      const submittedSelSeq = selectionSeqRef.current;
      const submittedEditRev = editRevRef.current;
      const hadDirtyDraftAtSubmit = Boolean(editorRef.current?.dirty);
      setCreating(true);
      setViewError(null);
      setViewStatus(null);

      let created: DiagramRecord;
      try {
        created = await enqueueDiagramWrite(token, projectId, "__create__", () =>
          client.createDiagram(projectId, input),
        );
      } catch (err) {
        if (mountedRef.current && ownerKeyRef.current === expectedOwner) {
          setViewError(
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
          setDiagrams((prev) => mergeDiagramListMonotonic(prev, created, formatFilterRef.current));
          setTotalCount((c) => c + 1);
          const canAutoSelect =
            selectionSeqRef.current === submittedSelSeq &&
            editRevRef.current === submittedEditRev &&
            !hadDirtyDraftAtSubmit &&
            !editorRef.current?.dirty;
          if (canAutoSelect) {
            applyDiagramToEditor(created);
          }
        }
        setViewStatus(`Created "${created.title}"`);
      }

      try {
        if (mountedRef.current && ownerKeyRef.current === expectedOwner) {
          await fetchDiagrams();
        }
      } catch (err) {
        if (mountedRef.current && ownerKeyRef.current === expectedOwner) {
          setViewError(
            `Created "${created.title}", but refreshing list failed: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
      return true;
    },
    [
      applyDiagramToEditor,
      client,
      editRevRef,
      editorRef,
      fetchDiagrams,
      formatFilterRef,
      mountId,
      mountedRef,
      mutationGenRef,
      ownerKeyRef,
      projectId,
      selectionSeqRef,
      setDiagrams,
      setTotalCount,
      setViewError,
      setViewStatus,
      token,
    ],
  );

  const handleSaveSelected = async () => {
    const currentEditor = editorRef.current;
    if (!token || !projectId || !currentEditor) return;
    const targetId = currentEditor.diagramId;
    const expectedOwner = `${token}\0${projectId}`;
    const patch = {
      title: currentEditor.draft.title.trim(),
      format: currentEditor.draft.format,
      description: currentEditor.draft.description.trim(),
      source: currentEditor.draft.source,
    };
    if (!patch.title || !patch.source.trim()) return;

    const entry = getOrCreateDiagramEntry(token, projectId, targetId);
    const opId = nextDiagramSaveOpId();
    const { nextEditor: submittedEditor, op } = submitEditorSave(entry, currentEditor, opId, patch);
    commitEditor(submittedEditor);
    setViewError(null);
    setViewStatus(null);
    setSavingCount((c) => c + 1);

    let sentExpectedVersion = op.effectiveExpectedVersion;
    let updated: DiagramRecord;
    try {
      updated = await enqueueDiagramWrite(token, projectId, targetId, () => {
        sentExpectedVersion = resolveEntryExpectedVersion(
          entry,
          op.chainId,
          op.effectiveExpectedVersion,
        );
        op.effectiveExpectedVersion = sentExpectedVersion;
        return client.updateDiagram(targetId, {
          ...patch,
          expectedVersion: sentExpectedVersion,
        });
      });
    } catch (err) {
      const isConflict =
        err instanceof DiagramsApiError && err.status === 409 && Boolean(err.current);
      const failure: SaveFailureInfo = {
        isConflict,
        message: err instanceof Error ? err.message : String(err),
        current: isConflict && err instanceof DiagramsApiError ? err.current : undefined,
      };

      commitSaveFailureToEntry(entry, op, failure);

      let handledByOrigin = false;
      if (isSameLiveMount(expectedOwner)) {
        setSavingCount((c) => Math.max(0, c - 1));
        if (failure.isConflict && failure.current) {
          const current = failure.current;
          setDiagrams((prev) => mergeDiagramListMonotonic(prev, current, formatFilterRef.current));
        }
        const res = projectSaveFailureToEditor(entry, editorRef.current, op, targetId, failure);
        if (res.nextEditor !== editorRef.current) {
          commitEditor(res.nextEditor);
        }
        handledByOrigin = res.handled;
      }

      const handledByOtherMount = notifyDiagramsMutationSettled(token, projectId, {
        kind: "save_failed",
        originMountId: mountId,
        diagramId: targetId,
        op,
        failure,
      });

      if (!handledByOrigin && !handledByOtherMount) {
        recordUnhandledSaveFailure(entry, op, failure);
      }
      return;
    }

    commitSaveSuccessToEntry(entry, op.opId, op.chainId, sentExpectedVersion, updated);

    if (isSameLiveMount(expectedOwner)) {
      mutationGenRef.current += 1;
      setSavingCount((c) => Math.max(0, c - 1));
      setDiagrams((prev) => mergeDiagramListMonotonic(prev, updated, formatFilterRef.current));
      const res = projectSaveSuccessToEditor(
        entry,
        editorRef.current,
        op.opId,
        op.chainId,
        sentExpectedVersion,
        updated,
      );
      if (res.nextEditor !== editorRef.current) {
        commitEditor(res.nextEditor);
      }
    }

    notifyDiagramsMutationSettled(token, projectId, {
      kind: "save_succeeded",
      originMountId: mountId,
      diagramId: targetId,
      chainId: op.chainId,
      opId: op.opId,
      sentExpectedVersion,
      updated,
    });
  };

  const handleDeleteSelected = async () => {
    const currentEditor = editorRef.current;
    if (!token || !projectId || !currentEditor) return;
    const targetId = currentEditor.diagramId;
    const expectedOwner = `${token}\0${projectId}`;
    setViewError(null);
    setViewStatus(null);

    try {
      await enqueueDiagramWrite(token, projectId, targetId, () => client.deleteDiagram(targetId));
    } catch (err) {
      if (isSameLiveMount(expectedOwner)) {
        setViewError(`Delete diagram failed: ${err instanceof Error ? err.message : String(err)}`);
      }
      return;
    }

    clearDiagramEntry(token, projectId, targetId);
    if (isSameLiveMount(expectedOwner)) mutationGenRef.current += 1;
    notifyDiagramsMutationSettled(token, projectId, {
      kind: "deleted",
      originMountId: mountId,
      diagramId: targetId,
    });

    if (isSameLiveMount(expectedOwner)) {
      setTotalCount((c) => Math.max(0, c - 1));
      setDiagrams((prev) => prev.filter((d) => d.id !== targetId));
      if (editorRef.current?.diagramId === targetId) {
        applyDiagramToEditor(null);
      }
      setViewStatus("Diagram deleted");
    }

    try {
      if (isSameLiveMount(expectedOwner)) {
        await fetchDiagrams();
      }
    } catch (err) {
      if (isSameLiveMount(expectedOwner)) {
        setViewError(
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
