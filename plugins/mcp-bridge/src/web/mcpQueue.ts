const mutationQueues = new Map<string, Promise<unknown>>();
const mutationGenByScope = new Map<string, number>();
const mutationListenersByScope = new Map<string, Set<() => void>>();

export function getMutationGen(scopeKey: string): number {
  return mutationGenByScope.get(scopeKey) ?? 0;
}

export function bumpMutationGenAndNotify(scopeKey: string): void {
  mutationGenByScope.set(scopeKey, getMutationGen(scopeKey) + 1);
  const listeners = mutationListenersByScope.get(scopeKey);
  if (!listeners) return;
  for (const listener of Array.from(listeners)) {
    try {
      listener();
    } catch {
      // isolate subscriber errors
    }
  }
}

export function subscribeMcpMutations(scopeKey: string, listener: () => void): () => void {
  let bucket = mutationListenersByScope.get(scopeKey);
  if (!bucket) {
    bucket = new Set();
    mutationListenersByScope.set(scopeKey, bucket);
  }
  bucket.add(listener);
  return () => {
    const current = mutationListenersByScope.get(scopeKey);
    if (!current) return;
    current.delete(listener);
    if (current.size === 0) mutationListenersByScope.delete(scopeKey);
  };
}

export function enqueueMcpMutation<T>(scopeKey: string, task: () => Promise<T>): Promise<T> {
  const prev = mutationQueues.get(scopeKey) ?? Promise.resolve();
  const next = prev.catch(() => undefined).then(() => task());
  mutationQueues.set(scopeKey, next);
  void next
    .catch(() => undefined)
    .finally(() => {
      if (mutationQueues.get(scopeKey) === next) {
        mutationQueues.delete(scopeKey);
      }
    });
  return next;
}
