let activeAuthToken: string | null = null;
const projectMutationQueues = new Map<string, Promise<void>>();

export function syncRoadmapAuthScope(token: string | null | undefined): void {
  const normalized = token ?? null;
  if (normalized === activeAuthToken) return;
  activeAuthToken = normalized;
  projectMutationQueues.clear();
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
  const key = `${token ?? ""}\0${projectId}`;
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
