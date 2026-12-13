type SettlementListener = (originMountId: number, updatedDiagramId?: string) => void;

const MAX_TRANSITIONS_PER_DIAGRAM = 64;
const MAX_TRANSITION_HOPS = 64;

const writeQueues = new Map<string, Promise<unknown>>();
const settlementListeners = new Map<string, Set<SettlementListener>>();
const selfSavedTransitions = new Map<string, Map<number, number>>();
let activeAuthToken: string | null = null;

function projectScopeKey(token: string, projectId: string): string {
  return `${token}\0${projectId}`;
}

function writeQueueKey(token: string, projectId: string, targetId: string): string {
  return `${token}\0${projectId}\0${targetId}`;
}

export function syncDiagramsAuthScope(token: string | null): void {
  if (token === activeAuthToken) return;
  activeAuthToken = token;
  writeQueues.clear();
  settlementListeners.clear();
  selfSavedTransitions.clear();
}

export function resetDiagramsWebState(): void {
  activeAuthToken = null;
  writeQueues.clear();
  settlementListeners.clear();
  selfSavedTransitions.clear();
}

/**
 * Records a version transition confirmed by THIS client's own successful PATCH.
 * List refreshes (GET) MUST NEVER call this, so external edits always trigger
 * 409 version_conflict against a dirty local draft's base version.
 */
export function recordSelfSavedVersionTransition(
  token: string,
  projectId: string,
  diagramId: string,
  fromVersion: number,
  toVersion: number,
): void {
  if (toVersion <= fromVersion) return;
  const key = writeQueueKey(token, projectId, diagramId);
  let transitions = selfSavedTransitions.get(key);
  if (!transitions) {
    transitions = new Map();
    selfSavedTransitions.set(key, transitions);
  }
  transitions.delete(fromVersion);
  transitions.set(fromVersion, toVersion);
  while (transitions.size > MAX_TRANSITIONS_PER_DIAGRAM) {
    const oldest = transitions.keys().next().value;
    if (oldest === undefined) break;
    transitions.delete(oldest);
  }
}

/**
 * Advances a draft's baseVersion ONLY along confirmed self-save transitions
 * (e.g., queued consecutive saves or remounted edit queued behind our own
 * in-flight save). Unconfirmed or external server bumps are never followed.
 */
export function resolveExpectedVersionFromBase(
  token: string,
  projectId: string,
  diagramId: string,
  baseVersion: number,
): number {
  const transitions = selfSavedTransitions.get(writeQueueKey(token, projectId, diagramId));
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
  selfSavedTransitions.delete(writeQueueKey(token, projectId, diagramId));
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

export function notifyDiagramsMutationSettled(
  token: string,
  projectId: string,
  originMountId: number,
  updatedDiagramId?: string,
): void {
  const bucket = settlementListeners.get(projectScopeKey(token, projectId));
  if (!bucket) return;
  for (const listener of Array.from(bucket)) {
    try {
      listener(originMountId, updatedDiagramId);
    } catch {
      // isolate listener errors
    }
  }
}
