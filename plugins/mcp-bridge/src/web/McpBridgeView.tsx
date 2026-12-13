import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  CreateDownstreamServerInput,
  DownstreamServerPublicView,
  McpBridgeOverviewResponse,
} from "../schema.ts";
import { createMcpBridgeClient } from "./client.ts";
import { McpPolicyPanel } from "./McpPolicyPanel.tsx";
import { McpServersPanel } from "./McpServersPanel.tsx";

export interface McpBridgeViewProps {
  orgId?: string;
  projectId?: string;
  token?: string | null;
}

const mutationQueues = new Map<string, Promise<unknown>>();
const mutationGenByScope = new Map<string, number>();
const mutationListenersByScope = new Map<string, Set<() => void>>();

function getMutationGen(scopeKey: string): number {
  return mutationGenByScope.get(scopeKey) ?? 0;
}

function bumpMutationGenAndNotify(scopeKey: string): void {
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

function subscribeMcpMutations(scopeKey: string, listener: () => void): () => void {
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

function enqueueMcpMutation<T>(scopeKey: string, task: () => Promise<T>): Promise<T> {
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

export function McpBridgeView({ projectId, token = null }: McpBridgeViewProps) {
  const tokenRef = useRef<string | null>(token);
  tokenRef.current = token;

  const client = useMemo(() => createMcpBridgeClient(() => tokenRef.current), []);
  const ownerKey = `${token ?? ""}::${projectId ?? ""}`;
  const ownerKeyRef = useRef(ownerKey);
  ownerKeyRef.current = ownerKey;

  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const fetchSeqRef = useRef(0);
  const [overview, setOverview] = useState<McpBridgeOverviewResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const loadOverview = useCallback(
    async (signal?: AbortSignal) => {
      const expectedOwner = ownerKey;
      if (!projectId) {
        setOverview(null);
        setLoadError(null);
        return;
      }
      const seq = ++fetchSeqRef.current;
      const startGen = getMutationGen(expectedOwner);
      setLoading(true);
      try {
        const data = await client.getOverview(projectId, signal);
        if (
          !mountedRef.current ||
          seq !== fetchSeqRef.current ||
          ownerKeyRef.current !== expectedOwner
        ) {
          return;
        }
        // If a cross-mount or concurrent mutation settled while this GET was in flight,
        // discard the stale snapshot and re-fetch authoritative state immediately.
        if (getMutationGen(expectedOwner) !== startGen) {
          void loadOverview(signal);
          return;
        }
        setOverview(data);
        setLoadError(null);
      } catch (err) {
        if (signal?.aborted) return;
        if (
          !mountedRef.current ||
          seq !== fetchSeqRef.current ||
          ownerKeyRef.current !== expectedOwner
        ) {
          return;
        }
        setLoadError(err instanceof Error ? err.message : "Failed to load MCP overview");
      } finally {
        if (
          mountedRef.current &&
          seq === fetchSeqRef.current &&
          ownerKeyRef.current === expectedOwner
        ) {
          setLoading(false);
        }
      }
    },
    [client, ownerKey, projectId],
  );

  useEffect(() => {
    const controller = new AbortController();
    setOverview(null);
    setActionError(null);
    setLoadError(null);
    void loadOverview(controller.signal);
    const unsubscribe = subscribeMcpMutations(ownerKey, () => {
      if (mountedRef.current && ownerKeyRef.current === ownerKey) {
        void loadOverview(controller.signal);
      }
    });
    return () => {
      unsubscribe();
      controller.abort();
    };
  }, [loadOverview, ownerKey]);

  const runMutation = useCallback(
    async (fn: () => Promise<void>): Promise<boolean> => {
      if (!projectId) return false;
      const expectedOwner = ownerKeyRef.current;
      setBusy(true);
      setActionError(null);
      try {
        await enqueueMcpMutation(expectedOwner, async () => {
          await fn();
          // Notify BOTH current and any newly remounted instance for this scope
          bumpMutationGenAndNotify(expectedOwner);
        });
        return true;
      } catch (err) {
        if (mountedRef.current && ownerKeyRef.current === expectedOwner) {
          setActionError(err instanceof Error ? err.message : "Operation failed");
        }
        return false;
      } finally {
        if (mountedRef.current && ownerKeyRef.current === expectedOwner) {
          setBusy(false);
        }
      }
    },
    [projectId],
  );

  const handleToggleProjectTool = (toolName: string, currentlyDisabled: boolean) => {
    if (!projectId) return;
    void runMutation(async () => {
      await client.toggleProjectTool(projectId, { toolName, enabled: currentlyDisabled });
    });
  };

  const handleToggleAgentTool = (agentId: string, toolName: string, currentlyBlocked: boolean) => {
    if (!projectId) return;
    void runMutation(async () => {
      await client.toggleAgentTool(projectId, agentId, { toolName, enabled: currentlyBlocked });
    });
  };

  const handleCreateServer = (input: CreateDownstreamServerInput): Promise<boolean> => {
    if (!projectId) return Promise.resolve(false);
    return runMutation(async () => {
      await client.createServer(projectId, input);
    });
  };

  const handleToggleServerEnabled = (server: DownstreamServerPublicView) => {
    void runMutation(async () => {
      await client.updateServer(server.id, { enabled: !server.enabled });
    });
  };

  const handleRestartServer = (serverId: string) => {
    void runMutation(async () => {
      await client.restartServer(serverId);
    });
  };

  const handleDeleteServer = (serverId: string) => {
    void runMutation(async () => {
      await client.deleteServer(serverId);
    });
  };

  if (!projectId) {
    return (
      <div className="p-6 text-sm text-slate-400">
        Select a project to view and configure MCP Bridge tools.
      </div>
    );
  }

  return (
    <div data-testid="mcp-bridge-view" className="mx-auto max-w-4xl space-y-4 p-4">
      <div className="flex items-center justify-between gap-2">
        <div>
          <h2 className="text-base font-semibold text-slate-100">MCP Bridge</h2>
          <p className="text-xs text-slate-400">
            Unified Model Context Protocol endpoint &amp; tool governance for this project.
          </p>
        </div>
        <button
          type="button"
          disabled={loading || busy}
          onClick={() => void loadOverview()}
          className="rounded border border-slate-700 bg-slate-800 px-3 py-1 text-xs text-slate-200 hover:bg-slate-700 disabled:opacity-50"
        >
          {loading ? "Refreshing..." : "Refresh"}
        </button>
      </div>

      {loadError && (
        <div
          role="alert"
          className="rounded border border-rose-800 bg-rose-950/60 px-3 py-2 text-xs text-rose-200"
        >
          {loadError}
        </div>
      )}

      {actionError && (
        <div
          role="alert"
          className="rounded border border-amber-800 bg-amber-950/60 px-3 py-2 text-xs text-amber-200"
        >
          {actionError}
        </div>
      )}

      {overview ? (
        <>
          <McpPolicyPanel
            tools={overview.tools}
            projectPolicy={overview.projectPolicy}
            agents={overview.agents}
            setup={overview.setup}
            canManage={overview.canManage}
            busy={busy}
            onToggleProjectTool={handleToggleProjectTool}
            onToggleAgentTool={handleToggleAgentTool}
          />
          <McpServersPanel
            servers={overview.servers}
            externalServersEnabled={overview.externalServersEnabled}
            canManage={overview.canManage}
            busy={busy}
            onCreate={handleCreateServer}
            onToggleEnabled={handleToggleServerEnabled}
            onRestart={handleRestartServer}
            onDelete={handleDeleteServer}
          />
        </>
      ) : (
        !loadError && <div className="text-xs text-slate-400">Loading MCP bridge...</div>
      )}
    </div>
  );
}
