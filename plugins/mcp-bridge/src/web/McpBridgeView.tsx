import { Button, Card, cn } from "@agentx/web-core/ui";
import { Plug, RefreshCw } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  CreateDownstreamServerInput,
  DownstreamServerPublicView,
  McpBridgeOverviewResponse,
} from "../schema.ts";
import { createMcpBridgeClient } from "./client.ts";
import { McpPolicySection } from "./McpPolicySection.tsx";
import { McpServersSection } from "./McpServersSection.tsx";
import { McpSetupSection } from "./McpSetupSection.tsx";
import {
  bumpMutationGenAndNotify,
  enqueueMcpMutation,
  getMutationGen,
  subscribeMcpMutations,
} from "./mcpQueue.ts";

export interface McpBridgeViewProps {
  orgId?: string | null;
  projectId?: string | null;
  token?: string | null;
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

  if (!projectId) {
    return (
      <div
        data-testid="mcp-bridge-view"
        className="flex h-full flex-col items-center justify-center gap-3 bg-background p-6 text-sm text-muted-foreground"
      >
        <Plug className="h-9 w-9 opacity-60" />
        <span>Select a project to view and configure MCP Bridge tools.</span>
      </div>
    );
  }

  return (
    <div
      data-testid="mcp-bridge-view"
      className="mx-auto grid max-w-4xl gap-4 bg-background p-4 text-foreground md:p-5"
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="font-display text-lg font-bold">MCP Bridge</h2>
          <p className="text-xs text-muted-foreground">
            Unified Model Context Protocol endpoint &amp; tool governance for this project.
          </p>
        </div>
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={loading || busy}
          onClick={() => void loadOverview()}
        >
          <RefreshCw className={cn("h-3.5 w-3.5", loading && "animate-spin")} />
          {loading ? "Refreshing..." : "Refresh"}
        </Button>
      </div>

      {loadError ? (
        <div
          role="alert"
          className="rounded-xl border-2 border-destructive/40 bg-destructive/10 px-3 py-2 text-xs font-semibold text-destructive"
        >
          {loadError}
        </div>
      ) : null}

      {actionError ? (
        <div
          role="alert"
          className="rounded-xl border-2 border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs font-semibold text-amber-700 dark:text-amber-300"
        >
          {actionError}
        </div>
      ) : null}

      {overview ? (
        <>
          <McpPolicySection
            tools={overview.tools}
            projectPolicy={overview.projectPolicy}
            agents={overview.agents}
            canManage={overview.canManage}
            busy={busy}
            onToggleProjectTool={(toolName, currentlyDisabled) => {
              void runMutation(async () => {
                await client.toggleProjectTool(projectId, { toolName, enabled: currentlyDisabled });
              });
            }}
            onToggleAgentTool={(agentId, toolName, currentlyBlocked) => {
              void runMutation(async () => {
                await client.toggleAgentTool(projectId, agentId, {
                  toolName,
                  enabled: currentlyBlocked,
                });
              });
            }}
          />
          <McpSetupSection setup={overview.setup} />
          <McpServersSection
            servers={overview.servers}
            externalServersEnabled={overview.externalServersEnabled}
            canManage={overview.canManage}
            busy={busy}
            onCreate={(input: CreateDownstreamServerInput) =>
              runMutation(async () => {
                await client.createServer(projectId, input);
              })
            }
            onToggleEnabled={(server: DownstreamServerPublicView) => {
              void runMutation(async () => {
                await client.updateServer(server.id, { enabled: !server.enabled });
              });
            }}
            onRestart={(serverId: string) => {
              void runMutation(async () => {
                await client.restartServer(serverId);
              });
            }}
            onDelete={(serverId: string) => {
              void runMutation(async () => {
                await client.deleteServer(serverId);
              });
            }}
          />
        </>
      ) : !loadError ? (
        <Card className="items-center justify-center py-8 text-xs text-muted-foreground">
          Loading MCP bridge...
        </Card>
      ) : null}
    </div>
  );
}
