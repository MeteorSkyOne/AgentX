import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  CreateDownstreamServerInput,
  DownstreamServerPublicView,
  McpBridgeOverviewResponse,
  McpPolicy,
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
      setLoading(true);
      try {
        const data = await client.getOverview(projectId, signal);
        if (seq !== fetchSeqRef.current || ownerKeyRef.current !== expectedOwner) return;
        setOverview(data);
        setLoadError(null);
      } catch (err) {
        if (signal?.aborted) return;
        if (seq !== fetchSeqRef.current || ownerKeyRef.current !== expectedOwner) return;
        setLoadError(err instanceof Error ? err.message : "Failed to load MCP overview");
      } finally {
        if (seq === fetchSeqRef.current && ownerKeyRef.current === expectedOwner) {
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
    return () => controller.abort();
  }, [loadOverview]);

  const runMutation = useCallback(
    async (fn: () => Promise<void>): Promise<boolean> => {
      if (!projectId) return false;
      const expectedOwner = ownerKeyRef.current;
      setBusy(true);
      setActionError(null);
      try {
        await enqueueMcpMutation(expectedOwner, fn);
        if (ownerKeyRef.current === expectedOwner) {
          await loadOverview();
        }
        return true;
      } catch (err) {
        if (ownerKeyRef.current === expectedOwner) {
          setActionError(err instanceof Error ? err.message : "Operation failed");
        }
        return false;
      } finally {
        if (ownerKeyRef.current === expectedOwner) {
          setBusy(false);
        }
      }
    },
    [loadOverview, projectId],
  );

  const handleToggleProjectTool = (toolName: string, currentlyDisabled: boolean) => {
    if (!projectId || !overview) return;
    const current = overview.projectPolicy;
    const nextDisabled = new Set(current.disabledTools ?? []);
    if (currentlyDisabled) {
      nextDisabled.delete(toolName);
    } else {
      nextDisabled.add(toolName);
    }
    const nextPolicy: McpPolicy = {
      ...current,
      disabledTools: Array.from(nextDisabled).sort(),
    };
    void runMutation(async () => {
      await client.updateProjectPolicy(projectId, nextPolicy);
    });
  };

  const handleSaveAgentPolicy = (agentId: string, policy: McpPolicy) => {
    if (!projectId) return;
    void runMutation(async () => {
      await client.updateAgentPolicy(projectId, agentId, policy);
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
            onSaveAgentPolicy={handleSaveAgentPolicy}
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
