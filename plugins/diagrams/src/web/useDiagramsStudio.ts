import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { DEFAULT_DIAGRAMS_LIMIT, type DiagramFormat, type DiagramRecord } from "../schema.ts";
import { createDiagramsClient } from "./client.ts";
import {
  type DiagramDraftSnapshot,
  didFilterMembershipChange,
  type EditorSnapshot,
  EMPTY_DIAGRAM_DRAFT,
  editEditorDraft,
  mergeDiagramListMonotonic,
  projectSaveFailureToEditor,
  projectSaveSuccessToEditor,
  reconcileServerRecordInEditor,
  reloadLatestInEditor,
  selectDiagramInEditor,
} from "./diagram-machine.ts";
import {
  getOrCreateDiagramEntry,
  subscribeDiagramsMutationSettled,
  syncDiagramsAuthScope,
} from "./queue.ts";
import { useDiagramPreview } from "./useDiagramPreview.ts";
import { type ApplyDiagramOptions, useDiagramsList } from "./useDiagramsList.ts";
import { useDiagramsMutations } from "./useDiagramsMutations.ts";

export type DiagramDraftState = DiagramDraftSnapshot;

let nextMountId = 1;

export function useDiagramsStudio(token: string | null, projectId: string | null) {
  const [diagrams, setDiagrams] = useState<DiagramRecord[]>([]);
  const [totalCount, setTotalCount] = useState(0);
  const [hasMore, setHasMore] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [formatFilter, setFormatFilter] = useState<"" | DiagramFormat>("");
  const [editor, setEditor] = useState<EditorSnapshot | null>(null);
  const [viewError, setViewError] = useState<string | null>(null);
  const [viewStatus, setViewStatus] = useState<string | null>(null);

  const mountIdRef = useRef(0);
  if (mountIdRef.current === 0) mountIdRef.current = nextMountId++;
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const ownerKey = token && projectId ? `${token}\0${projectId}` : "";
  const ownerKeyRef = useRef(ownerKey);
  ownerKeyRef.current = ownerKey;

  const formatFilterRef = useRef(formatFilter);
  formatFilterRef.current = formatFilter;

  const diagramsRef = useRef<DiagramRecord[]>(diagrams);
  diagramsRef.current = diagrams;

  const editorRef = useRef<EditorSnapshot | null>(null);
  const listSeqRef = useRef(0);
  const mutationGenRef = useRef(0);
  const hasLoadedListRef = useRef(false);
  const pendingFilterChangeRef = useRef(false);
  const selectionSeqRef = useRef(0);
  const editRevRef = useRef(0);
  const loadedLimitRef = useRef(DEFAULT_DIAGRAMS_LIMIT);

  const commitEditor = useCallback((next: EditorSnapshot | null) => {
    editorRef.current = next;
    setEditor(next);
  }, []);

  const selectedId = editor?.diagramId ?? null;
  const draft = editor?.draft ?? EMPTY_DIAGRAM_DRAFT;

  const client = useMemo(() => createDiagramsClient(() => token), [token]);
  const preview = useDiagramPreview({
    client,
    token,
    projectId,
    selectedId,
    format: draft.format,
    source: draft.source,
  });

  const updateDraft = useCallback(
    (patch: Partial<DiagramDraftState>) => {
      const current = editorRef.current;
      if (!current) return;
      editRevRef.current += 1;
      setViewStatus(null);
      const entry =
        token && projectId
          ? getOrCreateDiagramEntry(token, projectId, current.diagramId)
          : undefined;
      commitEditor(editEditorDraft(current, patch, entry));
    },
    [commitEditor, projectId, token],
  );

  const applyDiagramToEditor = useCallback(
    (record: DiagramRecord | null, options?: ApplyDiagramOptions) => {
      selectionSeqRef.current += 1;
      editRevRef.current += 1;
      setViewError(null);
      if (!options?.keepViewStatus) {
        setViewStatus(null);
      }
      if (!record || !token || !projectId) {
        commitEditor(null);
        return;
      }
      const entry = getOrCreateDiagramEntry(token, projectId, record.id);
      if (editorRef.current?.diagramId === record.id) {
        commitEditor(reconcileServerRecordInEditor(entry, editorRef.current, record));
        return;
      }
      commitEditor(selectDiagramInEditor(entry, record));
    },
    [commitEditor, projectId, token],
  );

  const { fetchDiagrams, handleLoadMore } = useDiagramsList({
    token,
    projectId,
    client,
    mountedRef,
    ownerKeyRef,
    formatFilterRef,
    editorRef,
    listSeqRef,
    mutationGenRef,
    hasLoadedListRef,
    pendingFilterChangeRef,
    selectionSeqRef,
    loadedLimitRef,
    hasMore,
    loadingMore,
    commitEditor,
    applyDiagramToEditor,
    setDiagrams,
    setTotalCount,
    setHasMore,
    setLoadingMore,
    setViewError,
  });

  useEffect(() => {
    syncDiagramsAuthScope(token);
    listSeqRef.current += 1;
    hasLoadedListRef.current = false;
    pendingFilterChangeRef.current = false;
    loadedLimitRef.current = DEFAULT_DIAGRAMS_LIMIT;
    selectionSeqRef.current += 1;
    editRevRef.current += 1;
    commitEditor(null);
    setDiagrams([]);
    setTotalCount(0);
    setHasMore(false);
    setLoadingMore(false);
    setViewError(null);
    setViewStatus(null);

    if (!token || !projectId) return;
    const expectedOwner = `${token}\0${projectId}`;
    void fetchDiagrams().catch((err) => {
      if (mountedRef.current && ownerKeyRef.current === expectedOwner) {
        setViewError(err instanceof Error ? err.message : "Failed to load diagrams");
      }
    });

    return subscribeDiagramsMutationSettled(token, projectId, (event) => {
      if (
        !mountedRef.current ||
        event.originMountId === mountIdRef.current ||
        ownerKeyRef.current !== expectedOwner
      ) {
        return false;
      }

      if (event.kind === "save_succeeded") {
        // R5 P2 #1 + R8 P2: Before the initial list GET settles, never render a partial 1-item
        // list with totalCount=0, BUT DO advance mutationGenRef so any in-flight initial or
        // format-filtered GET captured before this confirmed write automatically re-fetches the
        // fresh post-mutation window (handling both leaving and entering filter membership).
        mutationGenRef.current += 1;
        if (!hasLoadedListRef.current) {
          return false;
        }
        const activeFilter = formatFilterRef.current;
        const membershipChanged = didFilterMembershipChange(
          diagramsRef.current,
          event.previousFormat,
          event.updated,
          activeFilter,
        );
        setDiagrams((prev) => mergeDiagramListMonotonic(prev, event.updated, activeFilter));
        if (membershipChanged) {
          setTotalCount((c) =>
            event.updated.format === activeFilter ? c + 1 : Math.max(0, c - 1),
          );
        }
        const entry = getOrCreateDiagramEntry(token, projectId, event.diagramId);
        const res = projectSaveSuccessToEditor(
          entry,
          editorRef.current,
          event.opId,
          event.chainId,
          event.sentExpectedVersion,
          event.updated,
          event.draftRevision,
        );
        if (res.nextEditor !== editorRef.current) {
          commitEditor(res.nextEditor);
        }
        if (membershipChanged) {
          void fetchDiagrams().catch(() => {});
        }
        return res.handled;
      }

      if (event.kind === "save_failed") {
        let membershipChanged = false;
        if (event.failure.isConflict && event.failure.current) {
          if (!hasLoadedListRef.current) {
            mutationGenRef.current += 1;
          } else {
            const current = event.failure.current;
            const activeFilter = formatFilterRef.current;
            membershipChanged = didFilterMembershipChange(
              diagramsRef.current,
              event.previousFormat,
              current,
              activeFilter,
            );
            setDiagrams((prev) => mergeDiagramListMonotonic(prev, current, activeFilter));
            if (membershipChanged) {
              setTotalCount((c) => (current.format === activeFilter ? c + 1 : Math.max(0, c - 1)));
            }
          }
        }
        const entry = getOrCreateDiagramEntry(token, projectId, event.diagramId);
        const res = projectSaveFailureToEditor(
          entry,
          editorRef.current,
          event.op,
          event.diagramId,
          event.failure,
        );
        if (res.nextEditor !== editorRef.current) {
          commitEditor(res.nextEditor);
        }
        if (membershipChanged) {
          void fetchDiagrams().catch(() => {});
        }
        return res.handled;
      }

      void fetchDiagrams().catch(() => {});
      return true;
    });
  }, [commitEditor, fetchDiagrams, projectId, token]);

  const mutations = useDiagramsMutations({
    token,
    projectId,
    client,
    mountId: mountIdRef.current,
    mountedRef,
    ownerKeyRef,
    formatFilterRef,
    diagramsRef,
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
  });

  const changeFilter = (next: "" | DiagramFormat) => {
    formatFilterRef.current = next;
    pendingFilterChangeRef.current = true;
    setFormatFilter(next);
    void fetchDiagrams(next).catch((err) => {
      setViewError(err instanceof Error ? err.message : "Failed to filter diagrams");
    });
  };

  const refresh = () => {
    void fetchDiagrams().catch((err) => {
      setViewError(err instanceof Error ? err.message : "Failed to refresh diagrams");
    });
  };

  const reloadLatest = (latest: DiagramRecord) => {
    if (!token || !projectId) return;
    const entry = getOrCreateDiagramEntry(token, projectId, latest.id);
    setDiagrams((prev) => mergeDiagramListMonotonic(prev, latest, formatFilterRef.current));
    selectionSeqRef.current += 1;
    editRevRef.current += 1;
    setViewError(null);
    setViewStatus(null);
    commitEditor(reloadLatestInEditor(entry, latest));
  };

  return {
    diagrams,
    totalCount,
    hasMore,
    loadingMore,
    formatFilter,
    selectedId,
    selected: editor?.server ?? null,
    creating: mutations.creating,
    draft,
    dirty: editor?.dirty ?? false,
    saving: mutations.saving,
    conflictRecord: editor?.conflictRecord ?? null,
    errorMessage: editor?.errorMessage ?? viewError,
    statusMessage: editor?.statusMessage ?? viewStatus,
    preview,
    updateDraft,
    applyDiagramToEditor,
    handleCreate: mutations.handleCreate,
    handleSaveSelected: mutations.handleSaveSelected,
    handleDeleteSelected: mutations.handleDeleteSelected,
    handleLoadMore,
    changeFilter,
    refresh,
    reloadLatest,
  };
}
