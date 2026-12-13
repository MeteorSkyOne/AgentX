import type { ChatServiceContract, McpToolRegistration } from "@agentx/plugin-sdk";
import type {
  DownstreamServerPublicView,
  DownstreamServerRecord,
  DownstreamServerStatus,
} from "../schema.ts";
import { StdioMcpClient } from "./downstream-client.ts";
import {
  type ActiveSyncEntry,
  buildDownstreamProxyTools,
  collectScopedTools,
  computeServerConfigSignature,
  createClientExitHandler,
  createStoppedView,
  type DownstreamScopeFilter,
  finalizeInactiveServerState,
  formatDownstreamPublicView,
  isServerStateUpToDate,
  matchesDownstreamScope,
  planScopeReconciliation,
  planStaleReapActions,
  type RuntimeServerState,
} from "./downstream-proxy.ts";
import { redactDiagnosticText, resolveValidatedWorkspaceDir } from "./downstream-security.ts";
import type { McpCallScope } from "./protocol.ts";
import { raceWithAbort } from "./protocol-wire.ts";
import { createKeyedLock } from "./route-helpers.ts";
import type { McpBridgeStore } from "./store.ts";

export type { DownstreamScopeFilter } from "./downstream-proxy.ts";
export { resolveValidatedWorkspaceDir } from "./downstream-security.ts";

export interface DownstreamMcpManagerOptions {
  store: McpBridgeStore;
  chat: ChatServiceContract;
  enabled: boolean;
  /** Restricts startup & live reconciliation to a specific org/project scope (e.g. `agentx mcp`). */
  scopeFilter?: DownstreamScopeFilter;
  /** Background stale-server reaper interval in ms for scoped processes (default 500ms when scopeFilter is set). */
  reconcileIntervalMs?: number;
  /** Optional abort signal (e.g. CLI SIGTERM/SIGINT) that cancels startup handshakes and reaps children immediately. */
  startupSignal?: AbortSignal;
  initTimeoutMs?: number;
  killGraceMs?: number;
}

export class DownstreamMcpManager {
  private readonly states = new Map<string, RuntimeServerState>();
  private readonly withServerLock = createKeyedLock();
  private readonly activeSyncs = new Map<string, ActiveSyncEntry>();
  private readonly liveClients = new Set<StdioMcpClient>();
  private readonly pendingCleanups = new Set<Promise<void>>();
  private reconcileTimer: ReturnType<typeof setInterval> | null = null;
  private reapInProgress = false;
  private stopped = false;
  private shutdownPromise: Promise<void> | null = null;
  private readonly onStartupAbort = () => {
    this.stopped = true;
    if (this.reconcileTimer) {
      clearInterval(this.reconcileTimer);
      this.reconcileTimer = null;
    }
    for (const client of Array.from(this.liveClients)) {
      void client.close();
    }
  };

  constructor(private readonly options: DownstreamMcpManagerOptions) {
    if (options.startupSignal) {
      if (options.startupSignal.aborted) {
        this.stopped = true;
      } else {
        options.startupSignal.addEventListener("abort", this.onStartupAbort, { once: true });
      }
    }
  }

  get externalServersEnabled(): boolean {
    return this.options.enabled;
  }

  private matchesScopeFilter(orgId: string, projectId: string): boolean {
    return matchesDownstreamScope(this.options.scopeFilter, orgId, projectId);
  }

  async startAll(): Promise<void> {
    if (!this.options.enabled || this.stopped) return;
    const filter = this.options.scopeFilter;
    if (filter && !filter.projectId) return;
    if (typeof this.options.store?.listAllServers !== "function") return;
    const records =
      filter?.orgId &&
      filter.projectId &&
      typeof this.options.store.listServersByProject === "function"
        ? this.options.store.listServersByProject(filter.orgId, filter.projectId)
        : this.options.store.listAllServers();
    await Promise.allSettled(
      records
        .filter((r) => r.enabled && this.matchesScopeFilter(r.orgId, r.projectId))
        .map((r) => this.syncServer(r)),
    );
    this.startBackgroundReaper();
  }

  private startBackgroundReaper(): void {
    if (this.stopped || !this.options.enabled || this.reconcileTimer) return;
    const filter = this.options.scopeFilter;
    if (!filter?.projectId || !filter.orgId) return;
    const intervalMs = this.options.reconcileIntervalMs ?? 500;
    if (intervalMs <= 0) return;
    const { orgId, projectId } = filter;
    this.reconcileTimer = setInterval(() => {
      void this.reapStaleScopedServers(orgId, projectId);
    }, intervalMs);
    this.reconcileTimer.unref?.();
  }

