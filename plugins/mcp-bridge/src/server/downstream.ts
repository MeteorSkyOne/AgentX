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
  formatDownstreamPublicView,
  planScopeReconciliation,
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

  /**
   * Reaps deleted, disabled, or config-superseded downstream child processes even while a
   * scoped CLI process is idle (never eagerly spawns replacements before an explicit RPC call).
   */
  private async reapStaleScopedServers(orgId: string, projectId: string): Promise<void> {
    if (this.stopped || !this.options.enabled || this.reapInProgress) return;
    if (typeof this.options.store?.listServersByProject !== "function") return;
    this.reapInProgress = true;
    try {
      const latestRecords = this.options.store.listServersByProject(orgId, projectId);
      const byId = new Map(latestRecords.map((r) => [r.id, r]));
      const tasks: Promise<unknown>[] = [];

      for (const [id, state] of this.states.entries()) {
        if (state.record.orgId !== orgId || state.record.projectId !== projectId) continue;
        const latest = byId.get(id);
        if (!latest) {
          tasks.push(this.removeServer(id));
          continue;
        }
        if (!latest.enabled) {
          if (state.client || state.status === "connected" || state.status === "starting") {
            tasks.push(this.syncServer(latest));
          }
          continue;
        }
        const latestSig = computeServerConfigSignature(latest);
        if (latestSig !== state.configSignature && state.client && !this.activeSyncs.has(id)) {
          tasks.push(
            this.withServerLock(id, async () => {
              const cur = this.states.get(id);
              if (!cur || cur.configSignature === latestSig) return;
              await this.stopClientOnly(id);
              cur.status = "stopped";
            }),
          );
        }
      }
      if (tasks.length > 0) {
        await Promise.allSettled(tasks);
      }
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
      const existing = this.states.get(record.id);
      if (!opts.force && existing && existing.configSignature === signature) {
        if (!record.enabled && !existing.client && existing.status === "disabled") {
          return this.toPublicView(existing);
        }
        if (
          record.enabled &&
          this.options.enabled &&
          !this.stopped &&
          existing.status === "connected" &&
          existing.client?.isAlive
        ) {
          return this.toPublicView(existing);
        }
      }

      await this.stopClientOnly(record.id);

      if (!this.options.enabled || this.stopped || !record.enabled) {
        const status: DownstreamServerStatus = !record.enabled ? "disabled" : "stopped";
        const state: RuntimeServerState = {
          record,
          configSignature: signature,
          status,
          lastError: null,
          client: null,
          tools: [],
        };
        this.states.set(record.id, state);
        return this.toPublicView(state);
      }

      const starting: RuntimeServerState = {
        record,
        configSignature: signature,
        status: "starting",
        lastError: null,
        client: null,
        tools: [],
      };
      this.states.set(record.id, starting);

      let cwd: string;
      try {
        cwd = resolveValidatedWorkspaceDir(
          this.options.chat,
          record.orgId,
          record.projectId,
          record.workspaceId,
        );
      } catch (err) {
        starting.status = "error";
        starting.lastError = err instanceof Error ? err.message : String(err);
        return this.toPublicView(starting);
      }

      const client = new StdioMcpClient({
        command: record.command,
        args: record.args,
        cwd,
        env: record.env,
        initTimeoutMs: this.options.initTimeoutMs,
        killGraceMs: this.options.killGraceMs,
      });
      this.liveClients.add(client);
      starting.client = client;

      try {
        const discovered = await client.connect((reason, cleanupPromise) => {
          const current = this.states.get(record.id);
          if (current && current.client === client && !this.stopped) {
            current.status = "error";
            current.lastError = redactDiagnosticText(reason, record.env);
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

        if (this.stopped) {
          this.liveClients.delete(client);
          await client.close();
          starting.client = null;
          starting.status = "stopped";
          return this.toPublicView(starting);
        }

        const tools = buildDownstreamProxyTools({
          record,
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
        starting.status = this.stopped ? "stopped" : "error";
        starting.lastError = this.stopped
          ? null
          : redactDiagnosticText(err instanceof Error ? err.message : String(err), record.env);
        starting.client = null;
        starting.tools = [];
        return this.toPublicView(starting);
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
