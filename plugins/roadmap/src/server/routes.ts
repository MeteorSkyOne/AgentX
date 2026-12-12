import type { AuthServiceContract, ChatServiceContract, Project, User } from "@agentx/plugin-sdk";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { validator } from "hono/validator";
import {
  CreateStageInputSchema,
  CreateTaskInputSchema,
  MoveItemInputSchema,
  ReorderIdsInputSchema,
  type RoadmapStage,
  type RoadmapTask,
  UpdateStageInputSchema,
  UpdateTaskInputSchema,
} from "../schema.ts";
import { RoadmapError } from "./errors.ts";
import type { RoadmapStore } from "./store.ts";

export function createRoadmapRouter(
  chat: ChatServiceContract,
  auth: AuthServiceContract,
  store: RoadmapStore,
) {
  const getUser = (env: unknown): User => {
    const envObj = env as { hostVars?: { user?: User } } | undefined;
    const user = envObj?.hostVars?.user;
    if (!user) {
      throw new HTTPException(401, { message: "unauthorized" });
    }
    return user;
  };

  const resolveAuthorizedProject = (env: unknown, projectId: string): Project => {
    const user = getUser(env);
    const project = chat.getProject(projectId);
    if (!project) {
      throw new RoadmapError(404, "project_not_found", "Project not found");
    }
    if (!auth.isOrgMember(user.id, project.orgId)) {
      throw new RoadmapError(403, "forbidden", "Forbidden");
    }
    return project;
  };

  const resolveAuthorizedStage = (env: unknown, stageId: string): RoadmapStage => {
    const user = getUser(env);
    const stage = store.getStage(stageId);
    if (!stage) {
      throw new RoadmapError(404, "stage_not_found", "Roadmap stage not found");
    }
    const project = chat.getProject(stage.projectId);
    if (!project || project.orgId !== stage.orgId) {
      throw new RoadmapError(404, "stage_not_found", "Roadmap stage not found");
    }
    if (!auth.isOrgMember(user.id, stage.orgId)) {
      throw new RoadmapError(403, "forbidden", "Forbidden");
    }
    return stage;
  };

  const resolveAuthorizedTask = (env: unknown, taskId: string): RoadmapTask => {
    const user = getUser(env);
    const task = store.getTask(taskId);
    if (!task) {
      throw new RoadmapError(404, "task_not_found", "Roadmap task not found");
    }
    const stage = store.getStage(task.stageId);
    if (!stage || stage.orgId !== task.orgId) {
      throw new RoadmapError(404, "task_not_found", "Roadmap task not found");
    }
    const project = chat.getProject(stage.projectId);
    if (!project || project.orgId !== stage.orgId) {
      throw new RoadmapError(404, "task_not_found", "Roadmap task not found");
    }
    if (!auth.isOrgMember(user.id, task.orgId)) {
      throw new RoadmapError(403, "forbidden", "Forbidden");
    }
    return task;
  };

  const app = new Hono();

  app.onError((err, c) => {
    if (err instanceof RoadmapError) {
      return c.json({ error: err.code, message: err.message }, err.status);
    }
    if (err instanceof HTTPException) {
      return c.json({ error: err.message }, err.status);
    }
    return c.json({ error: "internal_error", message: String(err) }, 500);
  });

  return app
    .get("/projects/:projectId", (c) => {
      const project = resolveAuthorizedProject(c.env, c.req.param("projectId"));
      return c.json({
        projectId: project.id,
        stages: store.listProjectRoadmap(project.id, project.orgId),
      });
    })
    .post(
      "/projects/:projectId/stages",
      validator("json", (value) => {
        const parsed = CreateStageInputSchema.safeParse(value);
        if (!parsed.success) {
          throw new RoadmapError(400, "validation_error", "Invalid roadmap stage payload");
        }
        return parsed.data;
      }),
      (c) => {
        const project = resolveAuthorizedProject(c.env, c.req.param("projectId"));
        const stage = store.createStage(project.orgId, project.id, c.req.valid("json"));
        return c.json({ stage }, 201);
      },
    )
    .put(
      "/projects/:projectId/stages/reorder",
      validator("json", (value) => {
        const parsed = ReorderIdsInputSchema.safeParse(value);
        if (!parsed.success) {
          throw new RoadmapError(400, "validation_error", "Invalid stage reorder payload");
        }
        return parsed.data;
      }),
      (c) => {
        const project = resolveAuthorizedProject(c.env, c.req.param("projectId"));
        const stages = store.reorderStages(project.orgId, project.id, c.req.valid("json").ids);
        return c.json({ stages });
      },
    )
    .patch(
      "/stages/:stageId",
      validator("json", (value) => {
        const parsed = UpdateStageInputSchema.safeParse(value);
        if (!parsed.success) {
          throw new RoadmapError(400, "validation_error", "Invalid roadmap stage update payload");
        }
        return parsed.data;
      }),
      (c) => {
        const stage = resolveAuthorizedStage(c.env, c.req.param("stageId"));
        const updated = store.updateStage(stage.id, c.req.valid("json"));
        return c.json({ stage: updated });
      },
    )
    .delete("/stages/:stageId", (c) => {
      const stage = resolveAuthorizedStage(c.env, c.req.param("stageId"));
      store.deleteStage(stage.id);
      return c.json({ ok: true, id: stage.id });
    })
    .post(
      "/stages/:stageId/move",
      validator("json", (value) => {
        const parsed = MoveItemInputSchema.safeParse(value);
        if (!parsed.success) {
          throw new RoadmapError(400, "validation_error", "Invalid stage move payload");
        }
        return parsed.data;
      }),
      (c) => {
        const stage = resolveAuthorizedStage(c.env, c.req.param("stageId"));
        const stages = store.moveStage(
          stage.orgId,
          stage.projectId,
          stage.id,
          c.req.valid("json").direction,
        );
        return c.json({ stages });
      },
    )
    .post(
      "/stages/:stageId/tasks",
      validator("json", (value) => {
        const parsed = CreateTaskInputSchema.safeParse(value);
        if (!parsed.success) {
          throw new RoadmapError(400, "validation_error", "Invalid roadmap task payload");
        }
        return parsed.data;
      }),
      (c) => {
        const stage = resolveAuthorizedStage(c.env, c.req.param("stageId"));
        const task = store.createTask(stage, c.req.valid("json"));
        return c.json({ task }, 201);
      },
    )
    .put(
      "/stages/:stageId/tasks/reorder",
      validator("json", (value) => {
        const parsed = ReorderIdsInputSchema.safeParse(value);
        if (!parsed.success) {
          throw new RoadmapError(400, "validation_error", "Invalid task reorder payload");
        }
        return parsed.data;
      }),
      (c) => {
        const stage = resolveAuthorizedStage(c.env, c.req.param("stageId"));
        const tasks = store.reorderTasks(stage.id, c.req.valid("json").ids);
        return c.json({ tasks });
      },
    )
    .patch(
      "/tasks/:taskId",
      validator("json", (value) => {
        const parsed = UpdateTaskInputSchema.safeParse(value);
        if (!parsed.success) {
          throw new RoadmapError(400, "validation_error", "Invalid roadmap task update payload");
        }
        return parsed.data;
      }),
      (c) => {
        const task = resolveAuthorizedTask(c.env, c.req.param("taskId"));
        const updated = store.updateTask(task.id, c.req.valid("json"));
        return c.json({ task: updated });
      },
    )
    .delete("/tasks/:taskId", (c) => {
      const task = resolveAuthorizedTask(c.env, c.req.param("taskId"));
      store.deleteTask(task.id);
      return c.json({ ok: true, id: task.id });
    })
    .post(
      "/tasks/:taskId/move",
      validator("json", (value) => {
        const parsed = MoveItemInputSchema.safeParse(value);
        if (!parsed.success) {
          throw new RoadmapError(400, "validation_error", "Invalid task move payload");
        }
        return parsed.data;
      }),
      (c) => {
        const task = resolveAuthorizedTask(c.env, c.req.param("taskId"));
        const tasks = store.moveTask(task.stageId, task.id, c.req.valid("json").direction);
        return c.json({ tasks });
      },
    );
}

export type RoadmapRoutes = ReturnType<typeof createRoadmapRouter>;