  private async reapStaleScopedServers(orgId: string, projectId: string): Promise<void> {
    if (this.stopped || !this.options.enabled || this.reapInProgress) return;
    if (typeof this.options.store?.listServersByProject !== "function") return;
    this.reapInProgress = true;
    try {
      const latestRecords = this.options.store.listServersByProject(orgId, projectId);
      const plan = planStaleReapActions(
        orgId,
        projectId,
        latestRecords,
        this.states,
        this.activeSyncs,
      );
      for (const client of plan.abortClients) void client.close();
      const tasks: Promise<unknown>[] = [
        ...plan.removeIds.map((id) => this.removeServer(id)),
        ...plan.disableRecords.map((rec) => this.syncServer(rec)),
        ...plan.stopStale.map(({ id, latestSig }) =>
          this.withServerLock(id, async () => {
            const cur = this.states.get(id);
            if (!cur || cur.configSignature === latestSig) return;
            await this.stopClientOnly(id);
            cur.status = "stopped";
          }),
        ),
      ];
      if (tasks.length > 0) await Promise.allSettled(tasks);
    } catch {
      // ignore transient SQLite busy errors on background tick
    } finally {
      this.reapInProgress = false;
    }
  }

  /**
   * Reconciles live SQLite server state for `(orgId, projectId)` against in-memory clients so
   * cross-process disables, deletions, and edits take effect immediately without duplicate spawns.
   */
  async reconcileScope(orgId: string, projectId: string, signal?: AbortSignal): Promise<void> {
    if (!this.options.enabled || this.stopped) return;
    if (!this.matchesScopeFilter(orgId, projectId)) return;
    if (typeof this.options.store?.listServersByProject !== "function") return;
    if (signal?.aborted) {
      throw signal.reason ?? new Error("Request cancelled");
    }

    const latestRecords = this.options.store.listServersByProject(orgId, projectId);
    const { toRemove, toAwait, toSync } = planScopeReconciliation(
      orgId,
      projectId,
      latestRecords,
      this.states,
      this.activeSyncs,
    );
    if (toRemove.length > 0) {
      await raceWithAbort(Promise.allSettled(toRemove.map((id) => this.removeServer(id))), signal);
    }
    const waitTasks: Promise<unknown>[] = [
      ...toAwait,
      ...toSync.map((rec) => this.syncServer(rec)),
    ];
    if (waitTasks.length > 0) {
      await raceWithAbort(Promise.allSettled(waitTasks), signal);
    }
  }

  async resolveToolsForScopeAsync(scope: McpCallScope): Promise<McpToolRegistration[]> {
    if (!this.options.enabled || this.stopped || !scope.orgId || !scope.projectId) {
      return [];
    }
    if (!this.matchesScopeFilter(scope.orgId, scope.projectId)) {
      return [];
    }
    await this.reconcileScope(scope.orgId, scope.projectId, scope.signal);
    return this.resolveToolsForScope(scope);
  }

