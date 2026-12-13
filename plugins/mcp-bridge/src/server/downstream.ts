import type { ChatServiceContract, McpToolRegistration } from "@agentx/plugin-sdk";
import type {
  DownstreamServerPublicView,
  DownstreamServerRecord,
  DownstreamServerStatus,
} from "../schema.ts";
import { type DownstreamDiscoveredTool, StdioMcpClient } from "./downstream-client.ts";
import {
  DownstreamPublicError,
  redactDiagnosticText,
  resolveValidatedWorkspaceDir,
  sanitizeToolSegment,
} from "./downstream-security.ts";
import type { McpCallScope } from "./protocol.ts";
import { raceWithAbort } from "./protocol-wire.ts";
import type { McpBridgeStore } from "./store.ts";

export { resolveValidatedWorkspaceDir } from "./downstream-security.ts";

interface RuntimeServerState {
  record: DownstreamServerRecord;
  status: DownstreamServerStatus;
  lastError: string | null;
  client: StdioMcpClient | null;
  tools: McpToolRegistration[];
}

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
  initTimeoutMs?: number;
  killGraceMs?: number;
}

export class DownstreamMcpManager {
  private readonly states = new Map<string, RuntimeServerState>();
  private readonly locks = new Map<string, Promise<unknown>>();
  private readonly liveClients = new Set<StdioMcpClient>();
  private readonly pendingCleanups = new Set<Promise<void>>();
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
  }

  /**
   * Reconciles live SQLite server state for `(orgId, projectId)` against in-memory clients so
   * cross-process disables, deletions, and edits (e.g. HTTP server -> connected `agentx mcp` CLI)
   * take effect immediately and stale child processes are terminated.
   */
  async reconcileScope(orgId: string, projectId: string, signal?: AbortSignal): Promise<void> {
    if (!this.options.enabled || this.stopped) return;
    if (!this.matchesScopeFilter(orgId, projectId)) return;
    if (typeof this.options.store?.listServersByProject !== "function") return;
    if (signal?.aborted) {
      throw signal.reason ?? new Error("Request cancelled");
    }

    const latestRecords = this.options.store.listServersByProject(orgId, projectId);
    const byId = new Map(latestRecords.map((r) => [r.id, r]));

    const toRemove: string[] = [];
    for (const [id, state] of this.states.entries()) {
      if (state.record.orgId === orgId && state.record.projectId === projectId && !byId.has(id)) {
        toRemove.push(id);
      }
    }
    if (toRemove.length > 0) {
      await raceWithAbort(Promise.allSettled(toRemove.map((id) => this.removeServer(id))), signal);
    }

    const toSync: DownstreamServerRecord[] = [];
    for (const rec of latestRecords) {
      const state = this.states.get(rec.id);
      if (!rec.enabled) {
        if (
          state &&
          (state.client || state.status === "connected" || state.status === "starting")
        ) {
          toSync.push(rec);
        } else if (state && state.record.updatedAt !== rec.updatedAt) {
          state.record = rec;
          state.status = "disabled";
          state.tools = [];
        }
        continue;
      }
      if (!state || state.record.updatedAt !== rec.updatedAt) {
        toSync.push(rec);
        continue;
      }
      if (!state.client && state.status !== "error" && state.status !== "starting") {
        toSync.push(rec);
      }
    }
    if (toSync.length > 0) {
      await raceWithAbort(Promise.allSettled(toSync.map((rec) => this.syncServer(rec))), signal);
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

  async syncServer(record: DownstreamServerRecord): Promise<DownstreamServerPublicView> {
    return this.withServerLock(record.id, async () => {
      await this.stopClientOnly(record.id);

      if (!this.options.enabled || this.stopped || !record.enabled) {
        const status: DownstreamServerStatus = !record.enabled ? "disabled" : "stopped";
        const state: RuntimeServerState = {
          record,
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

        const tools = this.buildProxyTools(record, client, discovered);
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
    return {
      id: record.id,
      orgId: record.orgId,
      projectId: record.projectId,
      name: record.name,
      slug: record.slug,
      command: record.command,
      args: record.args,
      envKeys: Object.keys(record.env).sort(),
      workspaceId: record.workspaceId,
      enabled: record.enabled,
      timeoutMs: record.timeoutMs,
      status: record.enabled ? (this.options.enabled ? "stopped" : "disabled") : "disabled",
      lastError: null,
      toolCount: 0,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
    };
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

  private buildProxyTools(
    record: DownstreamServerRecord,
    client: StdioMcpClient,
    discovered: DownstreamDiscoveredTool[],
  ): McpToolRegistration[] {
    const seen = new Set<string>();
    const tools: McpToolRegistration[] = [];
    for (const item of discovered) {
      const namespaced = `mcp.${record.slug}.${sanitizeToolSegment(item.rawName)}`;
      if (seen.has(namespaced)) continue;
      seen.add(namespaced);
      tools.push({
        name: namespaced,
        title: item.title,
        description: item.description || `Proxied MCP tool "${item.rawName}" from ${record.name}`,
        inputJsonSchema: item.inputJsonSchema,
        pluginId: `mcp-bridge:${record.slug}`,
        annotations: item.annotations,
        requiredRole: "member",
        execute: async (args, context) => {
          if (context?.orgId && context.orgId !== record.orgId) {
            throw new Error("Cross-organization tool access denied");
          }
          if (context?.projectId && context.projectId !== record.projectId) {
            throw new Error("Cross-project tool access denied");
          }
          if (typeof this.options.store?.getServerById === "function") {
            const latest = this.options.store.getServerById(record.id);
            if (
              !latest?.enabled ||
              latest.orgId !== record.orgId ||
              latest.projectId !== record.projectId ||
              latest.updatedAt !== record.updatedAt
            ) {
              await this.reconcileScope(record.orgId, record.projectId);
              throw new Error(`Downstream MCP server "${record.slug}" is disabled or outdated`);
            }
          }
          try {
            return await client.callTool(item.rawName, args, record.timeoutMs, context?.signal);
          } catch (err) {
            if (err instanceof DownstreamPublicError) throw err;
            const rawMsg = err instanceof Error ? err.message : String(err);
            if (/timed out|cancelled|canceled/i.test(rawMsg)) {
              throw new DownstreamPublicError(redactDiagnosticText(rawMsg, record.env));
            }
            throw new DownstreamPublicError(
              `Downstream MCP tool "${item.rawName}" on server "${record.slug}" failed`,
            );
          }
        },
      });
    }
    return tools;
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
    return {
      id: state.record.id,
      orgId: state.record.orgId,
      projectId: state.record.projectId,
      name: state.record.name,
      slug: state.record.slug,
      command: state.record.command,
      args: state.record.args,
      envKeys: Object.keys(state.record.env).sort(),
      workspaceId: state.record.workspaceId,
      enabled: state.record.enabled,
      timeoutMs: state.record.timeoutMs,
      status: state.status,
      lastError: state.lastError,
      toolCount: state.tools.length,
      createdAt: state.record.createdAt,
      updatedAt: state.record.updatedAt,
    };
  }

  private async withServerLock<T>(serverId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.locks.get(serverId) ?? Promise.resolve();
    const next = prev.catch(() => undefined).then(() => fn());
    this.locks.set(serverId, next);
    void next
      .catch(() => undefined)
      .finally(() => {
        if (this.locks.get(serverId) === next) {
          this.locks.delete(serverId);
        }
      });
    return next;
  }
}
