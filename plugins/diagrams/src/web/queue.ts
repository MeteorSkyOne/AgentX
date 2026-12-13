import type { DiagramFormat, DiagramRecord } from "../schema.ts";

export interface DiagramDraftSnapshot {
  title: string;
  format: DiagramFormat;
  description: string;
  source: string;
}

export interface InFlightDiagramSave {
  opId: number;
  chainId: number;
  baseVersion: number;
  draft: DiagramDraftSnapshot;
}

export interface PendingFailedDiagramSave {
  opId: number;
  chainId: number;
  baseVersion: number;
  draft: DiagramDraftSnapshot;
  isConflict: boolean;
  message: string;
  current?: DiagramRecord;
}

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
      updated: DiagramRecord;
    }
  | {
      kind: "save_failed";
      originMountId: number;
      diagramId: string;
      chainId: number;
      opId: number;
      isConflict: boolean;
      message: string;
      current?: DiagramRecord;
    };

type SettlementListener = (event: DiagramsMutationEvent) => boolean | undefined;

const MAX_TRANSITIONS_PER_CHAIN = 64;
const MAX_TRANSITION_HOPS = 64;

const writeQueues = new Map<string, Promise<unknown>>();
const settlementListeners = new Map<string, Set<SettlementListener>>();
const selfSavedTransitions = new Map<string, Map<number, number>>();
const inFlightSaves = new Map<string, InFlightDiagramSave>();
const pendingFailedSaves = new Map<string, PendingFailedDiagramSave>();
let activeAuthToken: string | null = null;
let editChainCounter = 1;
let saveOpCounter = 1;

function projectScopeKey(token: string, projectId: string): string {
  return `${token}\0${projectId}`;
}

function writeQueueKey(token: string, projectId: string, targetId: string): string {
  return `${token}\0${projectId}\0${targetId}`;
}

function chainTransitionKey(
  token: string,
  projectId: string,
  diagramId: string,
  chainId: number,
): string {
  return `${token}\0${projectId}\0${diagramId}\0${chainId}`;
}

export function nextDiagramEditChainId(): number {
  return editChainCounter++;
}

export function nextDiagramSaveOpId(): number {
  return saveOpCounter++;
}

export function syncDiagramsAuthScope(token: string | null): void {
  if (token === activeAuthToken) return;
  activeAuthToken = token;
  writeQueues.clear();
  settlementListeners.clear();
  selfSavedTransitions.clear();
  inFlightSaves.clear();
  pendingFailedSaves.clear();
}

export function resetDiagramsWebState(): void {
  activeAuthToken = null;
  writeQueues.clear();
  settlementListeners.clear();
  selfSavedTransitions.clear();
  inFlightSaves.clear();
  pendingFailedSaves.clear();
}

export function setInFlightDiagramSave(
  token: string,
  projectId: string,
  diagramId: string,
  save: InFlightDiagramSave,
): void {
  const key = writeQueueKey(token, projectId, diagramId);
  pendingFailedSaves.delete(key);
  inFlightSaves.set(key, {
    ...save,
    draft: { ...save.draft },
  });
}

export function getInFlightDiagramSave(
  token: string,
  projectId: string,
  diagramId: string,
): InFlightDiagramSave | undefined {
  return inFlightSaves.get(writeQueueKey(token, projectId, diagramId));
}

export function clearInFlightDiagramSaveIfOp(
  token: string,
  projectId: string,
  diagramId: string,
  opId: number,
): void {
  const key = writeQueueKey(token, projectId, diagramId);
  const current = inFlightSaves.get(key);
  if (current?.opId === opId) {
    inFlightSaves.delete(key);
  }
}

export function setPendingFailedDiagramSave(
  token: string,
  projectId: string,
  diagramId: string,
  failure: PendingFailedDiagramSave,
): void {
  pendingFailedSaves.set(writeQueueKey(token, projectId, diagramId), {
    ...failure,
    draft: { ...failure.draft },
  });
}

export function takePendingFailedDiagramSave(
  token: string,
  projectId: string,
  diagramId: string,
): PendingFailedDiagramSave | undefined {
  const key = writeQueueKey(token, projectId, diagramId);
  const entry = pendingFailedSaves.get(key);
  if (entry) {
    pendingFailedSaves.delete(key);
  }
  return entry;
}

export function clearPendingFailedDiagramSave(
  token: string,
  projectId: string,
  diagramId: string,
): void {
  pendingFailedSaves.delete(writeQueueKey(token, projectId, diagramId));
}

/**
 * Records a version transition confirmed by THIS client's own successful PATCH,
 * strictly scoped to `chainId` so unrelated/stale snapshots on another edit chain
 * can never advance their expectedVersion and silently overwrite confirmed saves.
 */
export function recordSelfSavedVersionTransition(
  token: string,
  projectId: string,
  diagramId: string,
  chainId: number,
  fromVersion: number,
  toVersion: number,
): void {
  if (toVersion <= fromVersion) return;
  const key = chainTransitionKey(token, projectId, diagramId, chainId);
  let transitions = selfSavedTransitions.get(key);
  if (!transitions) {
    transitions = new Map();
    selfSavedTransitions.set(key, transitions);
  }
  transitions.delete(fromVersion);
  transitions.set(fromVersion, toVersion);
  while (transitions.size > MAX_TRANSITIONS_PER_CHAIN) {
    const oldest = transitions.keys().next().value;
    if (oldest === undefined) break;
    transitions.delete(oldest);
  }
}

/**
 * Advances a draft's baseVersion ONLY along confirmed self-save transitions belonging
 * to the SAME `chainId`. External bumps or saves from other edit chains are never followed.
 */
export function resolveExpectedVersionFromBase(
  token: string,
  projectId: string,
  diagramId: string,
  chainId: number,
  baseVersion: number,
): number {
  const transitions = selfSavedTransitions.get(
    chainTransitionKey(token, projectId, diagramId, chainId),
  );
  if (!transitions) return baseVersion;
  let current = baseVersion;
  for (let hop = 0; hop < MAX_TRANSITION_HOPS; hop += 1) {
    const next = transitions.get(current);
    if (next === undefined || next <= current) break;
    current = next;
  }
  return current;
}

export function clearSelfSavedVersionTransitions(
  token: string,
  projectId: string,
  diagramId: string,
): void {
  const baseKey = writeQueueKey(token, projectId, diagramId);
  inFlightSaves.delete(baseKey);
  pendingFailedSaves.delete(baseKey);
  const prefix = `${baseKey}\0`;
  for (const key of Array.from(selfSavedTransitions.keys())) {
    if (key.startsWith(prefix)) {
      selfSavedTransitions.delete(key);
    }
  }
}

export function enqueueDiagramWrite<T>(
  token: string,
  projectId: string,
  targetId: string,
  fn: () => Promise<T>,
): Promise<T> {
  const key = writeQueueKey(token, projectId, targetId);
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

/**
 * Broadcasts a typed mutation settlement event to all mounted studio instances in the same
 * `(token, projectId)` scope. Returns `true` if at least one listener actively handled it.
 */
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
