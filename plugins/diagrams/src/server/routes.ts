import type { AuthServiceContract, ChatServiceContract, Project, User } from "@agentx/plugin-sdk";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { validator } from "hono/validator";
import {
  CreateDiagramInputSchema,
  DEFAULT_DIAGRAMS_LIMIT,
  type DiagramFormat,
  DiagramFormatSchema,
  DiagramSourceSchema,
  MAX_DIAGRAMS_LIMIT,
  RenderDiagramInputSchema,
  UpdateDiagramInputSchema,
} from "../schema.ts";
import type { DiagramRenderService } from "./render-service.ts";
import { DiagramLimitError, type DiagramsStore, DiagramVersionConflictError } from "./store.ts";
import { DiagramRenderError } from "./svg-sanitizer.ts";

export class DiagramsHttpError extends Error {
  readonly status: 400 | 401 | 403 | 404 | 409 | 413 | 503 | 504;
  readonly code: string;
  readonly extra?: Record<string, unknown>;

  constructor(
    status: 400 | 401 | 403 | 404 | 409 | 413 | 503 | 504,
    code: string,
    message: string,
    extra?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "DiagramsHttpError";
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

function parseListQuery(
  rawLimit: string | undefined,
  rawOffset: string | undefined,
  rawFormat: string | undefined,
): {
  limit: number;
  offset: number;
  format?: DiagramFormat;
} {
  let limit = DEFAULT_DIAGRAMS_LIMIT;
  if (rawLimit !== undefined && rawLimit !== "") {
    if (!/^\d+$/.test(rawLimit)) {
      throw new DiagramsHttpError(400, "validation_error", "limit must be a positive integer");
    }
    const parsed = Number.parseInt(rawLimit, 10);
    if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > MAX_DIAGRAMS_LIMIT) {
      throw new DiagramsHttpError(
        400,
        "validation_error",
        `limit must be between 1 and ${MAX_DIAGRAMS_LIMIT}`,
      );
    }
    limit = parsed;
  }

  let offset = 0;
  if (rawOffset !== undefined && rawOffset !== "") {
    if (!/^\d+$/.test(rawOffset)) {
      throw new DiagramsHttpError(400, "validation_error", "offset must be a non-negative integer");
    }
    const parsed = Number.parseInt(rawOffset, 10);
    if (!Number.isSafeInteger(parsed) || parsed < 0) {
      throw new DiagramsHttpError(400, "validation_error", "offset must be a non-negative integer");
    }
    offset = parsed;
  }

  let format: DiagramFormat | undefined;
  if (rawFormat !== undefined && rawFormat !== "") {
    const parsedFormat = DiagramFormatSchema.safeParse(rawFormat);
    if (!parsedFormat.success) {
      throw new DiagramsHttpError(400, "validation_error", "format must be 'mermaid' or 'd2'");
    }
    format = parsedFormat.data;
  }

  return { limit, offset, format };
}

export function createDiagramsRouter(
  auth: AuthServiceContract,
  chat: ChatServiceContract,
  store: DiagramsStore,
  renderer: DiagramRenderService,
  now: () => number,
) {
  const getUser = (env: unknown): User => {
    const envObj = env as { hostVars?: { user?: User } } | undefined;
    const user = envObj?.hostVars?.user;
    if (!user) {
      throw new DiagramsHttpError(401, "unauthorized", "Authentication required");
    }
    return user;
  };

  const resolveAuthorizedProject = (
    env: unknown,
    projectId: string,
  ): { user: User; project: Project } => {
    const user = getUser(env);
    const project = chat.getProject(projectId);
    if (!project || !auth.isOrgMember(user.id, project.orgId)) {
      throw new DiagramsHttpError(404, "project_not_found", "Project not found");
    }
    return { user, project };
  };

  const resolveAuthorizedDiagram = (env: unknown, diagramId: string) => {
    const user = getUser(env);
    const diagram = store.getById(diagramId);
    if (!diagram || !auth.isOrgMember(user.id, diagram.orgId)) {
      throw new DiagramsHttpError(404, "diagram_not_found", "Diagram not found");
    }
    const project = chat.getProject(diagram.projectId);
    if (!project || project.orgId !== diagram.orgId) {
      throw new DiagramsHttpError(404, "diagram_not_found", "Diagram not found");
    }
    return { user, diagram, project };
  };

  const app = new Hono();

  app.onError((err, c) => {
    if (err instanceof DiagramsHttpError) {
      return c.json({ error: err.code, message: err.message, ...err.extra }, err.status);
    }
    if (err instanceof DiagramRenderError) {
      return c.json({ error: err.code, message: err.message }, err.status);
    }
    if (err instanceof DiagramLimitError) {
      return c.json({ error: err.code, message: err.message }, 409);
    }
    if (err instanceof DiagramVersionConflictError) {
      return c.json({ error: err.code, message: err.message, current: err.current }, 409);
    }
    if (err instanceof HTTPException) {
      return c.json({ error: err.message }, err.status);
    }
    return c.json({ error: "internal_error", message: String(err) }, 500);
  });

  return app
    .get(
      "/projects/:projectId/diagrams",
      validator("query", (value) => value as { limit?: string; offset?: string; format?: string }),
      (c) => {
        const { project } = resolveAuthorizedProject(c.env, c.req.param("projectId"));
        const q = c.req.valid("query");
        const { limit, offset, format } = parseListQuery(q.limit, q.offset, q.format);
        return c.json(store.listByProject(project.orgId, project.id, { limit, offset, format }));
      },
    )
    .post(
      "/projects/:projectId/diagrams",
      validator("json", (value, c) => {
        // Authorize project before leaking body validation details
        resolveAuthorizedProject(c.env, c.req.param("projectId") ?? "");
        const parsed = CreateDiagramInputSchema.safeParse(value);
        if (!parsed.success) {
          throw new DiagramsHttpError(
            400,
            "validation_error",
            parsed.error.issues[0]?.message ?? "Invalid diagram payload",
          );
        }
        return parsed.data;
      }),
      (c) => {
        const { user, project } = resolveAuthorizedProject(c.env, c.req.param("projectId"));
        const input = c.req.valid("json");
        const diagram = store.create({
          orgId: project.orgId,
          projectId: project.id,
          title: input.title,
          format: input.format,
          source: input.source,
          description: input.description,
          userId: user.id,
          now: now(),
        });
        return c.json({ diagram }, 201);
      },
    )
    .get("/diagrams/:diagramId", (c) => {
      const { diagram } = resolveAuthorizedDiagram(c.env, c.req.param("diagramId"));
      return c.json({ diagram });
    })
    .patch(
      "/diagrams/:diagramId",
      validator("json", (value, c) => {
        resolveAuthorizedDiagram(c.env, c.req.param("diagramId") ?? "");
        const parsed = UpdateDiagramInputSchema.safeParse(value);
        if (!parsed.success) {
          throw new DiagramsHttpError(
            400,
            "validation_error",
            parsed.error.issues[0]?.message ?? "Invalid diagram update payload",
          );
        }
        return parsed.data;
      }),
      (c) => {
        const { user, diagram } = resolveAuthorizedDiagram(c.env, c.req.param("diagramId"));
        const input = c.req.valid("json");
        const updated = store.update({
          orgId: diagram.orgId,
          diagramId: diagram.id,
          title: input.title,
          format: input.format,
          source: input.source,
          description: input.description,
          expectedVersion: input.expectedVersion,
          userId: user.id,
          now: now(),
        });
        if (!updated) {
          throw new DiagramsHttpError(404, "diagram_not_found", "Diagram not found");
        }
        return c.json({ diagram: updated });
      },
    )
    .delete("/diagrams/:diagramId", (c) => {
      const { diagram } = resolveAuthorizedDiagram(c.env, c.req.param("diagramId"));
      const deleted = store.delete(diagram.orgId, diagram.id);
      if (!deleted) {
        throw new DiagramsHttpError(404, "diagram_not_found", "Diagram not found");
      }
      return c.json({ ok: true as const, id: diagram.id });
    })
    .post(
      "/render",
      validator("json", (value, c) => {
        getUser(c.env);
        const parsed = RenderDiagramInputSchema.safeParse(value);
        if (!parsed.success) {
          throw new DiagramsHttpError(
            400,
            "validation_error",
            parsed.error.issues[0]?.message ?? "Invalid diagram render payload",
          );
        }
        return parsed.data;
      }),
      async (c) => {
        const input = c.req.valid("json");
        if (input.projectId) {
          resolveAuthorizedProject(c.env, input.projectId);
        } else {
          getUser(c.env);
        }
        const rendered = await renderer.render(input.format, input.source, c.req.raw.signal);
        return c.json(rendered);
      },
    )
    .post(
      "/render/d2",
      validator("json", (value, c) => {
        getUser(c.env);
        const rec =
          value && typeof value === "object" && !Array.isArray(value)
            ? (value as Record<string, unknown>)
            : {};
        const parsed = DiagramSourceSchema.safeParse(rec.source);
        if (!parsed.success) {
          throw new DiagramsHttpError(
            400,
            "validation_error",
            parsed.error.issues[0]?.message ?? "D2 source is required",
          );
        }
        return { source: parsed.data };
      }),
      async (c) => {
        getUser(c.env);
        const { source } = c.req.valid("json");
        const rendered = await renderer.render("d2", source, c.req.raw.signal);
        return c.json(rendered);
      },
    );
}

export type DiagramsRoutes = ReturnType<typeof createDiagramsRouter>;
