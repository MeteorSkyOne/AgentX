import { describe, expect, test } from "bun:test";
import type { DiagramRecord } from "../src/schema.ts";
import {
  createEmptyDiagramEntry,
  didFilterMembershipChange,
  type EditorSnapshot,
  editEditorDraft,
  mergeDiagramListMonotonic,
  mergeWithKnownServer,
  nextDiagramSaveOpId,
  pageHasFilterFormatMismatch,
  reconcileServerRecordInEditor,
  reloadLatestInEditor,
  resolveEntryExpectedVersion,
  selectDiagramInEditor,
  settleSaveFailure,
  settleSaveSuccess,
  submitEditorSave,
} from "../src/web/diagram-machine.ts";

function requireEditor(editor: EditorSnapshot | null): EditorSnapshot {
  if (!editor) throw new Error("Expected non-null editor snapshot");
  return editor;
}

function makeRecord(overrides: Partial<DiagramRecord> = {}): DiagramRecord {
  return {
    id: "dgm_a",
    orgId: "org_1",
    projectId: "prj_1",
    title: "Diagram A",
    format: "mermaid",
    source: "graph TD\nA --> B",
    description: "",
    version: 1,
    createdBy: "usr_1",
    updatedBy: "usr_1",
    createdAt: 1000,
    updatedAt: 1000,
    ...overrides,
  };
}

