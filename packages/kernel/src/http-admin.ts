import type { AgentProviderLimits } from "@agentx/protocol";
import { Hono } from "hono";
import {
  AgentCreateSchema,
  AgentUpdateSchema,
  ChannelCreateSchema,
  ChannelPatchSchema,
  ChannelSettingsPatchSchema,
  createAccessGuards,
  HttpError,
  type KernelEnv,
  ProjectCreateSchema,
  ProjectPatchSchema,
  sanitizeAgentForApi,
  ThreadPatchSchema,
  WorkspaceCreateSchema,
  zJson,
} from "./http-helpers.ts";
import type { AuthService } from "./services/auth.ts";
import type { ChatService } from "./services/chat.ts";
import type { RuntimeRegistry } from "./services/registries.ts";

export interface HttpAdminDeps {
  auth: AuthService;
  chat: ChatService;
  runtimes: RuntimeRegistry;
}

export function createAdminRoutes(deps: HttpAdminDeps) {
  const { auth, chat, runtimes } = deps;
  const { requireOrgMember } = createAccessGuards(auth, chat);

  return new Hono<KernelEnv>()
    .get("/orgs/:orgId/workspaces", (c) => {
      const orgId = c.req.param("orgId");
      requireOrgMember(c.get("user").id, orgId);
      return c.json(chat.listWorkspaces(orgId));
    })
    .post("/orgs/:orgId/workspaces", zJson(WorkspaceCreateSchema), (c) => {
      const orgId = c.req.param("orgId");
      requireOrgMember(c.get("user").id, orgId);
      const body = c.req.valid("json");
      const ws = chat.createWorkspace({
        orgId,
        name: body.name,
        path: body.path,
        type: body.type,
        createdBy: c.get("user").id,
      });
      return c.json(ws, 201);
    })
    .get("/orgs/:orgId/projects", (c) => {
      const orgId = c.req.param("orgId");
      requireOrgMember(c.get("user").id, orgId);
      return c.json(chat.listProjects(orgId));
    })
    .get("/orgs/:orgId/channels", (c) => {
      const orgId = c.req.param("orgId");
      requireOrgMember(c.get("user").id, orgId);
      return c.json(chat.listChannelsByOrg(orgId));
    })
    .post("/orgs/:orgId/projects", zJson(ProjectCreateSchema), (c) => {
      const orgId = c.req.param("orgId");
      requireOrgMember(c.get("user").id, orgId);
      const body = c.req.valid("json");
      const ws = chat.getWorkspace(body.workspaceId);
      if (!ws || ws.orgId !== orgId) {
        throw new HttpError(400, "Invalid workspaceId for organization");
      }
      const prj = chat.createProject({
        orgId,
        name: body.name,
        workspaceId: body.workspaceId,
        createdBy: c.get("user").id,
      });
      return c.json(prj, 201);
    })
    .patch("/projects/:projectId", zJson(ProjectPatchSchema), (c) => {
      const project = chat.getProject(c.req.param("projectId"));
      if (!project) throw new HttpError(404, "project_not_found");
      const userId = c.get("user").id;
      requireOrgMember(userId, project.orgId);
      if (project.createdBy !== userId && !auth.isOrgAdmin(userId, project.orgId)) {
        throw new HttpError(403, "forbidden");
      }
      const body = c.req.valid("json");
      if (body.workspaceId) {
        const ws = chat.getWorkspace(body.workspaceId);
        if (!ws || ws.orgId !== project.orgId) {
          throw new HttpError(400, "Invalid workspaceId for organization");
        }
      }
      return c.json(chat.updateProject(project.id, body));
    })
    .delete("/projects/:projectId", (c) => {
      const project = chat.getProject(c.req.param("projectId"));
      if (!project) throw new HttpError(404, "project_not_found");
      const userId = c.get("user").id;
      requireOrgMember(userId, project.orgId);
      if (project.createdBy !== userId && !auth.isOrgAdmin(userId, project.orgId)) {
        throw new HttpError(403, "forbidden");
      }
      chat.deleteProject(project.id);
      return c.body(null, 204);
    })
    .get("/projects/:projectId/channels", (c) => {
      const project = chat.getProject(c.req.param("projectId"));
      if (!project) throw new HttpError(404, "project_not_found");
      requireOrgMember(c.get("user").id, project.orgId);
      return c.json(chat.listChannels(project.id));
    })
    .post("/projects/:projectId/channels", zJson(ChannelCreateSchema), (c) => {
      const project = chat.getProject(c.req.param("projectId"));
      if (!project) throw new HttpError(404, "project_not_found");
      requireOrgMember(c.get("user").id, project.orgId);
      const body = c.req.valid("json");
      const ch = chat.createChannel({
        orgId: project.orgId,
        projectId: project.id,
        type: body.type,
        name: body.name,
      });
      return c.json(ch, 201);
    })
    .patch("/channels/:channelId/settings", zJson(ChannelSettingsPatchSchema), (c) => {
      const channel = chat.getChannel(c.req.param("channelId"));
      if (!channel) throw new HttpError(404, "channel_not_found");
      requireOrgMember(c.get("user").id, channel.orgId);
      return c.json(chat.updateChannelSettings(channel.id, c.req.valid("json")));
    })
    .patch("/channels/:channelId", zJson(ChannelPatchSchema), (c) => {
      const channel = chat.getChannel(c.req.param("channelId"));
      if (!channel) throw new HttpError(404, "channel_not_found");
      requireOrgMember(c.get("user").id, channel.orgId);
      return c.json(chat.updateChannel(channel.id, c.req.valid("json")));
    })
    .delete("/channels/:channelId", (c) => {
      const channel = chat.getChannel(c.req.param("channelId"));
      if (!channel) throw new HttpError(404, "channel_not_found");
      requireOrgMember(c.get("user").id, channel.orgId);
      chat.archiveChannel(channel.id);
      return c.body(null, 204);
    })
    .patch("/threads/:threadId", zJson(ThreadPatchSchema), (c) => {
      const thread = chat.getThread(c.req.param("threadId"));
      if (!thread) throw new HttpError(404, "thread_not_found");
      requireOrgMember(c.get("user").id, thread.orgId);
      return c.json(chat.updateThread(thread.id, c.req.valid("json")));
    })
    .delete("/threads/:threadId", (c) => {
      const thread = chat.getThread(c.req.param("threadId"));
      if (!thread) throw new HttpError(404, "thread_not_found");
      requireOrgMember(c.get("user").id, thread.orgId);
      chat.archiveThread(thread.id);
      return c.body(null, 204);
    })
    .get("/orgs/:orgId/agents", (c) => {
      const orgId = c.req.param("orgId");
      requireOrgMember(c.get("user").id, orgId);
      return c.json(chat.listAgents(orgId).map(sanitizeAgentForApi));
    })
    .post("/orgs/:orgId/agents", zJson(AgentCreateSchema), (c) => {
      const orgId = c.req.param("orgId");
      requireOrgMember(c.get("user").id, orgId);
      const body = c.req.valid("json");
      const cfgWs = chat.getWorkspace(body.configWorkspaceId);
      if (!cfgWs || cfgWs.orgId !== orgId) {
        throw new HttpError(400, "Invalid configWorkspaceId for organization");
      }
      if (body.defaultWorkspaceId) {
        const defWs = chat.getWorkspace(body.defaultWorkspaceId);
        if (!defWs || defWs.orgId !== orgId) {
          throw new HttpError(400, "Invalid defaultWorkspaceId for organization");
        }
      }
      const agent = chat.createAgent({ orgId, ...body });
      return c.json(sanitizeAgentForApi(agent), 201);
    })
    .get("/agents/:agentId/env", (c) => {
      const agent = chat.getAgent(c.req.param("agentId"));
      if (!agent) throw new HttpError(404, "agent_not_found");
      if (!auth.isOrgAdmin(c.get("user").id, agent.orgId)) {
        throw new HttpError(403, "forbidden");
      }
      c.header("Cache-Control", "no-store");
      return c.json(agent.env);
    })
    .patch("/agents/:agentId", zJson(AgentUpdateSchema), (c) => {
      const agent = chat.getAgent(c.req.param("agentId"));
      if (!agent) throw new HttpError(404, "agent_not_found");
      requireOrgMember(c.get("user").id, agent.orgId);
      const body = c.req.valid("json");
      if (body.defaultWorkspaceId) {
        const defWs = chat.getWorkspace(body.defaultWorkspaceId);
        if (!defWs || defWs.orgId !== agent.orgId) {
          throw new HttpError(400, "Invalid defaultWorkspaceId for organization");
        }
      }
      const updated = chat.updateAgent(agent.id, body);
      return c.json(sanitizeAgentForApi(updated));
    })
    .delete("/agents/:agentId", (c) => {
      const agent = chat.getAgent(c.req.param("agentId"));
      if (!agent) throw new HttpError(404, "agent_not_found");
      requireOrgMember(c.get("user").id, agent.orgId);
      chat.deleteAgent(agent.id);
      return c.body(null, 204);
    })
    .get("/agents/:agentId/limits", async (c) => {
      const agent = chat.getAgent(c.req.param("agentId"));
      if (!agent) throw new HttpError(404, "agent_not_found");
      requireOrgMember(c.get("user").id, agent.orgId);

      const provider = runtimes.get(agent.kind);
      const workspace =
        (agent.defaultWorkspaceId ? chat.getWorkspace(agent.defaultWorkspaceId) : null) ??
        chat.getWorkspace(agent.configWorkspaceId);

      if (!provider?.getLimits || !workspace) {
        const fallback: AgentProviderLimits = {
          agentId: agent.id,
          kind: agent.kind,
          available: false,
          windows: [],
          fetchedAt: Date.now(),
        };
        return c.json(fallback);
      }

      try {
        const limits = await provider.getLimits({ agent, workspace });
        return c.json(limits);
      } catch (err) {
        const fallback: AgentProviderLimits = {
          agentId: agent.id,
          kind: agent.kind,
          available: false,
          windows: [],
          error: err instanceof Error ? err.message : String(err),
          fetchedAt: Date.now(),
        };
        return c.json(fallback);
      }
    })
    .get("/agents/:agentId/channels", (c) => {
      const agent = chat.getAgent(c.req.param("agentId"));
      if (!agent) throw new HttpError(404, "agent_not_found");
      requireOrgMember(c.get("user").id, agent.orgId);
      return c.json(chat.listAgentChannels(agent.id));
    });
}
