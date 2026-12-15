import { definePlugin } from "@agentx/plugin-sdk";
import { MCP_BRIDGE_PLUGIN_ID } from "../schema.ts";
import { createBuiltinMcpTools } from "./builtin-tools.ts";
import { DownstreamMcpManager, type DownstreamScopeFilter } from "./downstream.ts";
import { MCP_BRIDGE_MIGRATIONS, MCP_BRIDGE_TABLE_PREFIX } from "./migrations.ts";
import { McpProtocolServer } from "./protocol.ts";
import { raceWithAbort } from "./protocol-wire.ts";
import { createMcpBridgeRoutes, type McpBridgeRoutes } from "./routes.ts";
import { McpBridgeStore } from "./store.ts";

export {
  JSONRPC_INVALID_PARAMS,
  JSONRPC_INVALID_REQUEST,
  JSONRPC_METHOD_NOT_FOUND,
  JSONRPC_PARSE_ERROR,
  JSONRPC_SERVER_ERROR,
  type JsonRpcError,
  type JsonRpcResponse,
  type McpCallScope,
  McpProtocolServer,
} from "./protocol.ts";
export {
  MAX_STDIO_LINE_BYTES,
  type ServeMcpStdioOptions,
  type ServeMcpStdioResult,
  serveMcpStdio,
} from "./stdio.ts";
export {
  buildTranscriptPost,
  renderTranscriptPage,
  searchTranscriptPost,
} from "./transcript.ts";
export type { McpBridgeRoutes };

export interface McpBridgePluginOptions {
  /** Override default data directory for attachment lookup & CLI setup commands. */
  dataDir?: string;
  /** Override DB path displayed in CLI setup commands. */
  dbPath?: string;
  /**
   * Restricts downstream server startup & reconciliation to a specific org/project scope
   * (used by `agentx mcp` CLI so unrelated projects' downstream servers are never spawned).
   */
  scopeFilter?: DownstreamScopeFilter;
  /**
   * Controls whether external downstream stdio MCP servers may be created/spawned.
   * Defaults to `false` unless `AGENTX_MCP_EXTERNAL_SERVERS_ENABLED=1|true|yes`.
   */
  externalServersEnabled?: boolean;
  /** Optional abort signal (e.g. CLI SIGTERM/SIGINT) to cancel startup handshakes cleanly. */
  startupSignal?: AbortSignal;
  defaultCallTimeoutMs?: number;
  maxConcurrentCalls?: number;
  downstreamInitTimeoutMs?: number;
  downstreamKillGraceMs?: number;
  drainTimeoutMs?: number;
}

export interface McpBridgeRuntimeService {
  readonly protocol: McpProtocolServer;
  readonly store: McpBridgeStore;
  readonly downstream: DownstreamMcpManager;
}

function resolveDefaultExternalServersEnabled(): boolean {
  const raw = process.env.AGENTX_MCP_EXTERNAL_SERVERS_ENABLED?.trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes";
}

