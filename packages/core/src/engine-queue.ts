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

function isLiveLifecycleState(state: PluginLifecycleState): boolean {
  return state === "active" || state === "starting" || state === "draining";
}

function hasGraphPath(
  adj: ReadonlyMap<string, Set<string>>,
  from: string,
  target: string,
): boolean {
  if (from === target) return true;
  const visited = new Set<string>([from]);
  const stack = [from];
  while (stack.length > 0) {
    const cur = stack.pop();
    if (!cur) continue;
    for (const next of adj.get(cur) ?? []) {
      if (next === target) return true;
      if (!visited.has(next)) {
        visited.add(next);
        stack.push(next);
      }
    }
  }
  return false;
}

export function resolveShutdownOrder(
  plugins: ReadonlyMap<string, RegisteredPlugin>,
  services: ServiceRegistry,
): string[] {
  const liveIds = new Set<string>();
  for (const [id, r] of plugins) {
    if (isLiveLifecycleState(r.scope.getState())) liveIds.add(id);
  }

  const hostOwnedServices = new Set<string>();
  const providerByService = new Map<string, string>();
  const liveProvidedServices = new Set<string>();

  // 1. Actual live service ownership from ServiceRegistry.
  // Host-owned services (owner not in plugins, e.g. "__host__") can never be claimed by manifests.
  for (const svcName of services.list()) {
    const owner = services.ownerOf(svcName);
    if (!owner) continue;
    if (plugins.has(owner)) {
      if (liveIds.has(owner)) {
        providerByService.set(svcName, owner);
        liveProvidedServices.add(svcName);
      }
    } else {
      hostOwnedServices.add(svcName);
    }
  }

  // 2. Allow only live plugins (e.g. still starting) to claim unclaimed non-host services.
  // Inactive/disabled plugins never claim services or introduce edges into the shutdown graph.
  for (const id of liveIds) {
    const r = plugins.get(id);
    if (!r) continue;
    for (const svc of r.definition.manifest.provides) {
      if (!hostOwnedServices.has(svc) && !providerByService.has(svc)) {
        providerByService.set(svc, id);
      }
    }
  }

  const dependents = new Map<string, Set<string>>();
  for (const id of plugins.keys()) dependents.set(id, new Set());

  // Phase A: Required dependencies among live plugins take strict precedence.
  for (const id of liveIds) {
    const r = plugins.get(id);
    if (!r) continue;
    for (const req of r.definition.manifest.inject.required) {
      const providerId = providerByService.get(req);
      if (providerId && providerId !== id && liveIds.has(providerId)) {
        dependents.get(providerId)?.add(id);
      }
    }
  }

  // Phase B: Optional dependencies whose services actually exist (or are starting), added only
  // when they do not introduce a cycle (preserving required-dependency precedence).
  for (const id of liveIds) {
    const r = plugins.get(id);
    if (!r) continue;
    for (const opt of r.definition.manifest.inject.optional) {
      const providerId = providerByService.get(opt);
      if (!providerId || providerId === id || !liveIds.has(providerId)) continue;
      const providerState = plugins.get(providerId)?.scope.getState();
      if (!liveProvidedServices.has(opt) && providerState !== "starting") continue;
      if (!hasGraphPath(dependents, id, providerId)) {
        dependents.get(providerId)?.add(id);
      }
    }
  }

  const ordered: string[] = [];
  const state = new Map<string, "visiting" | "done">();
  const visit = (id: string): void => {
    if (state.has(id)) return;
    state.set(id, "visiting");
    for (const depId of dependents.get(id) ?? []) {
      visit(depId);
    }
    state.set(id, "done");
    ordered.push(id);
  };

  for (const id of Array.from(plugins.keys()).reverse()) {
    visit(id);
  }
  return ordered;
}

export async function executeShutdownPasses(
  plugins: ReadonlyMap<string, RegisteredPlugin>,
  services: ServiceRegistry,
  stopOne: (id: string, opts: StopPluginOptions) => Promise<void>,
  options: StopPluginOptions,
  deadlineAt: number | undefined,
): Promise<void> {
  const unrecoveredErrors = new Map<string, unknown>();
  const runPass = async (ids: string[], force: boolean, clearOnSuccess: boolean): Promise<void> => {
    for (const id of ids) {
      try {
        await stopOne(id, { ...options, force, cascade: false, deadlineAt });
        if (clearOnSuccess) unrecoveredErrors.delete(id);
      } catch (err) {
        if (!unrecoveredErrors.has(id)) unrecoveredErrors.set(id, err);
      }
    }
  };

  const initialForce = options.force ?? false;
  await runPass(resolveShutdownOrder(plugins, services), initialForce, true);

  let prevLiveCount = Number.POSITIVE_INFINITY;
  for (;;) {
    const liveRemaining = resolveShutdownOrder(plugins, services).filter((id) => {
      const r = plugins.get(id);
      return r !== undefined && isLiveLifecycleState(r.scope.getState());
    });
    if (liveRemaining.length === 0) break;
    if (liveRemaining.length >= prevLiveCount) {
      if (!initialForce) {
        await runPass(liveRemaining, true, false);
      }
      break;
    }
    prevLiveCount = liveRemaining.length;
    await runPass(liveRemaining, initialForce, true);
  }

  const firstErr = unrecoveredErrors.values().next();
  if (!firstErr.done) throw firstErr.value;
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
