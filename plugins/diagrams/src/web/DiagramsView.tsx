import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { CreateDiagramInput, DiagramFormat, DiagramRecord } from "../schema.ts";
import { createDiagramsClient, DiagramsApiError } from "./client.ts";
import { DiagramCreateForm } from "./DiagramCreateForm.tsx";
import { DiagramEditorPane } from "./DiagramEditorPane.tsx";
import { DiagramHeaderBar, DiagramListPanel } from "./DiagramListPanel.tsx";
import {
  clearKnownDiagramVersion,
  enqueueDiagramWrite,
  getKnownDiagramVersion,
  notifyDiagramsMutationSettled,
  seedKnownDiagramVersion,
  setKnownDiagramVersion,
  subscribeDiagramsMutationSettled,
  syncDiagramsAuthScope,
} from "./queue.ts";
import { useDiagramPreview } from "./useDiagramPreview.ts";

export interface DiagramsViewProps {
  token?: string | null;
  orgId?: string | null;
  projectId?: string | null;
}

let nextMountId = 1;

export function DiagramsView({ token = null, projectId = null }: DiagramsViewProps) {
  const [diagrams, setDiagrams] = useState<DiagramRecord[]>([]);
  const [totalCount, setTotalCount] = useState(0);
  const [formatFilter, setFormatFilter] = useState<"" | DiagramFormat>("");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);

  const [draft, setDraft] = useState<{
    title: string;
    format: DiagramFormat;
    description: string;
    source: string;
  }>({ title: "", format: "mermaid", description: "", source: "" });
  const [dirty, setDirty] = useState(false);
  const [savingCount, setSavingCount] = useState(0);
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
  dirtyRef.current = dirty;

  const activeSelectionRef = useRef<{ ownerKey: string; diagramId: string | null; seq: number }>({
    ownerKey: "",
    diagramId: null,
    seq: 0,
  });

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
    (
      patch: Partial<{ title: string; format: DiagramFormat; description: string; source: string }>,
    ) => {
      editRevisionRef.current += 1;
      setDraft((prev) => ({ ...prev, ...patch }));
      setDirty(true);
      setStatusMessage(null);
    },
    [],
  );

  const applyDiagramToEditor = useCallback((record: DiagramRecord | null) => {
    activeSelectionRef.current = {
      ownerKey: ownerKeyRef.current,
      diagramId: record?.id ?? null,
      seq: activeSelectionRef.current.seq + 1,
    };
    editRevisionRef.current += 1;
    setSelectedId(record?.id ?? null);
    setDraft({
      title: record?.title ?? "",
      format: record?.format ?? "mermaid",
      description: record?.description ?? "",
      source: record?.source ?? "",
    });
    setDirty(false);
    setConflictRecord(null);
    setStatusMessage(null);
    setErrorMessage(null);
  }, []);

  const fetchDiagrams = useCallback(
    async (targetFilter?: "" | DiagramFormat): Promise<void> => {
      if (!token || !projectId) return;
      const effectiveFilter = targetFilter ?? formatFilterRef.current;
      const expectedOwner = `${token}\0${projectId}`;
      const seq = ++listSeqRef.current;
      const startGen = mutationGenRef.current;

      const data = await client.listDiagrams(projectId, {
        format: effectiveFilter || undefined,
      });
      if (
        ownerKeyRef.current !== expectedOwner ||
        listSeqRef.current !== seq ||
        mutationGenRef.current !== startGen
      ) {
        return;
      }

      for (const item of data.diagrams) {
        seedKnownDiagramVersion(token, projectId, item.id, item.version);
      }
      setDiagrams(data.diagrams);
      setTotalCount(data.totalCount);

      const currentSelId = activeSelectionRef.current.diagramId;
      const matched = currentSelId ? data.diagrams.find((d) => d.id === currentSelId) : undefined;
      if (matched) {
        if (!dirtyRef.current) {
          setDraft({
            title: matched.title,
            format: matched.format,
            description: matched.description,
            source: matched.source,
          });
        }
      } else {
        applyDiagramToEditor(data.diagrams[0] ?? null);
      }
    },
    [applyDiagramToEditor, client, projectId, token],
  );

  useEffect(() => {
    syncDiagramsAuthScope(token);
    listSeqRef.current += 1;
    activeSelectionRef.current = {
      ownerKey,
      diagramId: null,
      seq: activeSelectionRef.current.seq + 1,
    };
    setDiagrams([]);
    setTotalCount(0);
    setSelectedId(null);
    setDraft({ title: "", format: "mermaid", description: "", source: "" });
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

  const handleCreate = useCallback(
    async (input: CreateDiagramInput): Promise<boolean> => {
      if (!token || !projectId) return false;
      const expectedOwner = `${token}\0${projectId}`;
      const submittedSelSeq = activeSelectionRef.current.seq;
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

      setKnownDiagramVersion(token, projectId, created.id, created.version);
      if (ownerKeyRef.current === expectedOwner) mutationGenRef.current += 1;
      notifyDiagramsMutationSettled(token, projectId, mountIdRef.current, created.id);

      if (ownerKeyRef.current === expectedOwner) {
        setCreating(false);
        const matchesFilter =
          !formatFilterRef.current || formatFilterRef.current === created.format;
        if (matchesFilter) {
          setDiagrams((prev) => [created, ...prev.filter((d) => d.id !== created.id)]);
          setTotalCount((c) => c + 1);
          if (activeSelectionRef.current.seq === submittedSelSeq) {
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
    [applyDiagramToEditor, client, fetchDiagrams, projectId, token],
  );

  const handleSaveSelected = async () => {
    if (!token || !projectId || !selectedId) return;
    const targetId = selectedId;
    const expectedOwner = `${token}\0${projectId}`;
    const submittedSelSeq = activeSelectionRef.current.seq;
    const submittedEditRev = editRevisionRef.current;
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

    let updated: DiagramRecord;
    try {
      updated = await enqueueDiagramWrite(token, projectId, targetId, () => {
        const expectedVersion = getKnownDiagramVersion(token, projectId, targetId);
        return client.updateDiagram(targetId, {
          ...patch,
          ...(expectedVersion !== undefined ? { expectedVersion } : {}),
        });
      });
    } catch (err) {
      if (ownerKeyRef.current === expectedOwner) {
        setSavingCount((c) => Math.max(0, c - 1));
        if (err instanceof DiagramsApiError && err.status === 409 && err.current) {
          if (activeSelectionRef.current.diagramId === targetId) {
            setConflictRecord(err.current);
          }
          setErrorMessage(`Save conflict: ${err.message}`);
        } else {
          setErrorMessage(
            `Save diagram failed: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
      return;
    }

    setKnownDiagramVersion(token, projectId, targetId, updated.version);
    if (ownerKeyRef.current === expectedOwner) mutationGenRef.current += 1;
    notifyDiagramsMutationSettled(token, projectId, mountIdRef.current, targetId);

    if (ownerKeyRef.current === expectedOwner) {
      setSavingCount((c) => Math.max(0, c - 1));
      setDiagrams((prev) => prev.map((d) => (d.id === updated.id ? updated : d)));
      if (
        activeSelectionRef.current.seq === submittedSelSeq &&
        activeSelectionRef.current.diagramId === targetId &&
        editRevisionRef.current === submittedEditRev
      ) {
        setDirty(false);
        setConflictRecord(null);
        setStatusMessage(`Saved "${updated.title}" (v${updated.version})`);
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

    clearKnownDiagramVersion(token, projectId, targetId);
    if (ownerKeyRef.current === expectedOwner) mutationGenRef.current += 1;
    notifyDiagramsMutationSettled(token, projectId, mountIdRef.current, targetId);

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

  if (!token || !projectId) {
    return (
      <div data-testid="diagrams-view" style={{ padding: 16, color: "#6b7280" }}>
        Select a project to manage diagrams.
      </div>
    );
  }

  const selected = diagrams.find((d) => d.id === selectedId) ?? null;

  return (
    <div
      data-testid="diagrams-view"
      style={{ padding: 16, display: "grid", gap: 14, maxWidth: 1120 }}
    >
      <DiagramHeaderBar
        totalCount={totalCount}
        formatFilter={formatFilter}
        errorMessage={errorMessage}
        statusMessage={statusMessage}
        onChangeFilter={(next) => {
          formatFilterRef.current = next;
          setFormatFilter(next);
          void fetchDiagrams(next).catch((err) => {
            setErrorMessage(err instanceof Error ? err.message : "Failed to filter diagrams");
          });
        }}
        onRefresh={() => {
          void fetchDiagrams().catch((err) => {
            setErrorMessage(err instanceof Error ? err.message : "Failed to refresh diagrams");
          });
        }}
      />

      <DiagramCreateForm creating={creating} onCreate={handleCreate} />

      <div style={{ display: "grid", gridTemplateColumns: "240px 1fr", gap: 16 }}>
        <DiagramListPanel
          diagrams={diagrams}
          selectedId={selectedId}
          onSelect={applyDiagramToEditor}
        />
        {selected ? (
          <DiagramEditorPane
            selected={selected}
            title={draft.title}
            format={draft.format}
            description={draft.description}
            source={draft.source}
            dirty={dirty}
            saving={savingCount > 0}
            previewSvg={preview.svg}
            previewLoading={preview.loading}
            previewError={preview.error}
            conflictRecord={conflictRecord}
            onChangeTitle={(title) => updateDraft({ title })}
            onChangeFormat={(format) => updateDraft({ format })}
            onChangeDescription={(description) => updateDraft({ description })}
            onChangeSource={(source) => updateDraft({ source })}
            onSave={() => {
              void handleSaveSelected();
            }}
            onDelete={() => {
              void handleDeleteSelected();
            }}
            onRenderNow={() => {
              void preview.renderNow(draft.format, draft.source);
            }}
            onReloadLatest={(latest) => {
              setKnownDiagramVersion(token, projectId, latest.id, latest.version);
              setDiagrams((prev) => prev.map((d) => (d.id === latest.id ? latest : d)));
              applyDiagramToEditor(latest);
            }}
          />
        ) : (
          <div style={{ color: "#6b7280", padding: 16 }}>
            Select or create a diagram to edit and preview.
          </div>
        )}
      </div>
    </div>
  );
}
