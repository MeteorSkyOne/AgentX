import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  DEFAULT_DIAGRAMS_LIMIT,
  type DiagramFormat,
  type DiagramRecord,
  MAX_DIAGRAMS_LIMIT,
} from "../schema.ts";
import { createDiagramsClient, DiagramsApiError } from "./client.ts";
import {
  type DiagramDraftSnapshot,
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
  upgradeDiagramWithKnownServer,
} from "./queue.ts";
import { useDiagramPreview } from "./useDiagramPreview.ts";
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
    (record: DiagramRecord | null) => {
      selectionSeqRef.current += 1;
      editRevRef.current += 1;
      setViewError(null);
      setViewStatus(null);
      if (!record || !token || !projectId) {
        commitEditor(null);
        return;
      }
      const entry = getOrCreateDiagramEntry(token, projectId, record.id);
      commitEditor(selectDiagramInEditor(entry, record));
    },
    [commitEditor, projectId, token],
  );

  const reconcileSelectionWithPage = useCallback(
    async (
      expectedOwner: string,
      seq: number,
      startGen: number,
      pageItems: DiagramRecord[],
      pageHasMore: boolean,
      filterChanged: boolean,
    ) => {
      const isRequestCurrent = () =>
        mountedRef.current &&
        ownerKeyRef.current === expectedOwner &&
        listSeqRef.current === seq &&
        mutationGenRef.current === startGen;

      if (!isRequestCurrent() || !token || !projectId) return;

      const currentEditor = editorRef.current;
      if (!currentEditor) {
        applyDiagramToEditor(pageItems[0] ?? null);
        return;
      }

      const matched = pageItems.find((d) => d.id === currentEditor.diagramId);
      if (matched) {
        const entry = getOrCreateDiagramEntry(token, projectId, matched.id);
        commitEditor(reconcileServerRecordInEditor(entry, currentEditor, matched));
        return;
      }

      // Decoupled editor ownership (R2 P1 #1): never discard a dirty draft just because the
      // selected diagram fell outside the current page window or active format filter.
      if (currentEditor.dirty) return;

      if (filterChanged) {
        applyDiagramToEditor(pageItems[0] ?? null);
        return;
      }

      // Clean editor not present in current page: distinguish pagination-invisible from deleted,
      // enforcing listSeqRef, mutationGenRef, and monotonic version guards (R3 P1 #1).
      if (pageHasMore) {
        const checkSeq = selectionSeqRef.current;
        const targetId = currentEditor.diagramId;
        try {
          const latest = await client.getDiagram(targetId);
          if (
            !isRequestCurrent() ||
            selectionSeqRef.current !== checkSeq ||
            editorRef.current?.diagramId !== targetId
          ) {
            return;
          }
          const entry = getOrCreateDiagramEntry(token, projectId, latest.id);
          commitEditor(reconcileServerRecordInEditor(entry, editorRef.current, latest));
        } catch (err) {
          if (
            err instanceof DiagramsApiError &&
            err.status === 404 &&
            isRequestCurrent() &&
            selectionSeqRef.current === checkSeq &&
            editorRef.current?.diagramId === targetId &&
            !editorRef.current.dirty
          ) {
            applyDiagramToEditor(pageItems[0] ?? null);
          }
        }
        return;
      }

      applyDiagramToEditor(pageItems[0] ?? null);
    },
    [applyDiagramToEditor, client, commitEditor, projectId, token],
  );

  const fetchDiagrams = useCallback(
    async (targetFilter?: "" | DiagramFormat): Promise<void> => {
      if (!token || !projectId) return;
      const effectiveFilter = targetFilter ?? formatFilterRef.current;
      const expectedOwner = `${token}\0${projectId}`;
      const seq = ++listSeqRef.current;
      const startGen = mutationGenRef.current;
      if (targetFilter !== undefined) {
        loadedLimitRef.current = DEFAULT_DIAGRAMS_LIMIT;
      }

      const data = await client.listDiagrams(projectId, {
        limit: loadedLimitRef.current,
        offset: 0,
        format: effectiveFilter || undefined,
      });
      if (
        !mountedRef.current ||
        ownerKeyRef.current !== expectedOwner ||
        listSeqRef.current !== seq
      ) {
        return;
      }
      if (mutationGenRef.current !== startGen) {
        // R6 P2 #3: A concurrent write invalidated this latest list request (e.g., format filter
        // switch interleaved with PATCH). Re-fetch so the active filter/list never stalls stale.
        return fetchDiagrams();
      }

      const filterChanged = targetFilter !== undefined || pendingFilterChangeRef.current;
      pendingFilterChangeRef.current = false;
      const upgraded = data.diagrams.map((d) => upgradeDiagramWithKnownServer(token, projectId, d));
      hasLoadedListRef.current = true;
      setDiagrams(upgraded);
      setTotalCount(data.totalCount);
      setHasMore(data.hasMore);
      await reconcileSelectionWithPage(
        expectedOwner,
        seq,
        startGen,
        upgraded,
        data.hasMore,
        filterChanged,
      );
    },
    [client, projectId, reconcileSelectionWithPage, token],
  );

  const handleLoadMore = useCallback(async () => {
    if (!token || !projectId || loadingMore || !hasMore) return;
    const expectedOwner = `${token}\0${projectId}`;
    const seq = ++listSeqRef.current;
    const startGen = mutationGenRef.current;
    const nextLimit = Math.min(MAX_DIAGRAMS_LIMIT, loadedLimitRef.current + DEFAULT_DIAGRAMS_LIMIT);
    setLoadingMore(true);
    setViewError(null);
    try {
      const data = await client.listDiagrams(projectId, {
        limit: nextLimit,
        offset: 0,
        format: formatFilterRef.current || undefined,
      });
      if (
        !mountedRef.current ||
        ownerKeyRef.current !== expectedOwner ||
        listSeqRef.current !== seq
      ) {
        return;
      }
      if (mutationGenRef.current !== startGen) {
        loadedLimitRef.current = nextLimit;
        await fetchDiagrams();
        return;
      }
      loadedLimitRef.current = nextLimit;
      const upgraded = data.diagrams.map((d) => upgradeDiagramWithKnownServer(token, projectId, d));
      hasLoadedListRef.current = true;
      setDiagrams(upgraded);
      setTotalCount(data.totalCount);
      setHasMore(data.hasMore);
      await reconcileSelectionWithPage(expectedOwner, seq, startGen, upgraded, data.hasMore, false);
    } catch (err) {
      if (mountedRef.current && ownerKeyRef.current === expectedOwner) {
        setViewError(err instanceof Error ? err.message : "Failed to load more diagrams");
      }
    } finally {
      if (mountedRef.current && ownerKeyRef.current === expectedOwner) setLoadingMore(false);
    }
  }, [client, fetchDiagrams, hasMore, loadingMore, projectId, reconcileSelectionWithPage, token]);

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
        // R5 P2 #1: If the initial list GET has not settled yet, do NOT invalidate it or render a
        // partial 1-item list with totalCount=0. The module entry already recorded event.updated
        // and fetchDiagrams() will monotonically merge it with the full page snapshot.
        if (!hasLoadedListRef.current) {
          return false;
        }
        mutationGenRef.current += 1;
        setDiagrams((prev) =>
          mergeDiagramListMonotonic(prev, event.updated, formatFilterRef.current),
        );
        const entry = getOrCreateDiagramEntry(token, projectId, event.diagramId);
        const res = projectSaveSuccessToEditor(
          entry,
          editorRef.current,
          event.opId,
          event.chainId,
          event.sentExpectedVersion,
          event.updated,
        );
        if (res.nextEditor !== editorRef.current) {
          commitEditor(res.nextEditor);
        }
        return res.handled;
      }

      if (event.kind === "save_failed") {
        if (hasLoadedListRef.current && event.failure.isConflict && event.failure.current) {
          const current = event.failure.current;
          setDiagrams((prev) => mergeDiagramListMonotonic(prev, current, formatFilterRef.current));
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
