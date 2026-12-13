import type { Dispatch, MutableRefObject, SetStateAction } from "react";
import { useCallback } from "react";
import {
  DEFAULT_DIAGRAMS_LIMIT,
  type DiagramFormat,
  type DiagramRecord,
  MAX_DIAGRAMS_LIMIT,
} from "../schema.ts";
import { DiagramsApiError, type DiagramsClient } from "./client.ts";
import {
  type EditorSnapshot,
  pageHasFilterFormatMismatch,
  reconcileServerRecordInEditor,
} from "./diagram-machine.ts";
import { getOrCreateDiagramEntry, upgradeDiagramWithKnownServer } from "./queue.ts";

export interface ApplyDiagramOptions {
  keepViewStatus?: boolean;
}

export interface DiagramsListDeps {
  token: string | null;
  projectId: string | null;
  client: DiagramsClient;
  mountedRef: MutableRefObject<boolean>;
  ownerKeyRef: MutableRefObject<string>;
  formatFilterRef: MutableRefObject<"" | DiagramFormat>;
  editorRef: MutableRefObject<EditorSnapshot | null>;
  listSeqRef: MutableRefObject<number>;
  mutationGenRef: MutableRefObject<number>;
  hasLoadedListRef: MutableRefObject<boolean>;
  pendingFilterChangeRef: MutableRefObject<boolean>;
  selectionSeqRef: MutableRefObject<number>;
  loadedLimitRef: MutableRefObject<number>;
  hasMore: boolean;
  loadingMore: boolean;
  commitEditor: (next: EditorSnapshot | null) => void;
  applyDiagramToEditor: (record: DiagramRecord | null, options?: ApplyDiagramOptions) => void;
  setDiagrams: Dispatch<SetStateAction<DiagramRecord[]>>;
  setTotalCount: Dispatch<SetStateAction<number>>;
  setHasMore: Dispatch<SetStateAction<boolean>>;
  setLoadingMore: Dispatch<SetStateAction<boolean>>;
  setViewError: Dispatch<SetStateAction<string | null>>;
}

export function useDiagramsList(deps: DiagramsListDeps) {
  const {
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
  } = deps;

  const reconcileSelectionWithPage = useCallback(
    async (
      expectedOwner: string,
      seq: number,
      startGen: number,
      pageItems: DiagramRecord[],
      pageHasMore: boolean,
      effectiveFilter: "" | DiagramFormat,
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
        applyDiagramToEditor(pageItems[0] ?? null, { keepViewStatus: !filterChanged });
        return;
      }

      const matched = pageItems.find((d) => d.id === currentEditor.diagramId);
      if (matched) {
        const entry = getOrCreateDiagramEntry(token, projectId, matched.id);
        commitEditor(reconcileServerRecordInEditor(entry, currentEditor, matched));
        return;
      }

      // Decoupled editor ownership (R2 P1 #1): never discard a dirty draft or in-flight save
      // just because the selected diagram fell outside the current page window or format filter.
      if (currentEditor.dirty || currentEditor.awaitingOpId !== null) return;

      if (filterChanged || (effectiveFilter && currentEditor.server.format !== effectiveFilter)) {
        applyDiagramToEditor(pageItems[0] ?? null, { keepViewStatus: !filterChanged });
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
            applyDiagramToEditor(pageItems[0] ?? null, { keepViewStatus: true });
          }
        }
        return;
      }

      applyDiagramToEditor(pageItems[0] ?? null, { keepViewStatus: true });
    },
    [
      applyDiagramToEditor,
      client,
      commitEditor,
      editorRef,
      listSeqRef,
      mountedRef,
      mutationGenRef,
      ownerKeyRef,
      projectId,
      selectionSeqRef,
      token,
    ],
  );

  const fetchDiagrams = useCallback(
    async (targetFilter?: "" | DiagramFormat, retriedFormatMismatch = false): Promise<void> => {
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
        // R6 P2 #3 + R8 P2: A concurrent write (same-mount or cross-mount) invalidated this
        // latest list request. Re-fetch so the active filter/list never stalls on a stale GET.
        return fetchDiagrams();
      }

      const upgraded = data.diagrams.map((d) => upgradeDiagramWithKnownServer(token, projectId, d));
      if (pageHasFilterFormatMismatch(upgraded, effectiveFilter) && !retriedFormatMismatch) {
        return fetchDiagrams(undefined, true);
      }
      const filteredUpgraded = effectiveFilter
        ? upgraded.filter((d) => d.format === effectiveFilter)
        : upgraded;

      const filterChanged = targetFilter !== undefined || pendingFilterChangeRef.current;
      pendingFilterChangeRef.current = false;
      hasLoadedListRef.current = true;
      setDiagrams(filteredUpgraded);
      setTotalCount(data.totalCount);
      setHasMore(data.hasMore);
      await reconcileSelectionWithPage(
        expectedOwner,
        seq,
        startGen,
        filteredUpgraded,
        data.hasMore,
        effectiveFilter,
        filterChanged,
      );
    },
    [
      client,
      formatFilterRef,
      hasLoadedListRef,
      listSeqRef,
      loadedLimitRef,
      mountedRef,
      mutationGenRef,
      ownerKeyRef,
      pendingFilterChangeRef,
      projectId,
      reconcileSelectionWithPage,
      setDiagrams,
      setHasMore,
      setTotalCount,
      token,
    ],
  );

  const handleLoadMore = useCallback(async () => {
    if (!token || !projectId || loadingMore || !hasMore) return;
    const expectedOwner = `${token}\0${projectId}`;
    const effectiveFilter = formatFilterRef.current;
    const seq = ++listSeqRef.current;
    const startGen = mutationGenRef.current;
    const nextLimit = Math.min(MAX_DIAGRAMS_LIMIT, loadedLimitRef.current + DEFAULT_DIAGRAMS_LIMIT);
    setLoadingMore(true);
    setViewError(null);
    try {
      const data = await client.listDiagrams(projectId, {
        limit: nextLimit,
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
        loadedLimitRef.current = nextLimit;
        await fetchDiagrams();
        return;
      }
      loadedLimitRef.current = nextLimit;
      const upgraded = data.diagrams.map((d) => upgradeDiagramWithKnownServer(token, projectId, d));
      if (pageHasFilterFormatMismatch(upgraded, effectiveFilter)) {
        await fetchDiagrams(undefined, true);
        return;
      }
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
        effectiveFilter,
        false,
      );
    } catch (err) {
      if (mountedRef.current && ownerKeyRef.current === expectedOwner) {
        setViewError(err instanceof Error ? err.message : "Failed to load more diagrams");
      }
    } finally {
      if (mountedRef.current && ownerKeyRef.current === expectedOwner) setLoadingMore(false);
    }
  }, [
    client,
    fetchDiagrams,
    formatFilterRef,
    hasLoadedListRef,
    hasMore,
    listSeqRef,
    loadedLimitRef,
    loadingMore,
    mountedRef,
    mutationGenRef,
    ownerKeyRef,
    projectId,
    reconcileSelectionWithPage,
    setDiagrams,
    setHasMore,
    setLoadingMore,
    setTotalCount,
    setViewError,
    token,
  ]);

  return { fetchDiagrams, handleLoadMore };
}
