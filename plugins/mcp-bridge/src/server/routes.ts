import { existsSync, realpathSync } from "node:fs";
import type {
  AuthServiceContract,
  ChatServiceContract,
  McpRegistryContract,
} from "@agentx/plugin-sdk";
import type { User } from "@agentx/protocol";
import { Hono } from "hono";
import {
  CreateDownstreamServerSchema,
  MCP_SUPPORTED_PROTOCOL_VERSIONS,
  type McpAgentPolicySummary,
  type McpBridgeOverviewResponse,
  McpPolicySchema,
  type McpToolOverviewItem,
  ToggleToolPolicySchema,
  UpdateDownstreamServerSchema,
} from "../schema.ts";
import type { DownstreamMcpManager } from "./downstream.ts";
import { evaluateToolAccess, isOrgAdminRole } from "./policy.ts";
import type { McpCallScope, McpProtocolServer } from "./protocol.ts";
import {
  buildSetupCommands,
  createKeyedLock,
  readHostUser,
  resolveOptionalWorkspacePath,
  resolveProjectAccess as resolveProjectAccessBase,
  resolveServerAccess as resolveServerAccessBase,
} from "./route-helpers.ts";
import {
  applyToolToggleToPolicy,
  type McpBridgeStore,
  McpPolicyLimitError,
  McpServerLimitError,
  McpServerSlugConflictError,
} from "./store.ts";

export interface McpBridgeRoutesDeps {
  auth: AuthServiceContract;
  chat: ChatServiceContract;
  mcp: McpRegistryContract;
  store: McpBridgeStore;
  downstream: DownstreamMcpManager;
  protocol: McpProtocolServer;
  dbPath?: string;
  dataDir?: string;
}

