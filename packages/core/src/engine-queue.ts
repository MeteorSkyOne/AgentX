import type { PluginLifecycleState, PluginManifest } from "@agentx/protocol";
import {
  type ActiveStopEntry,
  type CascadeStopGuard,
  createStopEntry,
  type RegisteredPlugin,
  resolveDeadlineAt,
  resolveMinDeadline,
} from "./engine-helpers.ts";
import type { PluginScope } from "./scope.ts";
import { resolveStartOrder, type ServiceRegistry } from "./services.ts";
import type { StopPluginOptions } from "./types.ts";

export function resolveStartAllOrder(
  plugins: ReadonlyMap<string, RegisteredPlugin>,
  services: ServiceRegistry,
  skipIds?: ReadonlySet<string>,
): PluginManifest[] {
  const pending: PluginManifest[] = [];
  const skipped: PluginManifest[] = [];
  const enabledProvided = new Set<string>();
  const knownServices = new Set(services.list());
  for (const p of plugins.values()) {
    const state = p.scope.getState();
    if (state !== "registered" && state !== "stopped") continue;
    const manifest = p.definition.manifest;
    if (skipIds?.has(manifest.id)) {
      skipped.push(manifest);
    } else {
      pending.push(manifest);
      for (const svc of manifest.provides) enabledProvided.add(svc);
    }
  }
  for (const manifest of skipped) {
    for (const svc of manifest.provides) {
      if (!enabledProvided.has(svc)) knownServices.add(svc);
    }
  }
  return resolveStartOrder(pending, knownServices);
}

export function resolveReloadStopOptions(
  stopOptions: StopPluginOptions | undefined,
  stopDeadlineAt: number | undefined,
  activeShutdowns: number,
  activeShutdownDeadlineAt: number | undefined,
): StopPluginOptions {
  const reloadStopOpts: StopPluginOptions = stopOptions ? { ...stopOptions } : {};
  if (activeShutdowns > 0) {
    const effectiveDeadlineAt = resolveMinDeadline(stopDeadlineAt, activeShutdownDeadlineAt);
    if (effectiveDeadlineAt !== undefined) reloadStopOpts.deadlineAt = effectiveDeadlineAt;
  }
  return reloadStopOpts;
}

export function registerQueuedStop(record: RegisteredPlugin, entry: ActiveStopEntry): void {
  const stopSeq = ++record.opSeq;
  record.queuedStops.push({ opSeq: stopSeq, entry });
}

export function pruneQueuedStops(record: RegisteredPlugin): void {
  const queue = record.queuedStops;
  let head = record.queuedStopsHead;
  while (head < queue.length && queue[head]?.entry.phase !== "queued") {
    head++;
  }
  if (head === queue.length) {
    queue.length = 0;
    record.queuedStopsHead = 0;
  } else if (head >= 64 && head * 2 >= queue.length) {
    record.queuedStops = queue.slice(head);
    record.queuedStopsHead = 0;
  } else {
    record.queuedStopsHead = head;
  }
}

export function findCancelingQueuedStop(
  record: RegisteredPlugin,
  startOpSeq: number,
): ActiveStopEntry | undefined {
  pruneQueuedStops(record);
  for (let i = record.queuedStopsHead; i < record.queuedStops.length; i++) {
    const item = record.queuedStops[i];
    if (item && item.opSeq > startOpSeq && item.entry.phase === "queued") {
      return item.entry;
    }
  }
  return undefined;
}

export function enqueuePluginOp<T>(
  record: RegisteredPlugin,
  fn: () => Promise<T>,
  activationSeq?: number,
): Promise<T> {
  if (activationSeq !== undefined) record.pendingActivationSeq = activationSeq;
  let tail!: Promise<void>;
  const run = async (): Promise<T> => {
    record.runningOpTail = tail;
    try {
      return await fn();
    } finally {
      if (activationSeq !== undefined && record.pendingActivationSeq === activationSeq) {
        record.pendingActivationSeq = undefined;
      }
      if (record.runningOpTail === tail) record.runningOpTail = undefined;
    }
  };
  const result = record.opQueue.then(run, run);
  tail = result.then(
    () => undefined,
    () => undefined,
  );
  record.opQueue = tail;
  return result;
}

export function enqueueStopOperation(
  record: RegisteredPlugin,
  params: {
    stopOptions: StopPluginOptions;
    strength: { cascade: boolean; force: boolean };
    predecessor?: ActiveStopEntry;
    unwindingScope?: Pick<PluginScope, "tightenShutdownDeadline">;
    cascadeGuard?: CascadeStopGuard;
    runStop: (entry: ActiveStopEntry) => Promise<void>;
    onFinish: (entry: ActiveStopEntry) => void;
  },
): { promise: Promise<void>; entry: ActiveStopEntry } {
  const entry = createStopEntry(
    params.stopOptions,
    params.strength,
    params.predecessor,
    params.unwindingScope,
    params.cascadeGuard,
  );
  const stopPromise = enqueuePluginOp(record, () => params.runStop(entry)).finally(() => {
    params.onFinish(entry);
  });
  entry.promise = stopPromise;
  entry.queueTail = record.opQueue;
  if (!params.cascadeGuard) {
    record.tailStop = entry;
    registerQueuedStop(record, entry);
  }
  return { promise: stopPromise, entry };
}

export function resolveStopEntryDeadline(entry: ActiveStopEntry): number | undefined {
  return resolveMinDeadline(resolveDeadlineAt(entry.options), entry.pendingDeadlineAt);
}

export function trySkipQueuedStart(
  record: RegisteredPlugin,
  opts: {
    skipForShutdown: boolean;
    activeShutdownDeadlineAt?: number;
    opSeq: number;
    transitionState: (
      rec: RegisteredPlugin,
      state: PluginLifecycleState,
      error?: string,
    ) => Promise<void>;
  },
): Promise<void> | undefined {
  const cancelingStop = findCancelingQueuedStop(record, opts.opSeq);
  if (!opts.skipForShutdown && !cancelingStop) return undefined;
  if (record.scope.getState() === "registered") {
    const skipDeadlineAt = resolveMinDeadline(
      opts.skipForShutdown ? opts.activeShutdownDeadlineAt : undefined,
      cancelingStop ? resolveStopEntryDeadline(cancelingStop) : undefined,
    );
    record.scope.tightenShutdownDeadline(skipDeadlineAt);
    if (cancelingStop) cancelingStop.unwindingScope = record.scope;
    return opts.transitionState(record, "stopped");
  }
  return Promise.resolve();
}