export function createMcpBridgePlugin(options: McpBridgePluginOptions = {}) {
  return definePlugin({
    manifest: {
      id: MCP_BRIDGE_PLUGIN_ID,
      name: "MCP Bridge",
      version: "2.0.0",
      description:
        "Aggregates kernel and plugin MCP tools with org/project/agent policies, built-in post lookup, HTTP/stdio JSON-RPC 2.0, and optional external stdio MCP servers",
      engineVersion: "^2.0.0",
      mode: "in-process",
      inject: {
        required: ["auth", "chat", "db", "mcp", "httpRouterRegistry"],
        optional: [],
      },
      provides: ["mcpBridge"],
      permissions: [
        "chat:read",
        "agents:read",
        "agents:write",
        "workspace:read",
        "mcp:register",
        "db:tables",
        "http:routes",
      ],
      contributes: {
        uiSlots: ["nav.projectViews"],
        mcpTools: ["get_post", "search_post", "get_attachment"],
      },
    },

    async setup(ctx) {
      const auth = ctx.service("auth");
      const chat = ctx.service("chat");
      const dbService = ctx.service("db");
      const mcp = ctx.service("mcp");
      const routers = ctx.service("httpRouterRegistry");

      const sql = dbService.forPlugin(ctx.pluginId, { tablePrefix: MCP_BRIDGE_TABLE_PREFIX });
      if (!sql.isReadonly) {
        sql.migrate(MCP_BRIDGE_MIGRATIONS);
      }

      const store = new McpBridgeStore(sql);
      const externalServersEnabled =
        options.externalServersEnabled ?? resolveDefaultExternalServersEnabled();

      const resolvedDataDir = options.dataDir ?? process.env.AGENTX_DATA_DIR;
      const resolvedDbPath = options.dbPath ?? process.env.AGENTX_DB_PATH;

      const downstream = new DownstreamMcpManager({
        store,
        chat,
        enabled: externalServersEnabled,
        scopeFilter: options.scopeFilter,
        startupSignal: options.startupSignal,
        initTimeoutMs: options.downstreamInitTimeoutMs,
        killGraceMs: options.downstreamKillGraceMs,
      });

      const protocol = new McpProtocolServer({
        mcp,
        resolveScopedTools: (scope) => downstream.resolveToolsForScopeAsync(scope),
        resolveLivePolicy: (scope) => {
          const projectPolicy =
            scope.orgId && scope.projectId
              ? store.getProjectPolicy(scope.orgId, scope.projectId)
              : scope.projectPolicy;
          if (!scope.agentId) {
            return { projectPolicy, agentPolicy: scope.agentPolicy };
          }
          const agent = chat.getAgent?.(scope.agentId) ?? null;
          if (!agent || (scope.orgId && agent.orgId !== scope.orgId)) {
            return { projectPolicy, agentPolicy: null, deniedReason: "agent_not_found" };
          }
          return { projectPolicy, agentPolicy: agent.mcpConfig };
        },
        defaultTimeoutMs: options.defaultCallTimeoutMs,
        maxConcurrentCalls: options.maxConcurrentCalls,
      });

      // Register built-in read-only forum post lookup tools via LIFO effects
      const builtinTools = createBuiltinMcpTools({
        chat,
        auth,
        dataDir: resolvedDataDir,
      });
      for (const tool of builtinTools) {
        await ctx.effect(() => mcp.register(tool));
      }

      // Mount dynamic HTTP sub-router bound to plugin lifecycle
      const routes = createMcpBridgeRoutes({
        auth,
        chat,
        mcp,
        store,
        downstream,
        protocol,
        dbPath: resolvedDbPath,
        dataDir: resolvedDataDir,
      });
      await ctx.effect(() => routers.register(ctx.pluginId, routes));

      // Expose runtime service for `agentx mcp` CLI stdio bridge
      ctx.provide("mcpBridge", { protocol, store, downstream });

      // Three-phase lifecycle: Quiesce -> Drain (cancel active calls + kill downstream process groups) -> LIFO effects
      ctx.onQuiesce(() => {
        protocol.quiesce();
      });

      ctx.onDrain(async ({ signal }) => {
        await protocol.drain(options.drainTimeoutMs ?? 2_000);
        // Kick off shared downstream shutdown immediately; if a stubborn child exceeds the
        // drain window, LIFO ctx.effect awaits the exact same shutdownPromise to completion.
        await raceWithAbort(downstream.shutdownAll(), signal).catch(() => {});
      });

      await ctx.effect(() => async () => {
        protocol.cancelAll("Plugin stopped");
        await downstream.shutdownAll();
      });

      // Start configured enabled downstream servers (best-effort per server so one broken child never blocks startup)
      if (externalServersEnabled) {
        await downstream.startAll();
      }
    },
  });
}

export default createMcpBridgePlugin();
