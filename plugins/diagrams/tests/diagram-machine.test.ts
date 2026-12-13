import { describe, expect, test } from "bun:test";
import type { DiagramRecord } from "../src/schema.ts";
import {
  createEmptyDiagramEntry,
  type EditorSnapshot,
  editEditorDraft,
  mergeDiagramListMonotonic,
  mergeWithKnownServer,
  nextDiagramSaveOpId,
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
});
