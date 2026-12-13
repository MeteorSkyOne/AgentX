import type { McpToolRegistration } from "@agentx/plugin-sdk";
import type {
  DownstreamServerPublicView,
  DownstreamServerRecord,
  DownstreamServerStatus,
} from "../schema.ts";
import type { DownstreamDiscoveredTool, StdioMcpClient } from "./downstream-client.ts";
import {
  DownstreamPublicError,
  redactDiagnosticText,
  sanitizeToolSegment,
} from "./downstream-security.ts";
import type { McpBridgeStore } from "./store.ts";

export interface DownstreamScopeFilter {
  orgId?: string;
  projectId?: string;
}

export function matchesDownstreamScope(
  filter: DownstreamScopeFilter | undefined,
  orgId: string,
  projectId: string,
): boolean {
  if (!filter) return true;
  if (!filter.projectId || projectId !== filter.projectId) return false;
  return !filter.orgId || orgId === filter.orgId;
}

export function collectScopedTools(
  states: Map<string, RuntimeServerState>,
  orgId: string,
  projectId: string,
): McpToolRegistration[] {
  const result: McpToolRegistration[] = [];
  for (const state of states.values()) {
    if (
      state.status === "connected" &&
      state.record.orgId === orgId &&
      state.record.projectId === projectId
    ) {
      result.push(...state.tools);
    }
  }
  return result;
}

export interface RuntimeServerState {
  record: DownstreamServerRecord;
  configSignature: string;
  status: DownstreamServerStatus;
  lastError: string | null;
  client: StdioMcpClient | null;
  tools: McpToolRegistration[];
}

export interface ActiveSyncEntry {
  signature: string;
  promise: Promise<DownstreamServerPublicView>;
}

export function planScopeReconciliation(
  orgId: string,
  projectId: string,
  latestRecords: DownstreamServerRecord[],
  states: Map<string, RuntimeServerState>,
  activeSyncs: Map<string, ActiveSyncEntry>,
): {
  toRemove: string[];
  toAwait: Promise<unknown>[];
  toSync: DownstreamServerRecord[];
} {
  const byId = new Map(latestRecords.map((r) => [r.id, r]));
  const toRemove: string[] = [];
  for (const [id, state] of states.entries()) {
    if (state.record.orgId === orgId && state.record.projectId === projectId && !byId.has(id)) {
      toRemove.push(id);
    }
  }
  const toAwait: Promise<unknown>[] = [];
  const toSync: DownstreamServerRecord[] = [];
  for (const rec of latestRecords) {
    const signature = computeServerConfigSignature(rec);
    const inFlight = activeSyncs.get(rec.id);
    if (inFlight && inFlight.signature === signature) {
      toAwait.push(inFlight.promise);
      continue;
    }
    const state = states.get(rec.id);
    if (!rec.enabled) {
      if (
        inFlight ||
        (state && (state.client || state.status === "connected" || state.status === "starting"))
      ) {
        toSync.push(rec);
      } else if (state && state.configSignature !== signature) {
        state.record = rec;
        state.configSignature = signature;
        state.status = "disabled";
        state.tools = [];
      }
      continue;
    }
    if (
      !state ||
      state.configSignature !== signature ||
      (!state.client && state.status !== "error")
    ) {
      toSync.push(rec);
    }
  }
  return { toRemove, toAwait, toSync };
}

export function planStaleReapActions(
  orgId: string,
  projectId: string,
  latestRecords: DownstreamServerRecord[],
  states: Map<string, RuntimeServerState>,
  activeSyncs: Map<string, ActiveSyncEntry>,
): {
  abortClients: StdioMcpClient[];
  removeIds: string[];
  disableRecords: DownstreamServerRecord[];
  stopStale: Array<{ id: string; latestSig: string }>;
} {
  const byId = new Map(latestRecords.map((r) => [r.id, r]));
  const abortClients: StdioMcpClient[] = [];
  const removeIds: string[] = [];
  const disableRecords: DownstreamServerRecord[] = [];
  const stopStale: Array<{ id: string; latestSig: string }> = [];

  for (const [id, state] of states.entries()) {
    if (state.record.orgId !== orgId || state.record.projectId !== projectId) continue;
    const latest = byId.get(id);
    if (!latest) {
      if (state.status === "starting" && state.client) abortClients.push(state.client);
      removeIds.push(id);
      continue;
    }
    if (!latest.enabled) {
      if (state.status === "starting" && state.client) abortClients.push(state.client);
      if (state.client || state.status === "connected" || state.status === "starting") {
        disableRecords.push(latest);
      }
      continue;
    }
    const latestSig = computeServerConfigSignature(latest);
    if (latestSig !== state.configSignature && state.client && !activeSyncs.has(id)) {
      stopStale.push({ id, latestSig });
    }
  }
  return { abortClients, removeIds, disableRecords, stopStale };
}

