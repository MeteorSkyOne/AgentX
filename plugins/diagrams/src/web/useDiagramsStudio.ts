import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  DEFAULT_DIAGRAMS_LIMIT,
  type DiagramFormat,
  type DiagramRecord,
  MAX_DIAGRAMS_LIMIT,
} from "../schema.ts";
import { createDiagramsClient, DiagramsApiError } from "./client.ts";
import {
  clearSelfSavedVersionTransitions,
  getInFlightDiagramSave,
  nextDiagramEditChainId,
  subscribeDiagramsMutationSettled,
  syncDiagramsAuthScope,
} from "./queue.ts";
import { useDiagramPreview } from "./useDiagramPreview.ts";
import { useDiagramsMutations } from "./useDiagramsMutations.ts";

export interface DiagramDraftState {
  title: string;
  format: DiagramFormat;
  description: string;
  source: string;
}

const EMPTY_DRAFT: DiagramDraftState = {
  title: "",
  format: "mermaid",
  description: "",
  source: "",
};
let nextMountId = 1;

export function useDiagramsStudio(token: string | null, projectId: string | null) {
  const [diagrams, setDiagrams] = useState<DiagramRecord[]>([]);
  const [totalCount, setTotalCount] = useState(0);
  const [hasMore, setHasMore] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [formatFilter, setFormatFilter] = useState<"" | DiagramFormat>("");
  const [selectedRecord, setSelectedRecord] = useState<DiagramRecord | null>(null);
  const [draft, setDraft] = useState<DiagramDraftState>(EMPTY_DRAFT);
  const [dirty, setDirty] = useState(false);
  const [conflictRecord, setConflictRecord] = useState<DiagramRecord | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);

  const mountIdRef = useRef(0);
  if (mountIdRef.current === 0) mountIdRef.current = nextMountId++;

  const ownerKey = token && projectId ? `${token}\0${projectId}` : "";
  const ownerKeyRef = useRef(ownerKey);
  ownerKeyRef.current = ownerKey;

  const formatFilterRef = useRef(formatFilter);
  formatFilterRef.current = formatFilter;

  const listSeqRef = useRef(0);
  const mutationGenRef = useRef(0);
  const editRevisionRef = useRef(0);
  const dirtyRef = useRef(false);
  const draftBaseVersionRef = useRef<number | null>(null);
  const draftChainIdRef = useRef(0);
  const loadedLimitRef = useRef(DEFAULT_DIAGRAMS_LIMIT);
  const selectedRecordRef = useRef<DiagramRecord | null>(null);
  const activeSelectionRef = useRef<{ ownerKey: string; diagramId: string | null; seq: number }>({
    ownerKey: "",
    diagramId: null,
    seq: 0,
  });

  const selectedId = selectedRecord?.id ?? null;

  const client = useMemo(() => createDiagramsClient(() => token), [token]);
  const preview = useDiagramPreview({
    client,
    token,
    projectId,
    selectedId,
    format: draft.format,
    source: draft.source,
  });

  const updateDraft = useCallback((patch: Partial<DiagramDraftState>) => {
    editRevisionRef.current += 1;
    dirtyRef.current = true;
    setDraft((prev) => ({ ...prev, ...patch }));
    setDirty(true);
    setStatusMessage(null);
  }, []);

  const applyDiagramToEditor = useCallback(
    (record: DiagramRecord | null) => {
      selectedRecordRef.current = record;
      activeSelectionRef.current = {
        ownerKey: ownerKeyRef.current,
        diagramId: record?.id ?? null,
        seq: activeSelectionRef.current.seq + 1,
      };
      editRevisionRef.current += 1;
      dirtyRef.current = false;
      setSelectedRecord(record);

      const pending =
        record && token && projectId ? getInFlightDiagramSave(token, projectId, record.id) : null;
      if (record && pending && pending.baseVersion >= record.version) {
        // Reopening a diagram with an in-flight save from this client inherits its edit chain
        // and hydrates its submitted draft so subsequent edits never overwrite confirmed fields.
        draftChainIdRef.current = pending.chainId;
        draftBaseVersionRef.current = pending.baseVersion;
        setDraft({ ...pending.draft });
      } else {
        draftChainIdRef.current = nextDiagramEditChainId();
        draftBaseVersionRef.current = record?.version ?? null;
        setDraft(
          record
            ? {
                title: record.title,
                format: record.format,
                description: record.description,
                source: record.source,
              }
            : EMPTY_DRAFT,
        );
      }

      setDirty(false);
      setConflictRecord(null);
      setStatusMessage(null);
      setErrorMessage(null);
    },
    [projectId, token],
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
        ownerKeyRef.current === expectedOwner &&
        listSeqRef.current === seq &&
        mutationGenRef.current === startGen;

      if (!isRequestCurrent()) return;

      const currentSel = selectedRecordRef.current;
      if (!currentSel) {
        applyDiagramToEditor(pageItems[0] ?? null);
        return;
      }

      const hasPendingSaveCovering = (version: number): boolean => {
        if (!token || !projectId) return false;
        const pending = getInFlightDiagramSave(token, projectId, currentSel.id);
        return Boolean(pending && pending.baseVersion >= version);
      };

      const matched = pageItems.find((d) => d.id === currentSel.id);
      if (matched) {
        const currentVersion = selectedRecordRef.current?.version ?? 0;
        if (matched.version >= currentVersion) {
          selectedRecordRef.current = matched;
          setSelectedRecord(matched);
          if (!dirtyRef.current && !hasPendingSaveCovering(matched.version)) {
            draftBaseVersionRef.current = matched.version;
            setDraft({
              title: matched.title,
              format: matched.format,
              description: matched.description,
              source: matched.source,
            });
          }
        }
        return;
      }

      // Decoupled editor ownership (R2 P1 #1): never discard a dirty draft just because the
      // selected diagram fell outside the current page window or active format filter.
      if (dirtyRef.current) return;

      if (filterChanged) {
        applyDiagramToEditor(pageItems[0] ?? null);
        return;
      }

      // Clean editor not present in current page: distinguish pagination-invisible from deleted,
      // while enforcing listSeqRef, mutationGenRef, and monotonic version guards (R3 P1 #1).
      if (pageHasMore) {
        const checkSeq = activeSelectionRef.current.seq;
        try {
          const latest = await client.getDiagram(currentSel.id);
          if (
            !isRequestCurrent() ||
            activeSelectionRef.current.seq !== checkSeq ||
            activeSelectionRef.current.diagramId !== currentSel.id
          ) {
            return;
          }
          const currentVersion = selectedRecordRef.current?.version ?? 0;
          if (latest.version < currentVersion) return;

          selectedRecordRef.current = latest;
          setSelectedRecord(latest);
          if (!dirtyRef.current && !hasPendingSaveCovering(latest.version)) {
            draftBaseVersionRef.current = latest.version;
            setDraft({
              title: latest.title,
              format: latest.format,
              description: latest.description,
              source: latest.source,
            });
          }
        } catch (err) {
          if (
            err instanceof DiagramsApiError &&
            err.status === 404 &&
            isRequestCurrent() &&
            activeSelectionRef.current.seq === checkSeq &&
            activeSelectionRef.current.diagramId === currentSel.id &&
            !dirtyRef.current
          ) {
            applyDiagramToEditor(pageItems[0] ?? null);
          }
        }
        return;
      }

      applyDiagramToEditor(pageItems[0] ?? null);
    },
    [applyDiagramToEditor, client, projectId, token],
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
        ownerKeyRef.current !== expectedOwner ||
        listSeqRef.current !== seq ||
        mutationGenRef.current !== startGen
      ) {
        return;
      }

      setDiagrams(data.diagrams);
      setTotalCount(data.totalCount);
      setHasMore(data.hasMore);
      await reconcileSelectionWithPage(
        expectedOwner,
        seq,
        startGen,
        data.diagrams,
        data.hasMore,
        targetFilter !== undefined,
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
    setErrorMessage(null);
    try {
      const data = await client.listDiagrams(projectId, {
        limit: nextLimit,
        offset: 0,
        format: formatFilterRef.current || undefined,
      });
      if (
        ownerKeyRef.current !== expectedOwner ||
        listSeqRef.current !== seq ||
        mutationGenRef.current !== startGen
      ) {
        return;
      }
      loadedLimitRef.current = nextLimit;
      setDiagrams(data.diagrams);
      setTotalCount(data.totalCount);
      setHasMore(data.hasMore);
      await reconcileSelectionWithPage(
        expectedOwner,
        seq,
        startGen,
        data.diagrams,
        data.hasMore,
        false,
      );
    } catch (err) {
      if (ownerKeyRef.current === expectedOwner) {
        setErrorMessage(err instanceof Error ? err.message : "Failed to load more diagrams");
      }
    } finally {
      if (ownerKeyRef.current === expectedOwner) setLoadingMore(false);
    }
  }, [client, hasMore, loadingMore, projectId, reconcileSelectionWithPage, token]);

  useEffect(() => {
    syncDiagramsAuthScope(token);
    listSeqRef.current += 1;
    loadedLimitRef.current = DEFAULT_DIAGRAMS_LIMIT;
    selectedRecordRef.current = null;
    draftBaseVersionRef.current = null;
    draftChainIdRef.current = nextDiagramEditChainId();
    dirtyRef.current = false;
    activeSelectionRef.current = {
      ownerKey,
      diagramId: null,
      seq: activeSelectionRef.current.seq + 1,
    };
    setDiagrams([]);
    setTotalCount(0);
    setHasMore(false);
    setLoadingMore(false);
    setSelectedRecord(null);
    setDraft(EMPTY_DRAFT);
    setDirty(false);
    setConflictRecord(null);
    setErrorMessage(null);
    setStatusMessage(null);

    if (!token || !projectId) return;
    const expectedOwner = `${token}\0${projectId}`;
    void fetchDiagrams().catch((err) => {
      if (ownerKeyRef.current === expectedOwner) {
        setErrorMessage(err instanceof Error ? err.message : "Failed to load diagrams");
      }
    });

    return subscribeDiagramsMutationSettled(token, projectId, (originMountId) => {
      if (originMountId !== mountIdRef.current) {
        void fetchDiagrams().catch(() => {});
      }
    });
  }, [fetchDiagrams, ownerKey, projectId, token]);

  const mutations = useDiagramsMutations({
    token,
    projectId,
    selectedId,
    draft,
    client,
    mountId: mountIdRef.current,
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
  });

  const changeFilter = (next: "" | DiagramFormat) => {
    formatFilterRef.current = next;
    setFormatFilter(next);
    void fetchDiagrams(next).catch((err) => {
      setErrorMessage(err instanceof Error ? err.message : "Failed to filter diagrams");
    });
  };

  const refresh = () => {
    void fetchDiagrams().catch((err) => {
      setErrorMessage(err instanceof Error ? err.message : "Failed to refresh diagrams");
    });
  };

  const reloadLatest = (latest: DiagramRecord) => {
    if (token && projectId) {
      clearSelfSavedVersionTransitions(token, projectId, latest.id);
    }
    setDiagrams((prev) => prev.map((d) => (d.id === latest.id ? latest : d)));
    applyDiagramToEditor(latest);
  };

  return {
    diagrams,
    totalCount,
    hasMore,
    loadingMore,
    formatFilter,
    selectedId,
    selected: selectedRecord,
    creating: mutations.creating,
    draft,
    dirty,
    saving: mutations.saving,
    conflictRecord,
    errorMessage,
    statusMessage,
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