export function createMcpBridgeRoutes(deps: McpBridgeRoutesDeps) {
  const { auth, chat, mcp, store, downstream, protocol } = deps;
  const withAgentLock = createKeyedLock();
  const resolveProjectAccess = (user: User | undefined, projectId: string) =>
    resolveProjectAccessBase(auth, chat, user, projectId);
  const resolveServerAccess = (user: User | undefined, serverId: string) =>
    resolveServerAccessBase(auth, store, user, serverId);

  return new Hono()
    .get("/projects/:projectId/overview", async (c) => {
      const access = resolveProjectAccess(readHostUser(c.env), c.req.param("projectId"));
      if (!access.ok) return c.json({ error: access.error }, access.status);

      const { project, org } = access;
      const projectPolicy = store.getProjectPolicy(project.orgId, project.id);
      const canManage = isOrgAdminRole(org.role);

      const scope: McpCallScope = {
        orgId: project.orgId,
        projectId: project.id,
        userRole: org.role,
      };
      const globalTools = mcp.list ? mcp.list() : [];
      const downstreamTools = await downstream.resolveToolsForScopeAsync(scope);
      const mergedTools = new Map<string, McpToolOverviewItem>();

      for (const t of [...globalTools, ...downstreamTools]) {
        if (mergedTools.has(t.name)) continue;
        const decision = evaluateToolAccess(t, { projectPolicy, userRole: org.role });
        mergedTools.set(t.name, {
          name: t.name,
          title: t.title,
          description: t.description,
          pluginId: t.pluginId,
          readOnly: t.annotations?.readOnlyHint === true,
          requiredRole: t.requiredRole ?? "member",
          enabledInProject: decision.allowed,
          ...(decision.reason ? { projectDenyReason: decision.reason } : {}),
        });
      }

      const tools = Array.from(mergedTools.values()).sort((a, b) => a.name.localeCompare(b.name));
      const agents: McpAgentPolicySummary[] = (chat.listAgents?.(project.orgId) ?? []).map((a) => ({
        id: a.id,
        name: a.name,
        handle: a.handle,
        mcpConfig: a.mcpConfig,
      }));
      const servers = canManage
        ? store
            .listServersByProject(project.orgId, project.id)
            .map((rec) => downstream.getPublicView(rec))
        : [];

      const body: McpBridgeOverviewResponse = {
        tools,
        projectPolicy,
        agents,
        servers,
        externalServersEnabled: downstream.externalServersEnabled,
        canManage,
        setup: buildSetupCommands(project.id, project.orgId, deps.dbPath, deps.dataDir),
      };
      return c.json(body, 200);
    })
    .put("/projects/:projectId/policy", async (c) => {
      const access = resolveProjectAccess(readHostUser(c.env), c.req.param("projectId"));
      if (!access.ok) return c.json({ error: access.error }, access.status);
      if (!isOrgAdminRole(access.org.role)) {
        return c.json({ error: "admin_role_required" }, 403);
      }
      let raw: unknown;
      try {
        raw = await c.req.json();
      } catch {
        return c.json({ error: "invalid_json" }, 400);
      }
      const parsed = McpPolicySchema.safeParse(raw);
      if (!parsed.success) {
        return c.json({ error: "validation_failed", details: parsed.error.flatten() }, 400);
      }
      const policy = store.setProjectPolicy(access.project.orgId, access.project.id, parsed.data);
      return c.json({ policy }, 200);
    })
    .patch("/projects/:projectId/policy/tools", async (c) => {
      const access = resolveProjectAccess(readHostUser(c.env), c.req.param("projectId"));
      if (!access.ok) return c.json({ error: access.error }, access.status);
      if (!isOrgAdminRole(access.org.role)) {
        return c.json({ error: "admin_role_required" }, 403);
      }
      let raw: unknown;
      try {
        raw = await c.req.json();
      } catch {
        return c.json({ error: "invalid_json" }, 400);
      }
      const parsed = ToggleToolPolicySchema.safeParse(raw);
      if (!parsed.success) {
        return c.json({ error: "validation_failed", details: parsed.error.flatten() }, 400);
      }
      try {
        const policy = store.toggleProjectTool(
          access.project.orgId,
          access.project.id,
          parsed.data.toolName,
          parsed.data.enabled,
        );
        return c.json({ policy }, 200);
      } catch (err) {
        if (err instanceof McpPolicyLimitError) {
          return c.json(
            { error: "policy_limit_exceeded", message: err.message, maxItems: err.maxItems },
            400,
          );
        }
        throw err;
      }
    })
    .put("/projects/:projectId/agents/:agentId/policy", async (c) => {
      const access = resolveProjectAccess(readHostUser(c.env), c.req.param("projectId"));
      if (!access.ok) return c.json({ error: access.error }, access.status);
      if (!isOrgAdminRole(access.org.role)) {
        return c.json({ error: "admin_role_required" }, 403);
      }
      const agentId = c.req.param("agentId");
      const agent = chat.getAgent?.(agentId) ?? null;
      if (!agent || agent.orgId !== access.project.orgId) {
        return c.json({ error: "agent_not_found" }, 404);
      }
      if (!chat.updateAgentMcpConfig) {
        return c.json({ error: "agent_policy_update_unsupported" }, 501);
      }
      let raw: unknown;
      try {
        raw = await c.req.json();
      } catch {
        return c.json({ error: "invalid_json" }, 400);
      }
      const parsed = McpPolicySchema.safeParse(raw);
      if (!parsed.success) {
        return c.json({ error: "validation_failed", details: parsed.error.flatten() }, 400);
      }
      const updated = chat.updateAgentMcpConfig(agent.id, parsed.data);
      return c.json({ agentId: updated.id, mcpConfig: updated.mcpConfig }, 200);
    })
    .patch("/projects/:projectId/agents/:agentId/policy/tools", async (c) => {
      const access = resolveProjectAccess(readHostUser(c.env), c.req.param("projectId"));
      if (!access.ok) return c.json({ error: access.error }, access.status);
      if (!isOrgAdminRole(access.org.role)) {
        return c.json({ error: "admin_role_required" }, 403);
      }
      const agentId = c.req.param("agentId");
      if (!chat.updateAgentMcpConfig) {
        return c.json({ error: "agent_policy_update_unsupported" }, 501);
      }
      const updateAgent = chat.updateAgentMcpConfig.bind(chat);
      let raw: unknown;
      try {
        raw = await c.req.json();
      } catch {
        return c.json({ error: "invalid_json" }, 400);
      }
      const parsed = ToggleToolPolicySchema.safeParse(raw);
      if (!parsed.success) {
        return c.json({ error: "validation_failed", details: parsed.error.flatten() }, 400);
      }
      try {
        const result = await withAgentLock(agentId, () => {
          const latest = chat.getAgent?.(agentId) ?? null;
          if (!latest || latest.orgId !== access.project.orgId) return null;
          const nextPolicy = applyToolToggleToPolicy(
            latest.mcpConfig,
            parsed.data.toolName,
            parsed.data.enabled,
          );
          return updateAgent(latest.id, nextPolicy);
        });
        if (!result) return c.json({ error: "agent_not_found" }, 404);
        return c.json({ agentId: result.id, mcpConfig: result.mcpConfig }, 200);
      } catch (err) {
        if (err instanceof McpPolicyLimitError) {
          return c.json(
            { error: "policy_limit_exceeded", message: err.message, maxItems: err.maxItems },
            400,
          );
        }
        throw err;
      }
    })
    .post("/projects/:projectId/servers", async (c) => {
      const access = resolveProjectAccess(readHostUser(c.env), c.req.param("projectId"));
      if (!access.ok) return c.json({ error: access.error }, access.status);
      if (!isOrgAdminRole(access.org.role)) {
        return c.json({ error: "admin_role_required" }, 403);
      }
      if (!downstream.externalServersEnabled) {
        return c.json({ error: "external_mcp_disabled" }, 403);
      }
      let raw: unknown;
      try {
        raw = await c.req.json();
      } catch {
        return c.json({ error: "invalid_json" }, 400);
      }
      const parsed = CreateDownstreamServerSchema.safeParse(raw);
      if (!parsed.success) {
        return c.json({ error: "validation_failed", details: parsed.error.flatten() }, 400);
      }
      const wsCheck = resolveOptionalWorkspacePath(
        chat,
        access.project.orgId,
        parsed.data.workspaceId ?? access.project.workspaceId,
      );
      if (wsCheck.error) {
        return c.json({ error: wsCheck.error }, 400);
      }
      try {
        const record = store.createServer(access.project.orgId, access.project.id, parsed.data);
        const view = await downstream.syncServer(record);
        return c.json({ server: view }, 201);
      } catch (err) {
        if (err instanceof McpServerLimitError) {
          return c.json({ error: "server_limit_reached", message: err.message }, 409);
        }
        if (err instanceof McpServerSlugConflictError) {
          return c.json({ error: "slug_conflict", message: err.message }, 409);
        }
        return c.json({ error: err instanceof Error ? err.message : "invalid_server" }, 400);
      }
    })
    .patch("/servers/:serverId", async (c) => {
      const access = resolveServerAccess(readHostUser(c.env), c.req.param("serverId"));
      if (!access.ok) return c.json({ error: access.error }, access.status);
      if (!isOrgAdminRole(access.org.role)) {
        return c.json({ error: "admin_role_required" }, 403);
      }
      if (!downstream.externalServersEnabled) {
        return c.json({ error: "external_mcp_disabled" }, 403);
      }
      let raw: unknown;
      try {
        raw = await c.req.json();
      } catch {
        return c.json({ error: "invalid_json" }, 400);
      }
      const parsed = UpdateDownstreamServerSchema.safeParse(raw);
      if (!parsed.success) {
        return c.json({ error: "validation_failed", details: parsed.error.flatten() }, 400);
      }
      if (parsed.data.workspaceId !== undefined && parsed.data.workspaceId !== null) {
        const wsCheck = resolveOptionalWorkspacePath(chat, access.org.id, parsed.data.workspaceId);
        if (wsCheck.error) return c.json({ error: wsCheck.error }, 400);
      }
      try {
        const updated = store.updateServer(access.org.id, access.server.id, parsed.data);
        if (!updated) return c.json({ error: "server_not_found" }, 404);
        const view = await downstream.syncServer(updated);
        return c.json({ server: view }, 200);
      } catch (err) {
        return c.json({ error: err instanceof Error ? err.message : "invalid_server" }, 400);
      }
    })
    .post("/servers/:serverId/restart", async (c) => {
      const access = resolveServerAccess(readHostUser(c.env), c.req.param("serverId"));
      if (!access.ok) return c.json({ error: access.error }, access.status);
      if (!isOrgAdminRole(access.org.role)) {
        return c.json({ error: "admin_role_required" }, 403);
      }
      if (!downstream.externalServersEnabled) {
        return c.json({ error: "external_mcp_disabled" }, 403);
      }
      const view = await downstream.syncServer(access.server, { force: true });
      return c.json({ server: view }, 200);
    })
    .delete("/servers/:serverId", async (c) => {
      const access = resolveServerAccess(readHostUser(c.env), c.req.param("serverId"));
      if (!access.ok) return c.json({ error: access.error }, access.status);
      if (!isOrgAdminRole(access.org.role)) {
        return c.json({ error: "admin_role_required" }, 403);
      }
      await downstream.removeServer(access.server.id);
      store.deleteServer(access.org.id, access.server.id);
      return c.json({ deleted: true }, 200);
    })
    .post("/projects/:projectId/rpc", async (c) => {
      const access = resolveProjectAccess(readHostUser(c.env), c.req.param("projectId"));
      if (!access.ok) return c.json({ error: access.error }, access.status);

      const { user, project, org } = access;
      const agentId = c.req.query("agentId")?.trim() || undefined;
      let agentPolicy = null;
      if (agentId) {
        const agent = chat.getAgent?.(agentId) ?? null;
        if (!agent || agent.orgId !== project.orgId) {
          return c.json({ error: "agent_not_found" }, 404);
        }
        agentPolicy = agent.mcpConfig;
      }

      const requestedWsId = c.req.query("workspaceId")?.trim() || project.workspaceId;
      let workspacePath: string | undefined;
      let workspaceId: string | undefined;
      if (requestedWsId) {
        const ws = chat.getWorkspace(requestedWsId);
        if (!ws || ws.orgId !== project.orgId) {
          return c.json({ error: "workspace_not_found" }, 404);
        }
        workspaceId = ws.id;
        if (existsSync(ws.path)) {
          try {
            workspacePath = realpathSync(ws.path);
          } catch {
            workspacePath = undefined;
          }
        }
      }

      const timeoutParam = c.req.query("timeoutMs");
      const timeoutMs =
        timeoutParam && /^\d+$/.test(timeoutParam) ? Number(timeoutParam) : undefined;

      const protoVersion = c.req.header("mcp-protocol-version")?.trim();
      if (
        protoVersion &&
        !(MCP_SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(protoVersion)
      ) {
        return c.json(
          { error: "unsupported_protocol_version", supported: MCP_SUPPORTED_PROTOCOL_VERSIONS },
          400,
        );
      }

      const rawSessionHeader = c.req.header("mcp-session-id")?.trim();
      if (
        rawSessionHeader &&
        (rawSessionHeader.length > 128 || /[\s\r\n]/.test(rawSessionHeader))
      ) {
        return c.json({ error: "invalid_session_id" }, 400);
      }

      const contentLength = Number(c.req.header("content-length") ?? "0");
      if (Number.isFinite(contentLength) && contentLength > 16 * 1024 * 1024) {
        return c.json({ error: "payload_too_large" }, 413);
      }

      const rawText = await c.req.text();
      if (Buffer.byteLength(rawText, "utf8") > 16 * 1024 * 1024) {
        return c.json({ error: "payload_too_large" }, 413);
      }

      let isInitializeReq = false;
      try {
        const peek = JSON.parse(rawText) as { method?: unknown };
        isInitializeReq = peek?.method === "initialize";
      } catch {
        // handled by protocol.handleRawJson
      }
      const clientSessionId =
        rawSessionHeader || (isInitializeReq ? crypto.randomUUID() : "default");
      const scopedSessionId = `http:${user.id}:${project.orgId}:${project.id}:${clientSessionId}`;

      const projectPolicy = store.getProjectPolicy(project.orgId, project.id);
      const resp = await protocol.handleRawJson(rawText, {
        orgId: project.orgId,
        projectId: project.id,
        agentId,
        userId: user.id,
        userRole: org.role,
        workspaceId,
        workspacePath,
        projectPolicy,
        agentPolicy,
        timeoutMs,
        sessionId: scopedSessionId,
        signal: c.req.raw.signal,
      });

      if (isInitializeReq && resp && !resp.error) {
        c.header("Mcp-Session-Id", clientSessionId);
      }
      if (resp === null) {
        return c.body(null, 202);
      }
      return c.json(resp, 200);
    });
}

export type McpBridgeRoutes = ReturnType<typeof createMcpBridgeRoutes>;