  async syncServer(
    record: DownstreamServerRecord,
    opts: { force?: boolean } = {},
  ): Promise<DownstreamServerPublicView> {
    const signature = computeServerConfigSignature(record);
    if (!opts.force) {
      const inFlight = this.activeSyncs.get(record.id);
      if (inFlight && inFlight.signature === signature) {
        return inFlight.promise;
      }
    }

    const promise = this.withServerLock(record.id, async () => {
      const hasStoreLookup = typeof this.options.store?.getServerById === "function";
      const persisted = hasStoreLookup ? this.options.store.getServerById(record.id) : record;
      if (!persisted) {
        await this.stopClientOnly(record.id);
        this.states.delete(record.id);
        return createStoppedView(record);
      }
      const target = persisted;
      const targetSig = computeServerConfigSignature(target);
      const existing = this.states.get(target.id);
      if (
        !opts.force &&
        existing &&
        isServerStateUpToDate({
          existing,
          target,
          targetSig,
          enabled: this.options.enabled,
          stopped: this.stopped,
        })
      ) {
        return this.toPublicView(existing);
      }

      await this.stopClientOnly(target.id);

      // Re-read SQLite AFTER async old-process teardown (which may wait killGraceMs) so
      // disables, deletions, or newer updates committed during shutdown never spawn stale commands.
      const postStop = hasStoreLookup ? this.options.store.getServerById(record.id) : target;
      if (!postStop) {
        this.states.delete(record.id);
        return createStoppedView(target);
      }
      const active = postStop;
      const activeSig = computeServerConfigSignature(active);

      if (!this.options.enabled || this.stopped || !active.enabled) {
        const status: DownstreamServerStatus = !active.enabled ? "disabled" : "stopped";
        const state: RuntimeServerState = {
          record: active,
          configSignature: activeSig,
          status,
          lastError: null,
          client: null,
          tools: [],
        };
        this.states.set(active.id, state);
        return this.toPublicView(state);
      }

      const starting: RuntimeServerState = {
        record: active,
        configSignature: activeSig,
        status: "starting",
        lastError: null,
        client: null,
        tools: [],
      };
      this.states.set(active.id, starting);

      let cwd: string;
      try {
        cwd = resolveValidatedWorkspaceDir(
          this.options.chat,
          active.orgId,
          active.projectId,
          active.workspaceId,
        );
      } catch (err) {
        starting.status = "error";
        starting.lastError = err instanceof Error ? err.message : String(err);
        return this.toPublicView(starting);
      }

      const client = new StdioMcpClient({
        command: active.command,
        args: active.args,
        cwd,
        env: active.env,
        initTimeoutMs: this.options.initTimeoutMs,
        killGraceMs: this.options.killGraceMs,
      });
      this.liveClients.add(client);
      starting.client = client;

      try {
        const discovered = await client.connect(
          createClientExitHandler({
            serverId: active.id,
            serverEnv: active.env,
            client,
            states: this.states,
            liveClients: this.liveClients,
            pendingCleanups: this.pendingCleanups,
            isStopped: () => this.stopped,
          }),
          this.options.startupSignal,
        );

        const latestAfter = hasStoreLookup ? this.options.store.getServerById(active.id) : active;
        if (
          this.stopped ||
          !latestAfter ||
          !latestAfter.enabled ||
          computeServerConfigSignature(latestAfter) !== activeSig
        ) {
          this.liveClients.delete(client);
          await client.close();
          return finalizeInactiveServerState({
            states: this.states,
            starting,
            fallbackRecord: active,
            latest: latestAfter,
            stopped: this.stopped,
          });
        }

        const tools = buildDownstreamProxyTools({
          record: active,
          client,
          discovered,
          store: this.options.store,
          reconcileScope: (o, p, s) => this.reconcileScope(o, p, s),
        });
        starting.status = "connected";
        starting.lastError = null;
        starting.client = client;
        starting.tools = tools;
        return this.toPublicView(starting);
      } catch (err) {
        this.liveClients.delete(client);
        await client.close();
        const latestOnErr = hasStoreLookup ? this.options.store.getServerById(active.id) : active;
        return finalizeInactiveServerState({
          states: this.states,
          starting,
          fallbackRecord: active,
          latest: latestOnErr,
          stopped: this.stopped,
          errorText: redactDiagnosticText(
            err instanceof Error ? err.message : String(err),
            active.env,
          ),
        });
      }
    });

    this.activeSyncs.set(record.id, { signature, promise });
    void promise
      .catch(() => undefined)
      .finally(() => {
        if (this.activeSyncs.get(record.id)?.promise === promise) {
          this.activeSyncs.delete(record.id);
        }
      });
    return promise;
  }

  async removeServer(serverId: string): Promise<void> {
    await this.withServerLock(serverId, async () => {
      await this.stopClientOnly(serverId);
      this.states.delete(serverId);
    });
  }

  getPublicView(record: DownstreamServerRecord): DownstreamServerPublicView {
    const state = this.states.get(record.id);
    if (state) {
      return this.toPublicView({ ...state, record });
    }
    return formatDownstreamPublicView({
      record,
      status: record.enabled ? (this.options.enabled ? "stopped" : "disabled") : "disabled",
      lastError: null,
      toolCount: 0,
    });
  }

  resolveToolsForScope(scope: McpCallScope): McpToolRegistration[] {
    if (!this.options.enabled || this.stopped || !scope.orgId || !scope.projectId) {
      return [];
    }
    return collectScopedTools(this.states, scope.orgId, scope.projectId);
  }

  shutdownAll(): Promise<void> {
    if (this.shutdownPromise) return this.shutdownPromise;
    this.stopped = true;
    this.options.startupSignal?.removeEventListener("abort", this.onStartupAbort);
    if (this.reconcileTimer) {
      clearInterval(this.reconcileTimer);
      this.reconcileTimer = null;
    }
    this.shutdownPromise = (async () => {
      const activeClients = Array.from(this.liveClients);
      this.liveClients.clear();
      await Promise.allSettled([
        ...activeClients.map((client) => client.close()),
        ...Array.from(this.pendingCleanups),
      ]);
      await Promise.allSettled(
        Array.from(this.states.keys()).map((id) =>
          this.withServerLock(id, async () => {
            await this.stopClientOnly(id);
            const st = this.states.get(id);
            if (st) {
              st.status = "stopped";
              st.tools = [];
            }
          }),
        ),
      );
      if (this.pendingCleanups.size > 0) await Promise.allSettled(Array.from(this.pendingCleanups));
      this.states.clear();
    })();
    return this.shutdownPromise;
  }

  private async stopClientOnly(serverId: string): Promise<void> {
    const existing = this.states.get(serverId);
    if (!existing) return;
    const client = existing.client;
    existing.client = null;
    existing.tools = [];
    if (client) {
      this.liveClients.delete(client);
      await client.close();
    }
  }

  private toPublicView(state: RuntimeServerState): DownstreamServerPublicView {
    return formatDownstreamPublicView({
      record: state.record,
      status: state.status,
      lastError: state.lastError,
      toolCount: state.tools.length,
    });
  }
}
