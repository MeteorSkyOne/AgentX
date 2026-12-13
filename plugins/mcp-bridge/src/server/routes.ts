import { existsSync, realpathSync, statSync } from "node:fs";
import type {
  AuthServiceContract,
  ChatServiceContract,
  McpRegistryContract,
} from "@agentx/plugin-sdk";
import type { Organization, Project, User } from "@agentx/protocol";
import { Hono } from "hono";
import {
  CreateDownstreamServerSchema,
  MCP_SUPPORTED_PROTOCOL_VERSIONS,
  type McpAgentPolicySummary,
  type McpBridgeOverviewResponse,
  McpPolicySchema,
  type McpSetupCommands,
  type McpToolOverviewItem,
  UpdateDownstreamServerSchema,
} from "../schema.ts";
import type { DownstreamMcpManager } from "./downstream.ts";
import { evaluateToolAccess, isOrgAdminRole } from "./policy.ts";
import type { McpCallScope, McpProtocolServer } from "./protocol.ts";
import { type McpBridgeStore, McpServerLimitError, McpServerSlugConflictError } from "./store.ts";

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

const SAFE_SHELL_TOKEN_RE = /^[A-Za-z0-9_./:@+-]+$/;

function shellQuoteArg(value: string): string {
  if (SAFE_SHELL_TOKEN_RE.test(value)) return value;
  return `'${value.replace(/'/g, "'\\''")}'`;
}

function readHostUser(env: unknown): User | undefined {
  const envObj = env as { hostVars?: { user?: User } } | undefined;
  return envObj?.hostVars?.user;
}

function buildSetupCommands(
  projectId: string,
  orgId: string,
  dbPath?: string,
  dataDir?: string,
): McpSetupCommands {
  const parts = ["agentx", "mcp"];
  if (dbPath && dbPath !== ":memory:") {
    parts.push("--db", shellQuoteArg(dbPath));
  }
  if (dataDir?.trim()) {
    parts.push("--data-dir", shellQuoteArg(dataDir.trim()));
  }
  parts.push("--org", shellQuoteArg(orgId), "--project", shellQuoteArg(projectId));
  const baseCmd = parts.join(" ");
  return {
    command: baseCmd,
    claudeCommand: `claude mcp add agentx -- ${baseCmd}`,
    codexCommand: `codex mcp add agentx -- ${baseCmd}`,
    piCommand: `pi mcp add agentx -- ${baseCmd}`,
    agyCommand: `agy mcp add agentx -- ${baseCmd}`,
  };
}

function resolveOptionalWorkspacePath(
  chat: ChatServiceContract,
  orgId: string,
  workspaceId: string | null | undefined,
): { workspaceId?: string; workspacePath?: string; error?: string } {
  if (!workspaceId) return {};
  const ws = chat.getWorkspace(workspaceId);
  if (!ws || ws.orgId !== orgId) {
    return { error: "Workspace not found in organization" };
  }
  if (!existsSync(ws.path)) {
    return { error: `Workspace path does not exist: ${ws.path}` };
  }
  const realPath = realpathSync(ws.path);
  if (!statSync(realPath).isDirectory()) {
    return { error: `Workspace path is not a directory: ${realPath}` };
  }
  return { workspaceId: ws.id, workspacePath: realPath };
}

export function createMcpBridgeRoutes(deps: McpBridgeRoutesDeps) {
  const { auth, chat, mcp, store, downstream, protocol } = deps;

  const resolveProjectAccess = (
    user: User | undefined,
    projectId: string,
  ):
    | { ok: true; user: User; project: Project; org: Organization }
    | { ok: false; status: 401 | 404; error: string } => {
    if (!user) return { ok: false, status: 401, error: "unauthorized" };
    const project = chat.getProject(projectId);
    if (!project) return { ok: false, status: 404, error: "project_not_found" };
    const orgs = auth.listOrganizationsForUser(user.id);
    const org = orgs.find((o) => o.id === project.orgId);
    if (!org) return { ok: false, status: 404, error: "project_not_found" };
    return { ok: true, user, project, org };
  };

  const resolveServerAccess = (
    user: User | undefined,
    serverId: string,
  ):
    | {
        ok: true;
        user: User;
        org: Organization;
        server: NonNullable<ReturnType<McpBridgeStore["getServerById"]>>;
      }
    | { ok: false; status: 401 | 404; error: string } => {
    if (!user) return { ok: false, status: 401, error: "unauthorized" };
    const server = store.getServerById(serverId);
    if (!server) return { ok: false, status: 404, error: "server_not_found" };
    const orgs = auth.listOrganizationsForUser(user.id);
    const org = orgs.find((o) => o.id === server.orgId);
    if (!org) return { ok: false, status: 404, error: "server_not_found" };
    return { ok: true, user, org, server };
  };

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
      const view = await downstream.syncServer(access.server);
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
