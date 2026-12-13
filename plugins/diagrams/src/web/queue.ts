import type { DiagramFormat, DiagramRecord } from "../schema.ts";
import {
  createEmptyDiagramEntry,
  type DiagramEntryState,
  mergeWithKnownServer,
  type PendingSaveOp,
  recordEntryVersionTransition,
  resolveEntryExpectedVersion,
  type SaveFailureInfo,
} from "./diagram-machine.ts";

export {
  type DiagramDraftSnapshot,
  type DiagramEntryState,
  type EditorSnapshot,
  nextDiagramEditChainId,
  nextDiagramSaveOpId,
  type PendingSaveOp,
  type SaveFailureInfo,
  type UnhandledSaveFailure,
} from "./diagram-machine.ts";

export type DiagramsMutationEvent =
  | {
      kind: "created";
      originMountId: number;
      diagram: DiagramRecord;
    }
  | {
      kind: "deleted";
      originMountId: number;
      diagramId: string;
    }
  | {
      kind: "save_succeeded";
      originMountId: number;
      diagramId: string;
      chainId: number;
      opId: number;
      draftRevision: number;
      sentExpectedVersion: number;
      previousFormat: DiagramFormat | null;
      updated: DiagramRecord;
    }
  | {
      kind: "save_failed";
      originMountId: number;
      diagramId: string;
      op: PendingSaveOp;
      previousFormat: DiagramFormat | null;
      failure: SaveFailureInfo;
    };

type SettlementListener = (event: DiagramsMutationEvent) => boolean | undefined;

const writeQueues = new Map<string, Promise<unknown>>();
const settlementListeners = new Map<string, Set<SettlementListener>>();
const diagramEntries = new Map<string, DiagramEntryState>();
let activeAuthToken: string | null = null;

function projectScopeKey(token: string, projectId: string): string {
  return `${token}\0${projectId}`;
}

function entryKey(token: string, projectId: string, diagramId: string): string {
  return `${token}\0${projectId}\0${diagramId}`;
}

export function syncDiagramsAuthScope(token: string | null): void {
  if (token === activeAuthToken) return;
  activeAuthToken = token;
  writeQueues.clear();
  settlementListeners.clear();
  diagramEntries.clear();
}

export function resetDiagramsWebState(): void {
  activeAuthToken = null;
  writeQueues.clear();
  settlementListeners.clear();
  diagramEntries.clear();
}

export function getDiagramEntry(
  token: string,
  projectId: string,
  diagramId: string,
): DiagramEntryState | undefined {
  return diagramEntries.get(entryKey(token, projectId, diagramId));
}

export function getOrCreateDiagramEntry(
  token: string,
  projectId: string,
  diagramId: string,
): DiagramEntryState {
  const key = entryKey(token, projectId, diagramId);
  let entry = diagramEntries.get(key);
  if (!entry) {
    entry = createEmptyDiagramEntry();
    diagramEntries.set(key, entry);
  }
  return entry;
}

export function clearDiagramEntry(token: string, projectId: string, diagramId: string): void {
  diagramEntries.delete(entryKey(token, projectId, diagramId));
}

export function upgradeDiagramWithKnownServer(
  token: string,
  projectId: string,
  record: DiagramRecord,
): DiagramRecord {
  return mergeWithKnownServer(getDiagramEntry(token, projectId, record.id), record);
}

export function recordSelfSavedVersionTransition(
  token: string,
  projectId: string,
  diagramId: string,
  chainId: number,
  fromVersion: number,
  toVersion: number,
): void {
  recordEntryVersionTransition(
    getOrCreateDiagramEntry(token, projectId, diagramId),
    chainId,
    fromVersion,
    toVersion,
  );
}

export function resolveExpectedVersionFromBase(
  token: string,
  projectId: string,
  diagramId: string,
  chainId: number,
  baseVersion: number,
): number {
  const entry = getDiagramEntry(token, projectId, diagramId);
  if (!entry) return baseVersion;
  return resolveEntryExpectedVersion(entry, chainId, baseVersion);
}

export function enqueueDiagramWrite<T>(
  token: string,
  projectId: string,
  targetId: string,
  fn: () => Promise<T>,
): Promise<T> {
  const key = entryKey(token, projectId, targetId);
  const prev = writeQueues.get(key) ?? Promise.resolve();
  const next = prev.catch(() => undefined).then(() => fn());
  writeQueues.set(key, next);
  void next
    .catch(() => undefined)
    .finally(() => {
      if (writeQueues.get(key) === next) {
        writeQueues.delete(key);
      }
    });
  return next;
}

export function subscribeDiagramsMutationSettled(
  token: string,
  projectId: string,
  listener: SettlementListener,
): () => void {
  const key = projectScopeKey(token, projectId);
  let bucket = settlementListeners.get(key);
  if (!bucket) {
    bucket = new Set();
    settlementListeners.set(key, bucket);
  }
  bucket.add(listener);
  return () => {
    const current = settlementListeners.get(key);
    if (!current) return;
    current.delete(listener);
    if (current.size === 0) settlementListeners.delete(key);
  };
}

export function notifyDiagramsMutationSettled(
  token: string,
  projectId: string,
  event: DiagramsMutationEvent,
): boolean {
  const bucket = settlementListeners.get(projectScopeKey(token, projectId));
  if (!bucket) return false;
  let handled = false;
  for (const listener of Array.from(bucket)) {
    try {
      if (listener(event) === true) {
        handled = true;
      }
    } catch {
      // isolate listener errors
    }
  }
  return handled;
}