describe("@agentx/plugin-diagrams pure editor state machine (R1-R5 invariants)", () => {
  test("R5 P1 #1 (twice.py): consecutive saves + A->B->A reopen + op1 success + Refresh + rename + op2 success preserves Second --> Body", () => {
    const entryA = createEmptyDiagramEntry();
    const entryB = createEmptyDiagramEntry();
    const recA1 = makeRecord({ id: "dgm_a", version: 1, source: "graph TD\nA --> B" });
    const recB1 = makeRecord({ id: "dgm_b", title: "Diagram B", version: 1 });

    // 1. Open A (v1), edit to First --> Body, submit op1
    let editor = selectDiagramInEditor(entryA, recA1);
    editor = editEditorDraft(editor, { source: "graph TD\nFirst --> Body" });
    const op1Id = nextDiagramSaveOpId();
    const sub1 = submitEditorSave(entryA, editor, op1Id, editor.draft);
    editor = sub1.nextEditor;

    // 2. Edit to Second --> Body, submit op2 (queued behind op1)
    editor = editEditorDraft(editor, { source: "graph TD\nSecond --> Body" });
    const op2Id = nextDiagramSaveOpId();
    const sub2 = submitEditorSave(entryA, editor, op2Id, editor.draft);
    editor = sub2.nextEditor;
    expect(entryA.pendingOps).toHaveLength(2);

    // 3. Switch A -> B -> A while both ops are pending -> hydrates op2 (Second --> Body)
    editor = selectDiagramInEditor(entryB, recB1);
    editor = selectDiagramInEditor(entryA, recA1);
    expect(editor.draft.source).toBe("graph TD\nSecond --> Body");
    expect(editor.awaitingOpId).toBe(op2Id);

    // 4. op1 succeeds (v1 -> v2, First --> Body) while op2 is still held before sending
    const recA2 = makeRecord({ id: "dgm_a", version: 2, source: "graph TD\nFirst --> Body" });
    const afterOp1 = settleSaveSuccess(entryA, editor, op1Id, sub1.op.chainId, 1, recA2);
    editor = requireEditor(afterOp1.nextEditor);
    // op2's effectiveExpectedVersion MUST have advanced 1 -> 2!
    expect(entryA.pendingOps).toHaveLength(1);
    expect(entryA.pendingOps[0]?.opId).toBe(op2Id);
    expect(entryA.pendingOps[0]?.effectiveExpectedVersion).toBe(2);
    expect(editor.draft.source).toBe("graph TD\nSecond --> Body");
    expect(editor.draftBaseVersion).toBe(2);

    // 5. Click Refresh (server returns v2 = First --> Body) -> MUST NOT clobber Second --> Body!
    const afterRefresh = reconcileServerRecordInEditor(entryA, editor, recA2);
    editor = requireEditor(afterRefresh);
    expect(editor.draft.source).toBe("graph TD\nSecond --> Body");
    expect(editor.draftBaseVersion).toBe(2);
    expect(editor.draftChainId).toBe(sub2.op.chainId);

    // 6. User modifies ONLY title -> keeps Second --> Body
    editor = editEditorDraft(editor, { title: "Renamed" });
    expect(editor.draft.title).toBe("Renamed");
    expect(editor.draft.source).toBe("graph TD\nSecond --> Body");
    expect(editor.dirty).toBe(true);

    // 7. op2 is released and succeeds (v2 -> v3, Second --> Body)
    const op2Expected = resolveEntryExpectedVersion(
      entryA,
      sub2.op.chainId,
      sub2.op.effectiveExpectedVersion,
    );
    expect(op2Expected).toBe(2);
    const recA3 = makeRecord({ id: "dgm_a", version: 3, source: "graph TD\nSecond --> Body" });
    const afterOp2 = settleSaveSuccess(entryA, editor, op2Id, sub2.op.chainId, op2Expected, recA3);
    editor = requireEditor(afterOp2.nextEditor);
    expect(editor.draft.title).toBe("Renamed");
    expect(editor.draft.source).toBe("graph TD\nSecond --> Body");
    expect(editor.draftBaseVersion).toBe(3);

    // 8. Save Renamed -> sends expectedVersion=3 AND source="Second --> Body"!
    const op3Id = nextDiagramSaveOpId();
    const sub3 = submitEditorSave(entryA, editor, op3Id, editor.draft);
    expect(sub3.op.effectiveExpectedVersion).toBe(3);
    expect(sub3.op.draft.title).toBe("Renamed");
    expect(sub3.op.draft.source).toBe("graph TD\nSecond --> Body");
  });

  test("R5 P1 #2 (other.py): save A -> switch B -> A fails (409 or network) -> B is unpolluted, A recovers draft/conflict across Refresh and B->A->B->A", () => {
    for (const isConflict of [true, false]) {
      const entryA = createEmptyDiagramEntry();
      const entryB = createEmptyDiagramEntry();
      const recA1 = makeRecord({ id: "dgm_a", version: 1, source: "graph TD\nA --> B" });
      const recA2 = makeRecord({
        id: "dgm_a",
        version: 2,
        source: "graph TD\nExternal --> Update",
      });
      const recB1 = makeRecord({ id: "dgm_b", title: "Diagram B", version: 1 });

      let editor = selectDiagramInEditor(entryA, recA1);
      editor = editEditorDraft(editor, { source: "graph TD\nSAVE --> THIS" });
      const op1Id = nextDiagramSaveOpId();
      const sub1 = submitEditorSave(entryA, editor, op1Id, editor.draft);
      editor = sub1.nextEditor;

      // Switch to B while A's PATCH is in flight
      editor = selectDiagramInEditor(entryB, recB1);
      expect(editor.diagramId).toBe("dgm_b");
      expect(editor.errorMessage).toBeNull();

      // A's PATCH fails while component is STILL mounted on B
      const failRes = settleSaveFailure(entryA, editor, sub1.op, "dgm_a", {
        isConflict,
        message: isConflict ? "current version is 2" : "network down",
        current: isConflict ? recA2 : undefined,
      });
      expect(failRes.handled).toBe(false);
      // B MUST remain completely unpolluted!
      expect(failRes.nextEditor?.diagramId).toBe("dgm_b");
      expect(failRes.nextEditor?.errorMessage).toBeNull();
      expect(failRes.nextEditor?.conflictRecord).toBeNull();
      expect(entryA.unhandledFailure).not.toBeNull();

      // Switch back to A -> recovers SAVE --> THIS, dirty=true, baseVersion=1, error/conflict!
      editor = selectDiagramInEditor(entryA, recA2);
      expect(editor.draft.source).toBe("graph TD\nSAVE --> THIS");
      expect(editor.draftBaseVersion).toBe(1);
      expect(editor.dirty).toBe(true);
      expect(editor.errorMessage).toContain(isConflict ? "Save conflict" : "network down");
      expect(editor.conflictRecord?.version ?? null).toBe(isConflict ? 2 : null);

      // Refresh on A -> dirty protects SAVE --> THIS!
      editor = requireEditor(reconcileServerRecordInEditor(entryA, editor, recA2));
      expect(editor.draft.source).toBe("graph TD\nSAVE --> THIS");
      expect(editor.dirty).toBe(true);

      // Switch B -> A again without resolving -> STILL recovers SAVE --> THIS!
      editor = selectDiagramInEditor(entryB, recB1);
      expect(editor.errorMessage).toBeNull();
      editor = selectDiagramInEditor(entryA, recA2);
      expect(editor.draft.source).toBe("graph TD\nSAVE --> THIS");
      expect(editor.dirty).toBe(true);

      // Explicit Reload latest clears unhandledFailure and loads external v2
      editor = reloadLatestInEditor(entryA, recA2);
      expect(editor.draft.source).toBe("graph TD\nExternal --> Update");
      expect(editor.dirty).toBe(false);
      expect(editor.conflictRecord).toBeNull();
      expect(entryA.unhandledFailure).toBeNull();
    }
  });

  test("R5 bonus (before.py): remount -> Refresh to external v2 BEFORE 409 arrives -> 409 immediately restores failed draft & conflict banner", () => {
    const entryA = createEmptyDiagramEntry();
    const recA1 = makeRecord({ id: "dgm_a", version: 1, source: "graph TD\nA --> B" });
    const recA2 = makeRecord({ id: "dgm_a", version: 2, source: "graph TD\nExternal --> Update" });

    // Mount 1 submits op1 and unmounts
    let m1 = selectDiagramInEditor(entryA, recA1);
    m1 = editEditorDraft(m1, { source: "graph TD\nSAVE --> THIS" });
    const op1Id = nextDiagramSaveOpId();
    const sub1 = submitEditorSave(entryA, m1, op1Id, m1.draft);

    // Mount 2 opens A -> inherits op1
    let m2 = selectDiagramInEditor(entryA, recA1);
    expect(m2.draft.source).toBe("graph TD\nSAVE --> THIS");

    // External bumps A to v2, user clicks Refresh BEFORE op1 returns 409
    m2 = requireEditor(reconcileServerRecordInEditor(entryA, m2, recA2));
    expect(m2.draft.source).toBe("graph TD\nExternal --> Update");
    expect(m2.dirty).toBe(false);

    // Now op1 fails with 409 -> Mount 2 IMMEDIATELY surfaces SAVE --> THIS + conflict banner!
    const afterFail = settleSaveFailure(entryA, m2, sub1.op, "dgm_a", {
      isConflict: true,
      message: "current version is 2",
      current: recA2,
    });
    expect(afterFail.handled).toBe(true);
    m2 = requireEditor(afterFail.nextEditor);
    expect(m2.draft.source).toBe("graph TD\nSAVE --> THIS");
    expect(m2.draftBaseVersion).toBe(1);
    expect(m2.dirty).toBe(true);
    expect(m2.conflictRecord?.version).toBe(2);
    expect(m2.errorMessage).toContain("Save conflict");
  });

  test("R4 P1 #1 (external.py) & R5 P2 #1 (initial.py): stale v2 PATCH never downgrades v3, and initial GET upgrades via known server record", () => {
    const entryA = createEmptyDiagramEntry();
    const recA1 = makeRecord({ id: "dgm_a", version: 1, source: "graph TD\nA --> B" });
    const recA2 = makeRecord({ id: "dgm_a", version: 2, source: "graph TD\nSAVE --> THIS" });
    const recA3 = makeRecord({
      id: "dgm_a",
      version: 3,
      source: "graph TD\nExternal --> Update",
      description: "External",
    });

    let editor = selectDiagramInEditor(entryA, recA1);
    editor = editEditorDraft(editor, { source: "graph TD\nSAVE --> THIS" });
    const op1Id = nextDiagramSaveOpId();
    const sub1 = submitEditorSave(entryA, editor, op1Id, editor.draft);
    editor = selectDiagramInEditor(entryA, recA1); // reopen A

    // Refresh loads external v3
    editor = requireEditor(reconcileServerRecordInEditor(entryA, editor, recA3));
    expect(editor.draft.source).toBe("graph TD\nExternal --> Update");
    expect(editor.draft.description).toBe("External");

    // Stale v2 PATCH settles -> MUST NOT overwrite editor or list!
    const afterStale = settleSaveSuccess(entryA, editor, op1Id, sub1.op.chainId, 1, recA2);
    editor = requireEditor(afterStale.nextEditor);
    expect(editor.server.version).toBe(3);
    expect(editor.draft.source).toBe("graph TD\nExternal --> Update");
    expect(editor.draft.description).toBe("External");
    expect(editor.draftBaseVersion).toBe(3);

    const list = mergeDiagramListMonotonic([recA3], recA2, "");
    expect(list[0]?.version).toBe(3);

    // Initial GET returning stale v1 upgrades monotonically to v3 via entry.server
    expect(mergeWithKnownServer(entryA, recA1).version).toBe(3);
  });

  test("R6 P1 #1 (active / active-net / retry): failure while A is selected persists across A->B->A, Refresh, and failed retry without polluting B", () => {
    for (const isConflict of [true, false]) {
      const entryA = createEmptyDiagramEntry();
      const entryB = createEmptyDiagramEntry();
      const recA1 = makeRecord({ id: "dgm_a", version: 1, source: "graph TD\nA --> B" });
      const recA2 = makeRecord({
        id: "dgm_a",
        version: 2,
        source: "graph TD\nExternal --> Update",
      });
      const recB1 = makeRecord({ id: "dgm_b", title: "Diagram B", version: 1 });

      // Stay on A while op1 fails
      let editor = selectDiagramInEditor(entryA, recA1);
      editor = editEditorDraft(editor, { source: "graph TD\nSAVE --> THIS" }, entryA);
      const op1 = submitEditorSave(entryA, editor, nextDiagramSaveOpId(), editor.draft);
      editor = op1.nextEditor;
      editor = requireEditor(
        settleSaveFailure(entryA, editor, op1.op, "dgm_a", {
          isConflict,
          message: isConflict ? "current version is 2" : "Failed to fetch",
          current: isConflict ? recA2 : undefined,
        }).nextEditor,
      );
      expect(editor.dirty).toBe(true);
      expect(editor.errorMessage).toContain(isConflict ? "Save conflict" : "Failed to fetch");

      // Switch A -> B -> A: B stays clean, A restores failed SAVE --> THIS!
      editor = selectDiagramInEditor(entryB, recB1);
      expect(editor.errorMessage).toBeNull();
      editor = selectDiagramInEditor(entryA, isConflict ? recA2 : recA1);
      expect(editor.draft.source).toBe("graph TD\nSAVE --> THIS");
      expect(editor.dirty).toBe(true);
      expect(editor.errorMessage).toContain(isConflict ? "Save conflict" : "Failed to fetch");

      // Refresh preserves SAVE --> THIS
      editor = requireEditor(
        reconcileServerRecordInEditor(entryA, editor, isConflict ? recA2 : recA1),
      );
      expect(editor.draft.source).toBe("graph TD\nSAVE --> THIS");

      // Edit to SECOND --> TRY and retry -> fails again -> switch A -> B -> A MUST recover SECOND --> TRY!
      editor = editEditorDraft(editor, { source: "graph TD\nSECOND --> TRY" }, entryA);
      const op2 = submitEditorSave(entryA, editor, nextDiagramSaveOpId(), editor.draft);
      editor = op2.nextEditor;
      editor = requireEditor(
        settleSaveFailure(entryA, editor, op2.op, "dgm_a", {
          isConflict,
          message: isConflict ? "current version is 2" : "Failed to fetch",
          current: isConflict ? recA2 : undefined,
        }).nextEditor,
      );
      editor = selectDiagramInEditor(entryB, recB1);
      expect(editor.errorMessage).toBeNull();
      editor = selectDiagramInEditor(entryA, isConflict ? recA2 : recA1);
      expect(editor.draft.source).toBe("graph TD\nSECOND --> TRY");
      expect(editor.dirty).toBe(true);

      // Explicit Reload latest clears recovery state
      editor = reloadLatestInEditor(entryA, isConflict ? recA2 : recA1);
      expect(editor.draft.source).toBe(
        isConflict ? "graph TD\nExternal --> Update" : "graph TD\nA --> B",
      );
      expect(editor.dirty).toBe(false);
      expect(entryA.unhandledFailure).toBeNull();
    }
  });

  test("R6 P2 #1 (early.py): Refresh BEFORE op1 response during consecutive saves keeps Second --> Body without false 409", () => {
    const entryA = createEmptyDiagramEntry();
    const entryB = createEmptyDiagramEntry();
    const recA1 = makeRecord({ id: "dgm_a", version: 1, source: "graph TD\nA --> B" });
    const recA2 = makeRecord({ id: "dgm_a", version: 2, source: "graph TD\nFirst --> Body" });
    const recA3 = makeRecord({ id: "dgm_a", version: 3, source: "graph TD\nSecond --> Body" });
    const recB1 = makeRecord({ id: "dgm_b", title: "Diagram B", version: 1 });

    let editor = selectDiagramInEditor(entryA, recA1);
    editor = editEditorDraft(editor, { source: "graph TD\nFirst --> Body" }, entryA);
    const op1 = submitEditorSave(entryA, editor, nextDiagramSaveOpId(), editor.draft);
    editor = op1.nextEditor;

    editor = editEditorDraft(editor, { source: "graph TD\nSecond --> Body" }, entryA);
    const op2 = submitEditorSave(entryA, editor, nextDiagramSaveOpId(), editor.draft);
    editor = op2.nextEditor;

    // Switch A -> B -> A
    editor = selectDiagramInEditor(entryB, recB1);
    editor = selectDiagramInEditor(entryA, recA1);
    expect(editor.draft.source).toBe("graph TD\nSecond --> Body");

    // Refresh BEFORE op1 response arrives (server already persisted op1 as v2)
    editor = requireEditor(reconcileServerRecordInEditor(entryA, editor, recA2));
    expect(editor.draft.source).toBe("graph TD\nSecond --> Body");
    expect(editor.draftChainId).toBe(op2.op.chainId);

    // Now op1 settles -> advances op2 effectiveExpectedVersion 1 -> 2 and editor baseVersion 1 -> 2
    editor = requireEditor(
      settleSaveSuccess(entryA, editor, op1.op.opId, op1.op.chainId, 1, recA2).nextEditor,
    );
    expect(editor.draft.source).toBe("graph TD\nSecond --> Body");
    expect(editor.draftBaseVersion).toBe(2);

    // Rename title only -> op2 settles -> save title sends expectedVersion=3 + Second --> Body!
    editor = editEditorDraft(editor, { title: "Renamed" }, entryA);
    const op2Expected = resolveEntryExpectedVersion(
      entryA,
      op2.op.chainId,
      op2.op.effectiveExpectedVersion,
    );
    expect(op2Expected).toBe(2);
    editor = requireEditor(
      settleSaveSuccess(entryA, editor, op2.op.opId, op2.op.chainId, op2Expected, recA3).nextEditor,
    );
    const op3 = submitEditorSave(entryA, editor, nextDiagramSaveOpId(), editor.draft);
    expect(op3.op.effectiveExpectedVersion).toBe(3);
    expect(op3.op.draft.title).toBe("Renamed");
    expect(op3.op.draft.source).toBe("graph TD\nSecond --> Body");
  });

  test("R6 P2 #2 (queued-net.py): later successful op clears superseded earlier network error banner", () => {
    const entryA = createEmptyDiagramEntry();
    const recA1 = makeRecord({ id: "dgm_a", version: 1, source: "graph TD\nA --> B" });
    const recA2 = makeRecord({ id: "dgm_a", version: 2, source: "graph TD\nSecond --> Body" });

    let editor = selectDiagramInEditor(entryA, recA1);
    editor = editEditorDraft(editor, { source: "graph TD\nFirst --> Body" }, entryA);
    const op1 = submitEditorSave(entryA, editor, nextDiagramSaveOpId(), editor.draft);
    editor = op1.nextEditor;

    editor = editEditorDraft(editor, { source: "graph TD\nSecond --> Body" }, entryA);
    const op2 = submitEditorSave(entryA, editor, nextDiagramSaveOpId(), editor.draft);
    editor = op2.nextEditor;

    // op1 fails with network error while op2 is still queued
    editor = requireEditor(
      settleSaveFailure(entryA, editor, op1.op, "dgm_a", {
        isConflict: false,
        message: "Failed to fetch",
      }).nextEditor,
    );
    expect(editor.errorMessage).toContain("Failed to fetch");
    expect(editor.errorOpId).toBe(op1.op.opId);
    expect(entryA.unhandledFailure).toBeNull(); // op2 is still pending!

    // op2 succeeds -> clears superseded errorMessage & errorOpId and shows Saved (v2)!
    editor = requireEditor(
      settleSaveSuccess(entryA, editor, op2.op.opId, op2.op.chainId, 1, recA2).nextEditor,
    );
    expect(editor.errorMessage).toBeNull();
    expect(editor.errorOpId).toBeNull();
    expect(editor.dirty).toBe(false);
    expect(editor.statusMessage).toContain("v2");
  });

  test("R7 P1 #1 (edit-retry parameterized): editing further during retry preserves THIRD --> KEEP across active A, active B, and unmounted settlement", () => {
    for (const settlementMode of ["active-a", "active-b", "unmounted"] as const) {
      const entryA = createEmptyDiagramEntry();
      const entryB = createEmptyDiagramEntry();
      const recA1 = makeRecord({ id: "dgm_a", version: 1, source: "graph TD\nA --> B" });
      const recA2 = makeRecord({
        id: "dgm_a",
        version: 2,
        source: "graph LR\nExternal --> Update",
      });
      const recB1 = makeRecord({ id: "dgm_b", title: "Diagram B", version: 1 });

      // 1. Initial save fails with 409 while on B -> reopen A recovers SAVE --> THIS
      let editor: EditorSnapshot | null = selectDiagramInEditor(entryA, recA1);
      editor = editEditorDraft(editor, { source: "graph TD\nSAVE --> THIS" }, entryA);
      const op1 = submitEditorSave(entryA, editor, nextDiagramSaveOpId(), editor.draft);
      editor = selectDiagramInEditor(entryB, recB1);
      settleSaveFailure(entryA, editor, op1.op, "dgm_a", {
        isConflict: true,
        message: "current version is 2",
        current: recA2,
      });
      editor = selectDiagramInEditor(entryA, recA2);
      expect(editor.draft.source).toBe("graph TD\nSAVE --> THIS");

      // 2. Edit to SECOND --> TRY and retry (held in flight)
      editor = editEditorDraft(editor, { source: "graph TD\nSECOND --> TRY" }, entryA);
      const op2 = submitEditorSave(entryA, editor, nextDiagramSaveOpId(), editor.draft);
      editor = op2.nextEditor;

      // 3. Edit further to THIRD --> KEEP while op2 is still pending
      editor = editEditorDraft(editor, { source: "graph TD\nTHIRD --> KEEP" }, entryA);

      // 4. Switch A -> B -> A before op2 settles -> keeps THIRD --> KEEP
      editor = selectDiagramInEditor(entryB, recB1);
      editor = selectDiagramInEditor(entryA, recA2);
      expect(editor.draft.source).toBe("graph TD\nTHIRD --> KEEP");

      // 5. Move to target settlement state (A active, B active, or component unmounted)
      const editorAtSettlement: EditorSnapshot | null =
        settlementMode === "active-a"
          ? editor
          : settlementMode === "active-b"
            ? selectDiagramInEditor(entryB, recB1)
            : null;

      // 6. Release op2's late 409 response
      const res = settleSaveFailure(entryA, editorAtSettlement, op2.op, "dgm_a", {
        isConflict: true,
        message: "current version is 2",
        current: recA2,
      });

      if (settlementMode === "active-b") {
        expect(res.handled).toBe(false);
        expect(res.nextEditor?.diagramId).toBe("dgm_b");
        expect(res.nextEditor?.errorMessage).toBeNull();
      } else if (settlementMode === "active-a") {
        expect(res.handled).toBe(true);
        expect(res.nextEditor?.draft.source).toBe("graph TD\nTHIRD --> KEEP");
        expect(res.nextEditor?.errorMessage).toContain("Save conflict");
      } else {
        expect(res.handled).toBe(false);
        expect(res.nextEditor).toBeNull();
      }

      // 7. Reopen A and Refresh -> MUST retain THIRD --> KEEP with conflict banner!
      let reopened = selectDiagramInEditor(entryA, recA2);
      expect(reopened.draft.source).toBe("graph TD\nTHIRD --> KEEP");
      expect(reopened.dirty).toBe(true);
      expect(reopened.conflictRecord?.version).toBe(2);
      expect(reopened.errorMessage).toContain("Save conflict");

      reopened = requireEditor(reconcileServerRecordInEditor(entryA, reopened, recA2));
      expect(reopened.draft.source).toBe("graph TD\nTHIRD --> KEEP");
    }
  });

  test("R7 P1 #1 bonus: editing further during FIRST pending save (no prior failure) preserves newer draft when op1 fails on B or unmounted", () => {
    for (const isConflict of [true, false]) {
      const entryA = createEmptyDiagramEntry();
      const entryB = createEmptyDiagramEntry();
      const recA1 = makeRecord({ id: "dgm_a", version: 1, source: "graph TD\nA --> B" });
      const recA2 = makeRecord({
        id: "dgm_a",
        version: 2,
        source: "graph LR\nExternal --> Update",
      });
      const recB1 = makeRecord({ id: "dgm_b", title: "Diagram B", version: 1 });

      let editor = selectDiagramInEditor(entryA, recA1);
      editor = editEditorDraft(editor, { source: "graph TD\nFIRST --> TRY" }, entryA);
      const op1 = submitEditorSave(entryA, editor, nextDiagramSaveOpId(), editor.draft);
      editor = op1.nextEditor;

      editor = editEditorDraft(editor, { source: "graph TD\nNEWER --> KEEP" }, entryA);
      editor = selectDiagramInEditor(entryB, recB1);

      const res = settleSaveFailure(entryA, editor, op1.op, "dgm_a", {
        isConflict,
        message: isConflict ? "current version is 2" : "Failed to fetch",
        current: isConflict ? recA2 : undefined,
      });
      expect(res.handled).toBe(false);
      expect(res.nextEditor?.errorMessage).toBeNull();

      const reopened = selectDiagramInEditor(entryA, isConflict ? recA2 : recA1);
      expect(reopened.draft.source).toBe("graph TD\nNEWER --> KEEP");
      expect(reopened.dirty).toBe(true);
      expect(reopened.errorMessage).toContain(isConflict ? "Save conflict" : "Failed to fetch");
    }
  });

  test("R7 P2 #1 (discard): Reload latest abandons in-flight op so late 409 never reactivates discarded draft, while late server success stays monotonic", () => {
    const entryA = createEmptyDiagramEntry();
    const entryB = createEmptyDiagramEntry();
    const recA1 = makeRecord({ id: "dgm_a", version: 1, source: "graph TD\nA --> B" });
    const recA2 = makeRecord({
      id: "dgm_a",
      version: 2,
      source: "graph LR\nExternal --> Update",
    });
    const recA3 = makeRecord({
      id: "dgm_a",
      version: 3,
      source: "graph TD\nServer --> Confirmed",
    });
    const recB1 = makeRecord({ id: "dgm_b", title: "Diagram B", version: 1 });

    // 1. Trigger initial 409 conflict
    let editor = selectDiagramInEditor(entryA, recA1);
    editor = editEditorDraft(editor, { source: "graph TD\nSAVE --> THIS" }, entryA);
    const op1 = submitEditorSave(entryA, editor, nextDiagramSaveOpId(), editor.draft);
    editor = requireEditor(
      settleSaveFailure(entryA, op1.nextEditor, op1.op, "dgm_a", {
        isConflict: true,
        message: "current version is 2",
        current: recA2,
      }).nextEditor,
    );

    // 2. Retry with SECOND --> TRY (held in flight)
    editor = editEditorDraft(editor, { source: "graph TD\nSECOND --> TRY" }, entryA);
    const op2 = submitEditorSave(entryA, editor, nextDiagramSaveOpId(), editor.draft);
    editor = op2.nextEditor;

    // 3. Click Reload latest while op2 is in flight -> loads External --> Update cleanly
    editor = reloadLatestInEditor(entryA, recA2);
    expect(editor.draft.source).toBe("graph LR\nExternal --> Update");
    expect(editor.dirty).toBe(false);
    expect(editor.conflictRecord).toBeNull();
    expect(editor.errorMessage).toBeNull();

    // 4. Late 409 from op2 arrives -> MUST NOT reactivate SECOND --> TRY or show conflict!
    const afterLate409 = settleSaveFailure(entryA, editor, op2.op, "dgm_a", {
      isConflict: true,
      message: "current version is 2",
      current: recA2,
    });
    editor = requireEditor(afterLate409.nextEditor);
    expect(editor.draft.source).toBe("graph LR\nExternal --> Update");
    expect(editor.dirty).toBe(false);
    expect(editor.conflictRecord).toBeNull();
    expect(editor.errorMessage).toBeNull();
    expect(entryA.unhandledFailure).toBeNull();

    // 5. Switch B -> A -> STILL shows External --> Update!
    editor = selectDiagramInEditor(entryB, recB1);
    editor = selectDiagramInEditor(entryA, recA2);
    expect(editor.draft.source).toBe("graph LR\nExternal --> Update");
    expect(editor.dirty).toBe(false);
    expect(editor.conflictRecord).toBeNull();

    // 6. A server-confirmed newer write (v3) from an abandoned op still advances monotonically
    const afterLateSuccess = settleSaveSuccess(
      entryA,
      editor,
      op2.op.opId,
      op2.op.chainId,
      2,
      recA3,
    );
    editor = requireEditor(afterLateSuccess.nextEditor);
    expect(editor.server.version).toBe(3);
    expect(editor.draft.source).toBe("graph TD\nServer --> Confirmed");

    // 7. A NEW edit + save after Reload latest (op3) still recovers normally on failure
    editor = editEditorDraft(editor, { source: "graph TD\nAFTER --> RELOAD" }, entryA);
    const op3 = submitEditorSave(entryA, editor, nextDiagramSaveOpId(), editor.draft);
    editor = requireEditor(
      settleSaveFailure(entryA, op3.nextEditor, op3.op, "dgm_a", {
        isConflict: false,
        message: "Failed to fetch",
      }).nextEditor,
    );
    expect(editor.draft.source).toBe("graph TD\nAFTER --> RELOAD");
    expect(editor.dirty).toBe(true);
    expect(editor.errorMessage).toContain("Failed to fetch");
    editor = selectDiagramInEditor(entryB, recB1);
    editor = selectDiagramInEditor(entryA, recA3);
    expect(editor.draft.source).toBe("graph TD\nAFTER --> RELOAD");
  });

  test("R7 P2 #2 (format / format-page): didFilterMembershipChange detects leaving, entering, and off-page filter changes", () => {
    const m1 = makeRecord({ id: "dgm_1", format: "mermaid", version: 1 });
    const m2 = makeRecord({ id: "dgm_2", format: "mermaid", version: 1 });
    const d1FromM1 = makeRecord({ id: "dgm_1", format: "d2", version: 2 });
    const m1Updated = makeRecord({ id: "dgm_1", format: "mermaid", version: 2 });
    const offPageToD2 = makeRecord({ id: "dgm_off", format: "d2", version: 2 });
    const offPageToMermaid = makeRecord({ id: "dgm_off", format: "mermaid", version: 2 });

    // All filter ("") never changes filter membership
    expect(didFilterMembershipChange([m1, m2], "mermaid", d1FromM1, "")).toBe(false);

    // Leaving active mermaid filter (mermaid -> d2)
    expect(didFilterMembershipChange([m1, m2], "mermaid", d1FromM1, "mermaid")).toBe(true);
    // Leaving when previousServerFormat is unknown but record was in the current list
    expect(didFilterMembershipChange([m1, m2], null, d1FromM1, "mermaid")).toBe(true);

    // Entering active d2 filter (mermaid -> d2)
    expect(didFilterMembershipChange([], "mermaid", d1FromM1, "d2")).toBe(true);
    expect(didFilterMembershipChange([], null, d1FromM1, "d2")).toBe(true);

    // Staying inside active filter (mermaid -> mermaid)
    expect(didFilterMembershipChange([m1, m2], "mermaid", m1Updated, "mermaid")).toBe(false);

    // Staying outside active filter (d2 -> d2 under mermaid filter)
    expect(didFilterMembershipChange([m1, m2], "d2", offPageToD2, "mermaid")).toBe(false);

    // Off-page diagram leaving active filter (mermaid -> d2 while not in page 1)
    expect(didFilterMembershipChange([m1, m2], "mermaid", offPageToD2, "mermaid")).toBe(true);

    // Off-page diagram entering active filter (d2 -> mermaid while not in page 1)
    expect(didFilterMembershipChange([m1, m2], "d2", offPageToMermaid, "mermaid")).toBe(true);
  });

  test("R8 P1 (newer / before-ack): edits made after op1 settles never revert to stale Intermediate draft on B->A or Refresh", () => {
    for (const editTiming of ["before-ack", "after-ack"] as const) {
      const entryA = createEmptyDiagramEntry();
      const entryB = createEmptyDiagramEntry();
      const recA1 = makeRecord({ id: "dgm_a", version: 1, source: "graph TD\nA --> B" });
      const recA2 = makeRecord({ id: "dgm_a", version: 2, source: "graph TD\nSAVE --> THIS" });
      const recB1 = makeRecord({ id: "dgm_b", title: "Diagram B", version: 1 });

      let editor = selectDiagramInEditor(entryA, recA1);
      editor = editEditorDraft(editor, { source: "graph TD\nSAVE --> THIS" }, entryA);
      const op1 = submitEditorSave(entryA, editor, nextDiagramSaveOpId(), editor.draft);
      editor = op1.nextEditor;

      // Edit to Intermediate --> Draft while op1 is pending
      editor = editEditorDraft(editor, { source: "graph TD\nIntermediate --> Draft" }, entryA);

      if (editTiming === "before-ack") {
        editor = editEditorDraft(editor, { source: "graph TD\nLatest --> Draft" }, entryA);
      }

      editor = requireEditor(
        settleSaveSuccess(
          entryA,
          editor,
          op1.op.opId,
          op1.op.chainId,
          1,
          recA2,
          op1.op.draftRevision,
        ).nextEditor,
      );

      if (editTiming === "after-ack") {
        editor = editEditorDraft(editor, { source: "graph TD\nLatest --> Draft" }, entryA);
      }

      const latestRev = editor.draftRevision;
      expect(editor.draft.source).toBe("graph TD\nLatest --> Draft");
      expect(editor.draftBaseVersion).toBe(2);

      // Switch A -> B -> A and Refresh -> MUST keep Latest --> Draft (never Intermediate!)
      editor = selectDiagramInEditor(entryB, recB1);
      editor = selectDiagramInEditor(entryA, recA2);
      expect(editor.draft.source).toBe("graph TD\nLatest --> Draft");
      expect(editor.draftRevision).toBeGreaterThanOrEqual(latestRev);
      expect(editor.draftBaseVersion).toBe(2);

      editor = requireEditor(reconcileServerRecordInEditor(entryA, editor, recA2));
      expect(editor.draft.source).toBe("graph TD\nLatest --> Draft");

      // Saving Latest --> Draft clears tracked draft cleanly
      const op2 = submitEditorSave(entryA, editor, nextDiagramSaveOpId(), editor.draft);
      const recA3 = makeRecord({ id: "dgm_a", version: 3, source: "graph TD\nLatest --> Draft" });
      editor = requireEditor(
        settleSaveSuccess(
          entryA,
          op2.nextEditor,
          op2.op.opId,
          op2.op.chainId,
          2,
          recA3,
          op2.op.draftRevision,
        ).nextEditor,
      );
      expect(entryA.latestDraft).toBeNull();
      expect(editor.dirty).toBe(false);
    }
  });

  test("R8 P1 (undo-rename): reverting Intermediate back to SAVE --> THIS after op1 ack, reselecting A, and renaming preserves SAVE --> THIS", () => {
    const entryA = createEmptyDiagramEntry();
    const recA1 = makeRecord({ id: "dgm_a", version: 1, source: "graph TD\nA --> B" });
    const recA2 = makeRecord({ id: "dgm_a", version: 2, source: "graph TD\nSAVE --> THIS" });

    let editor = selectDiagramInEditor(entryA, recA1);
    editor = editEditorDraft(editor, { source: "graph TD\nSAVE --> THIS" }, entryA);
    const op1 = submitEditorSave(entryA, editor, nextDiagramSaveOpId(), editor.draft);
    editor = op1.nextEditor;

    // Intermediate edit before op1 ack
    editor = editEditorDraft(editor, { source: "graph TD\nIntermediate --> Draft" }, entryA);
    editor = requireEditor(
      settleSaveSuccess(entryA, editor, op1.op.opId, op1.op.chainId, 1, recA2, op1.op.draftRevision)
        .nextEditor,
    );

    // User undoes intermediate edit back to SAVE --> THIS after ack
    editor = editEditorDraft(editor, { source: "graph TD\nSAVE --> THIS" }, entryA);
    const undoRev = editor.draftRevision;

    // Re-select A directly (and also Refresh) -> MUST keep SAVE --> THIS, never Intermediate!
    editor = selectDiagramInEditor(entryA, recA2);
    expect(editor.draft.source).toBe("graph TD\nSAVE --> THIS");
    expect(editor.draftRevision).toBeGreaterThanOrEqual(undoRev);

    editor = requireEditor(reconcileServerRecordInEditor(entryA, editor, recA2));
    expect(editor.draft.source).toBe("graph TD\nSAVE --> THIS");

    // Rename only title and submit -> sends SAVE --> THIS with expectedVersion=2
    editor = editEditorDraft(editor, { title: "Renamed" }, entryA);
    const op2 = submitEditorSave(entryA, editor, nextDiagramSaveOpId(), editor.draft);
    expect(op2.op.effectiveExpectedVersion).toBe(2);
    expect(op2.op.draft.title).toBe("Renamed");
    expect(op2.op.draft.source).toBe("graph TD\nSAVE --> THIS");
  });

  test("R8 P2 (initial-filter / initial-enter): pageHasFilterFormatMismatch detects stale filtered snapshots upgraded past active filter", () => {
    const m1 = makeRecord({ id: "dgm_1", format: "mermaid", version: 1 });
    const m2 = makeRecord({ id: "dgm_2", format: "mermaid", version: 1 });
    const d1V2 = makeRecord({ id: "dgm_1", format: "d2", version: 2 });

    expect(pageHasFilterFormatMismatch([m1, m2], "")).toBe(false);
    expect(pageHasFilterFormatMismatch([m1, m2], "mermaid")).toBe(false);
    expect(pageHasFilterFormatMismatch([d1V2, m2], "mermaid")).toBe(true);
    expect(pageHasFilterFormatMismatch([d1V2, m2], "")).toBe(false);
    expect(pageHasFilterFormatMismatch([d1V2], "d2")).toBe(false);
  });

  test("R9 P2 (two-ack / two-extra-edit): remounted editor clears dirty when op2 settles its exact draftRevision, while preserving newer edits", () => {
    for (const extraEditAfterRemount of [false, true]) {
      const entryA = createEmptyDiagramEntry();
      const recA1 = makeRecord({ id: "dgm_a", version: 1, source: "graph TD\nA --> B" });
      const recA2 = makeRecord({ id: "dgm_a", version: 2, source: "graph TD\nFirst --> Body" });
      const recA3 = makeRecord({ id: "dgm_a", version: 3, source: "graph TD\nSecond --> Body" });

      // Mount 1 submits op1 (First) and op2 (Second)
      let m1 = selectDiagramInEditor(entryA, recA1);
      m1 = editEditorDraft(m1, { source: "graph TD\nFirst --> Body" }, entryA);
      const op1 = submitEditorSave(entryA, m1, nextDiagramSaveOpId(), m1.draft);
      m1 = op1.nextEditor;
      m1 = editEditorDraft(m1, { source: "graph TD\nSecond --> Body" }, entryA);
      const op2 = submitEditorSave(entryA, m1, nextDiagramSaveOpId(), m1.draft);

      // op1 settles (v2); op2 already wrote v3 on server but PATCH response is held
      settleSaveSuccess(
        entryA,
        op2.nextEditor,
        op1.op.opId,
        op1.op.chainId,
        1,
        recA2,
        op1.op.draftRevision,
      );

      // Mount 2 mounts and initial GET returns v3 while op2 PATCH response is still held
      let m2 = selectDiagramInEditor(entryA, recA3);
      expect(m2.draft.source).toBe("graph TD\nSecond --> Body");

      if (extraEditAfterRemount) {
        m2 = editEditorDraft(m2, { source: "graph TD\nThird --> Body" }, entryA);
      }

      // Now op2 PATCH response arrives
      m2 = requireEditor(
        settleSaveSuccess(entryA, m2, op2.op.opId, op2.op.chainId, 2, recA3, op2.op.draftRevision)
          .nextEditor,
      );

      if (extraEditAfterRemount) {
        expect(m2.draft.source).toBe("graph TD\nThird --> Body");
        expect(m2.dirty).toBe(true);
        expect(m2.draftBaseVersion).toBe(3);
      } else {
        expect(m2.draft.source).toBe("graph TD\nSecond --> Body");
        expect(m2.dirty).toBe(false);
        expect(m2.statusMessage).toContain("v3");
        // Subsequent Refresh keeps dirty=false
        m2 = requireEditor(reconcileServerRecordInEditor(entryA, m2, recA3));
        expect(m2.dirty).toBe(false);
      }
    }
  });
});
