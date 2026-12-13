let activeAuthToken: string | null = null;
const writeQueues = new Map<string, Promise<void>>();
const settledListeners = new Map<string, Set<(originMountId: number) => void>>();

function scopeKey(token: string, orgId: string): string {
  return `${token}\0${orgId}`;
}

export function syncNotificationsAuthScope(token: string | null): void {
  if (activeAuthToken === token) return;
  activeAuthToken = token;
  writeQueues.clear();
  settledListeners.clear();
}

export function enqueueNotificationsWrite<T>(
  token: string,
  orgId: string,
  task: () => Promise<T>,
): Promise<T> {
  syncNotificationsAuthScope(token);
  const key = scopeKey(token, orgId);
  const previous = writeQueues.get(key) ?? Promise.resolve();
  const next = previous.catch(() => {}).then(task);
  const tail = next.then(
    () => undefined,
    () => undefined,
  );
  writeQueues.set(key, tail);
  void tail.finally(() => {
    if (writeQueues.get(key) === tail) {
      writeQueues.delete(key);
    }
  });
  return next;
}

export function subscribeNotificationsMutationSettled(
  token: string,
  orgId: string,
  listener: (originMountId: number) => void,
): () => void {
  syncNotificationsAuthScope(token);
  const key = scopeKey(token, orgId);
  let bucket = settledListeners.get(key);
  if (!bucket) {
    bucket = new Set();
    settledListeners.set(key, bucket);
  }
  bucket.add(listener);
  return () => {
    const current = settledListeners.get(key);
    if (!current) return;
    current.delete(listener);
    if (current.size === 0) settledListeners.delete(key);
  };
}

export function notifyNotificationsMutationSettled(
  token: string,
  orgId: string,
  originMountId: number,
): void {
  if (activeAuthToken !== token) return;
  const bucket = settledListeners.get(scopeKey(token, orgId));
  if (!bucket) return;
  for (const listener of Array.from(bucket)) {
    try {
      listener(originMountId);
    } catch {
      // ignore listener error
    }
  }
}
