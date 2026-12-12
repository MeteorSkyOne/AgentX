import type { AuthServiceContract, ChatServiceContract, Project, User } from "@agentx/plugin-sdk";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { validator } from "hono/validator";
import {
  CreateScheduledTaskInputSchema,
  DEFAULT_SCHEDULE_TIMEZONE,
  DEFAULT_TASK_TIMEOUT_SECONDS,
  type ProjectScheduleTargets,
  type ScheduledTask,
  UpdateScheduledTaskInputSchema,
} from "../schema.ts";
import { ScheduledTaskError } from "./errors.ts";
import type { ScheduledTaskScheduler } from "./scheduler.ts";
import type { ScheduledTaskStore } from "./store.ts";
import { isAgentEnabled, normalizeAndValidateTask } from "./validator.ts";

export function createScheduledTasksRouter(params: {
  chat: ChatServiceContract;
  auth: AuthServiceContract;
  store: ScheduledTaskStore;
  scheduler: ScheduledTaskScheduler;
  shellEnabled: boolean;
}) {
  const { chat, auth, store, scheduler, shellEnabled } = params;

  const getUser = (env: unknown): User => {
    const envObj = env as { hostVars?: { user?: User } } | undefined;
    const user = envObj?.hostVars?.user;
    if (!user) {
      throw new HTTPException(401, { message: "unauthorized" });
    }
    return user;
  };

  const getUserOrgRole = (userId: string, orgId: string): "owner" | "admin" | "member" | null => {
    const org = auth.listOrganizationsForUser(userId).find((o) => o.id === orgId);
    return org?.role ?? null;
  };

  const isShellAdmin = (userId: string, orgId: string): boolean => {
    const role = getUserOrgRole(userId, orgId);
    return role === "owner" || role === "admin";
  };

  const requireShellAdmin = (user: User, orgId: string): void => {
    if (!isShellAdmin(user.id, orgId)) {
      throw new ScheduledTaskError(
        403,
        "admin_role_required",
        "Admin or owner role is required to manage or execute shell scheduled tasks",
      );
    }
  };

  const resolveAuthorizedProject = (
    env: unknown,
    projectId: string,
  ): { user: User; project: Project } => {
    const user = getUser(env);
    const project = chat.getProject(projectId);
    if (!project) {
      throw new ScheduledTaskError(404, "project_not_found", "Project not found");
    }
    if (!auth.isOrgMember(user.id, project.orgId)) {
      throw new ScheduledTaskError(403, "forbidden", "Forbidden");
    }
    return { user, project };
  };

  const resolveAuthorizedTask = (
    env: unknown,
    taskId: string,
  ): { user: User; project: Project; task: ScheduledTask } => {
    const user = getUser(env);
    const task = store.getTask(taskId);
    if (!task) {
      throw new ScheduledTaskError(404, "task_not_found", "Scheduled task not found");
    }
    const project = chat.getProject(task.projectId);
    if (!project || project.orgId !== task.orgId) {
      throw new ScheduledTaskError(404, "task_not_found", "Scheduled task not found");
    }
    if (!auth.isOrgMember(user.id, task.orgId)) {
      throw new ScheduledTaskError(403, "forbidden", "Forbidden");
    }
    return { user, project, task };
  };

  const app = new Hono();

  app.onError((err, c) => {
    if (err instanceof ScheduledTaskError) {
      return c.json({ error: err.code, message: err.message }, err.status);
    }
    if (err instanceof HTTPException) {
      return c.json({ error: err.message }, err.status);
    }
    return c.json({ error: "internal_error", message: String(err) }, 500);
  });

  return app
    .get("/projects/:projectId/targets", (c) => {
      const { user, project } = resolveAuthorizedProject(c.env, c.req.param("projectId"));
      const channels = chat.listChannels(project.id).map((ch) => ({
        id: ch.id,
        name: ch.name,
        type: ch.type,
      }));
      const workspaces = chat.listWorkspaces(project.orgId).map((ws) => ({
        id: ws.id,
        name: ws.name,
        path: ws.path,
      }));
      const agents = (chat.listAgents?.(project.orgId) ?? [])
        .filter((a) => isAgentEnabled(a.flags))
        .map((a) => ({ id: a.id, name: a.name, handle: a.handle, kind: a.kind }));
      const payload: ProjectScheduleTargets = {
        channels,
        workspaces,
        agents,
        canManageShellTasks: isShellAdmin(user.id, project.orgId),
        shellEnabled,
      };
      return c.json(payload);
    })
    .get("/projects/:projectId/tasks", (c) => {
      const { project } = resolveAuthorizedProject(c.env, c.req.param("projectId"));
      return c.json({
        projectId: project.id,
        tasks: store.listByProject(project.id, project.orgId),
      });
    })
    .post(
      "/projects/:projectId/tasks",
      validator("json", (value) => {
        const parsed = CreateScheduledTaskInputSchema.safeParse(value);
        if (!parsed.success) {
          throw new ScheduledTaskError(400, "validation_error", "Invalid scheduled task payload");
        }
        return parsed.data;
      }),
      (c) => {
        const { user, project } = resolveAuthorizedProject(c.env, c.req.param("projectId"));
        const input = c.req.valid("json");
        if (input.kind === "shell_command") {
          requireShellAdmin(user, project.orgId);
        }
        const normalized = normalizeAndValidateTask({
          chat,
          project,
          shellEnabled,
          draft: {
            name: input.name,
            kind: input.kind,
            enabled: input.enabled ?? true,
            schedule: input.schedule,
            timezone: input.timezone ?? DEFAULT_SCHEDULE_TIMEZONE,
            conversationType: input.conversationType ?? null,
            conversationId: input.conversationId ?? null,
            agentId: input.agentId ?? null,
            workspaceId: input.workspaceId ?? null,
            prompt: input.prompt ?? "",
            command: input.command ?? "",
            postTitle: input.postTitle ?? "",
            freshContext: input.freshContext ?? false,
            notify: input.notify ?? true,
            timeoutSeconds: input.timeoutSeconds ?? DEFAULT_TASK_TIMEOUT_SECONDS,
            createdBy: user.id,
          },
        });
        const task = store.createTask(normalized);
        scheduler.upsertSchedule(task);
        return c.json({ task: store.getTask(task.id) ?? task }, 201);
      },
    )
    .patch(
      "/tasks/:taskId",
      validator("json", (value) => {
        const parsed = UpdateScheduledTaskInputSchema.safeParse(value);
        if (!parsed.success) {
          throw new ScheduledTaskError(
            400,
            "validation_error",
            "Invalid scheduled task update payload",
          );
        }
        return parsed.data;
      }),
      (c) => {
        const { user, project, task } = resolveAuthorizedTask(c.env, c.req.param("taskId"));
        const input = c.req.valid("json");
        if (task.kind === "shell_command" || input.kind === "shell_command") {
          requireShellAdmin(user, task.orgId);
        }
        const normalized = normalizeAndValidateTask({
          chat,
          project,
          shellEnabled,
          draft: {
            name: input.name ?? task.name,
            kind: input.kind ?? task.kind,
            enabled: input.enabled ?? task.enabled,
            schedule: input.schedule ?? task.schedule,
            timezone: input.timezone ?? task.timezone,
            conversationType:
              input.conversationType !== undefined ? input.conversationType : task.conversationType,
            conversationId:
              input.conversationId !== undefined ? input.conversationId : task.conversationId,
            agentId: input.agentId !== undefined ? input.agentId : task.agentId,
            workspaceId: input.workspaceId !== undefined ? input.workspaceId : task.workspaceId,
            prompt: input.prompt ?? task.prompt,
            command: input.command ?? task.command,
            postTitle: input.postTitle ?? task.postTitle,
            freshContext: input.freshContext ?? task.freshContext,
            notify: input.notify ?? task.notify,
            timeoutSeconds: input.timeoutSeconds ?? task.timeoutSeconds,
            createdBy: task.createdBy,
          },
        });
        const updated = store.updateTask(task.id, normalized);
        scheduler.upsertSchedule(updated);
        return c.json({ task: store.getTask(updated.id) ?? updated });
      },
    )
    .delete("/tasks/:taskId", (c) => {
      const { user, task } = resolveAuthorizedTask(c.env, c.req.param("taskId"));
      if (task.kind === "shell_command") {
        requireShellAdmin(user, task.orgId);
      }
      scheduler.removeTask(task.id);
      store.deleteTask(task.id);
      return c.json({ ok: true, id: task.id });
    })
    .post("/tasks/:taskId/run", (c) => {
      const { user, task } = resolveAuthorizedTask(c.env, c.req.param("taskId"));
      if (task.kind === "shell_command") {
        requireShellAdmin(user, task.orgId);
      }
      const run = scheduler.triggerManualRun(task.id);
      return c.json({ run });
    })
    .get(
      "/tasks/:taskId/runs",
      validator("query", (value: { limit?: string }) => {
        const rawLimit = value.limit;
        let limit = 50;
        if (rawLimit !== undefined && rawLimit !== "") {
          const parsed = Number(rawLimit);
          if (!Number.isInteger(parsed) || parsed < 1 || parsed > 200) {
            throw new ScheduledTaskError(400, "invalid_limit", "limit must be an integer 1..200");
          }
          limit = parsed;
        }
        return { limit };
      }),
      (c) => {
        const { task } = resolveAuthorizedTask(c.env, c.req.param("taskId"));
        return c.json({ runs: store.listRunsByTask(task.id, c.req.valid("query").limit) });
      },
    );
}

export type ScheduledTasksRoutes = ReturnType<typeof createScheduledTasksRouter>;