export function finalizeInactiveServerState(params: {
  states: Map<string, RuntimeServerState>;
  starting: RuntimeServerState;
  fallbackRecord: DownstreamServerRecord;
  latest: DownstreamServerRecord | null;
  stopped: boolean;
  errorText?: string | null;
}): DownstreamServerPublicView {
  const { states, starting, fallbackRecord, latest, stopped, errorText = null } = params;
  if (!latest) {
    states.delete(fallbackRecord.id);
    return formatDownstreamPublicView({
      record: fallbackRecord,
      status: "stopped",
      lastError: null,
      toolCount: 0,
    });
  }
  starting.record = latest;
  starting.configSignature = computeServerConfigSignature(latest);
  starting.client = null;
  starting.tools = [];
  starting.status = stopped
    ? "stopped"
    : !latest.enabled
      ? "disabled"
      : errorText
        ? "error"
        : "stopped";
  starting.lastError = stopped || !latest.enabled ? null : errorText;
  return formatDownstreamPublicView({
    record: starting.record,
    status: starting.status,
    lastError: starting.lastError,
    toolCount: 0,
  });
}

export function isServerStateUpToDate(params: {
  existing: RuntimeServerState | undefined;
  target: DownstreamServerRecord;
  targetSig: string;
  enabled: boolean;
  stopped: boolean;
}): boolean {
  const { existing, target, targetSig, enabled, stopped } = params;
  if (!existing || existing.configSignature !== targetSig) return false;
  if (!target.enabled && !existing.client && existing.status === "disabled") return true;
  return (
    target.enabled &&
    enabled &&
    !stopped &&
    existing.status === "connected" &&
    existing.client?.isAlive === true
  );
}

export function createStoppedView(record: DownstreamServerRecord): DownstreamServerPublicView {
  return formatDownstreamPublicView({ record, status: "stopped", lastError: null, toolCount: 0 });
}

export function createClientExitHandler(params: {
  serverId: string;
  serverEnv: Record<string, string>;
  client: StdioMcpClient;
  states: Map<string, RuntimeServerState>;
  liveClients: Set<StdioMcpClient>;
  pendingCleanups: Set<Promise<void>>;
  isStopped: () => boolean;
}): (reason: string, cleanupPromise: Promise<void>) => void {
  const { serverId, serverEnv, client, states, liveClients, pendingCleanups, isStopped } = params;
  return (reason, cleanupPromise) => {
    const current = states.get(serverId);
    if (current && current.client === client && !isStopped()) {
      current.status = "error";
      current.lastError = redactDiagnosticText(reason, serverEnv);
      current.client = null;
      current.tools = [];
    }
    const tracked = cleanupPromise
      .catch(() => undefined)
      .then(() => client.close().catch(() => undefined))
      .finally(() => {
        liveClients.delete(client);
        pendingCleanups.delete(tracked);
      });
    pendingCleanups.add(tracked);
  };
}

export function computeServerConfigSignature(record: DownstreamServerRecord): string {
  return JSON.stringify({
    updatedAt: record.updatedAt,
    enabled: record.enabled,
    command: record.command,
    args: record.args,
    env: Object.keys(record.env)
      .sort()
      .map((k) => [k, record.env[k]]),
    workspaceId: record.workspaceId,
    timeoutMs: record.timeoutMs,
  });
}

export function formatDownstreamPublicView(params: {
  record: DownstreamServerRecord;
  status: DownstreamServerStatus;
  lastError: string | null;
  toolCount: number;
}): DownstreamServerPublicView {
  const { record, status, lastError, toolCount } = params;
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
    status,
    lastError,
    toolCount,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}

export function buildDownstreamProxyTools(params: {
  record: DownstreamServerRecord;
  client: StdioMcpClient;
  discovered: DownstreamDiscoveredTool[];
  store: McpBridgeStore;
  reconcileScope: (orgId: string, projectId: string, signal?: AbortSignal) => Promise<void>;
}): McpToolRegistration[] {
  const { record, client, discovered, store, reconcileScope } = params;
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
        if (typeof store?.getServerById === "function") {
          const latest = store.getServerById(record.id);
          if (
            !latest?.enabled ||
            latest.orgId !== record.orgId ||
            latest.projectId !== record.projectId ||
            latest.updatedAt !== record.updatedAt
          ) {
            await reconcileScope(record.orgId, record.projectId, context?.signal);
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
