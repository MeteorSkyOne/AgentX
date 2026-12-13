type SettlementListener = (originMountId: number, updatedDiagramId?: string) => void;

const writeQueues = new Map<string, Promise<unknown>>();
const settlementListeners = new Map<string, Set<SettlementListener>>();
const knownDiagramVersions = new Map<string, number>();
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
  knownDiagramVersions.clear();
}

export function resetDiagramsWebState(): void {
  activeAuthToken = null;
  writeQueues.clear();
  settlementListeners.clear();
  knownDiagramVersions.clear();
}

export function seedKnownDiagramVersion(
  token: string,
  projectId: string,
  diagramId: string,
  version: number,
): void {
  const key = writeQueueKey(token, projectId, diagramId);
  const existing = knownDiagramVersions.get(key) ?? 0;
  if (version > existing) {
    knownDiagramVersions.set(key, version);
  }
}

export function setKnownDiagramVersion(
  token: string,
  projectId: string,
  diagramId: string,
  version: number,
): void {
  knownDiagramVersions.set(writeQueueKey(token, projectId, diagramId), version);
}

export function getKnownDiagramVersion(
  token: string,
  projectId: string,
  diagramId: string,
): number | undefined {
  return knownDiagramVersions.get(writeQueueKey(token, projectId, diagramId));
}

export function clearKnownDiagramVersion(
  token: string,
  projectId: string,
  diagramId: string,
): void {
  knownDiagramVersions.delete(writeQueueKey(token, projectId, diagramId));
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
