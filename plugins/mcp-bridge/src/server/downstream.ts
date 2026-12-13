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
  computeServerConfigSignature,
  finalizeInactiveServerState,
  formatDownstreamPublicView,
  planScopeReconciliation,
  planStaleReapActions,
  type RuntimeServerState,
} from "./downstream-proxy.ts";
import { redactDiagnosticText, resolveValidatedWorkspaceDir } from "./downstream-security.ts";
import type { McpCallScope } from "./protocol.ts";
import { raceWithAbort } from "./protocol-wire.ts";
import { createKeyedLock } from "./route-helpers.ts";
import type { McpBridgeStore } from "./store.ts";

export { resolveValidatedWorkspaceDir } from "./downstream-security.ts";

export interface DownstreamScopeFilter {
  orgId?: string;
  projectId?: string;
}

export interface DownstreamMcpManagerOptions {
  store: McpBridgeStore;
  chat: ChatServiceContract;
  enabled: boolean;
  /** Restricts startup & live reconciliation to a specific org/project scope (e.g. `agentx mcp`). */
  scopeFilter?: DownstreamScopeFilter;
  /** Background stale-server reaper interval in ms for scoped processes (default 500ms when scopeFilter is set). */
  reconcileIntervalMs?: number;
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

  constructor(private readonly options: DownstreamMcpManagerOptions) {}

  get externalServersEnabled(): boolean {
    return this.options.enabled;
  }

  private matchesScopeFilter(orgId: string, projectId: string): boolean {
    const filter = this.options.scopeFilter;
    if (!filter) return true;
    if (!filter.projectId) return false;
    if (projectId !== filter.projectId) return false;
    if (filter.orgId && orgId !== filter.orgId) return false;
    return true;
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
        return formatDownstreamPublicView({
          record,
          status: "stopped",
          lastError: null,
          toolCount: 0,
        });
      }
      const target = persisted;
      const targetSig = computeServerConfigSignature(target);
      const existing = this.states.get(target.id);
      if (!opts.force && existing && existing.configSignature === targetSig) {
        if (!target.enabled && !existing.client && existing.status === "disabled") {
          return this.toPublicView(existing);
        }
        if (
          target.enabled &&
          this.options.enabled &&
          !this.stopped &&
          existing.status === "connected" &&
          existing.client?.isAlive
        ) {
          return this.toPublicView(existing);
        }
      }

      await this.stopClientOnly(target.id);

      if (!this.options.enabled || this.stopped || !target.enabled) {
        const status: DownstreamServerStatus = !target.enabled ? "disabled" : "stopped";
        const state: RuntimeServerState = {
          record: target,
          configSignature: targetSig,
          status,
          lastError: null,
          client: null,
          tools: [],
        };
        this.states.set(target.id, state);
        return this.toPublicView(state);
      }

      const starting: RuntimeServerState = {
        record: target,
        configSignature: targetSig,
        status: "starting",
        lastError: null,
        client: null,
        tools: [],
      };
      this.states.set(target.id, starting);

      let cwd: string;
      try {
        cwd = resolveValidatedWorkspaceDir(
          this.options.chat,
          target.orgId,
          target.projectId,
          target.workspaceId,
        );
      } catch (err) {
        starting.status = "error";
        starting.lastError = err instanceof Error ? err.message : String(err);
        return this.toPublicView(starting);
      }

      const client = new StdioMcpClient({
        command: target.command,
        args: target.args,
        cwd,
        env: target.env,
        initTimeoutMs: this.options.initTimeoutMs,
        killGraceMs: this.options.killGraceMs,
      });
      this.liveClients.add(client);
      starting.client = client;

      try {
        const discovered = await client.connect((reason, cleanupPromise) => {
          const current = this.states.get(target.id);
          if (current && current.client === client && !this.stopped) {
            current.status = "error";
            current.lastError = redactDiagnosticText(reason, target.env);
            current.client = null;
            current.tools = [];
          }
          const tracked = cleanupPromise
            .catch(() => undefined)
            .then(() => client.close().catch(() => undefined))
            .finally(() => {
              this.liveClients.delete(client);
              this.pendingCleanups.delete(tracked);
            });
          this.pendingCleanups.add(tracked);
        });

        const latestAfter = hasStoreLookup ? this.options.store.getServerById(target.id) : target;
        if (
          this.stopped ||
          !latestAfter ||
          !latestAfter.enabled ||
          computeServerConfigSignature(latestAfter) !== targetSig
        ) {
          this.liveClients.delete(client);
          await client.close();
          return finalizeInactiveServerState({
            states: this.states,
            starting,
            fallbackRecord: target,
            latest: latestAfter,
            stopped: this.stopped,
          });
        }

        const tools = buildDownstreamProxyTools({
          record: target,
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
        const latestOnErr = hasStoreLookup ? this.options.store.getServerById(target.id) : target;
        return finalizeInactiveServerState({
          states: this.states,
          starting,
          fallbackRecord: target,
          latest: latestOnErr,
          stopped: this.stopped,
          errorText: redactDiagnosticText(
            err instanceof Error ? err.message : String(err),
            target.env,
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

  /**
   * Returns downstream proxy tools strictly belonging to `(scope.orgId, scope.projectId)`.
   * Never exposes tools across organizations or unrelated projects.
   */
  resolveToolsForScope(scope: McpCallScope): McpToolRegistration[] {
    if (!this.options.enabled || this.stopped || !scope.orgId || !scope.projectId) {
      return [];
    }
    const result: McpToolRegistration[] = [];
    for (const state of this.states.values()) {
      if (
        state.status === "connected" &&
        state.record.orgId === scope.orgId &&
        state.record.projectId === scope.projectId
      ) {
        result.push(...state.tools);
      }
    }
    return result;
  }

  async shutdownAll(): Promise<void> {
    this.stopped = true;
    if (this.reconcileTimer) {
      clearInterval(this.reconcileTimer);
      this.reconcileTimer = null;
    }
    const activeClients = Array.from(this.liveClients);
    this.liveClients.clear();
    await Promise.allSettled([
      ...activeClients.map((client) => client.close()),
      ...Array.from(this.pendingCleanups),
    ]);
    const ids = Array.from(this.states.keys());
    await Promise.allSettled(
      ids.map((id) =>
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
    if (this.pendingCleanups.size > 0) {
      await Promise.allSettled(Array.from(this.pendingCleanups));
    }
    this.states.clear();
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
