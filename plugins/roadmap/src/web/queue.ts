let activeAuthToken: string | null = null;
let nextMountToken = 1;
const projectMutationQueues = new Map<string, Promise<void>>();
const projectMutationListeners = new Map<string, Map<number, () => void>>();

function makeQueueKey(token: string | null | undefined, projectId: string): string {
  return `${token ?? ""}\0${projectId}`;
}

export function allocateRoadmapMountToken(): number {
  return nextMountToken++;
}

export function syncRoadmapAuthScope(token: string | null | undefined): void {
  const normalized = token ?? null;
  if (normalized === activeAuthToken) return;
  activeAuthToken = normalized;
  projectMutationQueues.clear();
  projectMutationListeners.clear();
}

export function subscribeRoadmapMutationSettled(
  token: string | null | undefined,
  projectId: string,
  mountToken: number,
  listener: () => void,
): () => void {
  const key = makeQueueKey(token, projectId);
  let listeners = projectMutationListeners.get(key);
  if (!listeners) {
    listeners = new Map();
    projectMutationListeners.set(key, listeners);
  }
  listeners.set(mountToken, listener);
  return () => {
    const current = projectMutationListeners.get(key);
    if (!current) return;
    current.delete(mountToken);
    if (current.size === 0) {
      projectMutationListeners.delete(key);
    }
  };
}

export function notifyRoadmapMutationSettled(
  token: string | null | undefined,
  projectId: string,
  originMountToken: number,
): void {
  if ((token ?? null) !== activeAuthToken) return;
  const listeners = projectMutationListeners.get(makeQueueKey(token, projectId));
  if (!listeners) return;
  for (const [mountToken, listener] of [...listeners.entries()]) {
    if (mountToken !== originMountToken) {
      listener();
    }
  }
}

/**
 * Serializes roadmap write operations per `(token, projectId)` at module scope so
 * consecutive edits and view unmount/remount across `# Chat` never deliver writes out of order.
 */
export function enqueueRoadmapMutation<T>(
  token: string | null | undefined,
  projectId: string,
  op: () => Promise<T>,
): Promise<T> {
  const key = makeQueueKey(token, projectId);
  const prev = projectMutationQueues.get(key) ?? Promise.resolve();
  const result = prev.then(op);
  const tail = result.then(
    () => {},
    () => {},
  );
  projectMutationQueues.set(key, tail);
  return result.finally(() => {
    if (projectMutationQueues.get(key) === tail) {
      projectMutationQueues.delete(key);
    }
  });
}
