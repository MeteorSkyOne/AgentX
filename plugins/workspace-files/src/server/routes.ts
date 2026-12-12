import type { AuthServiceContract, ChatServiceContract, User, Workspace } from "@agentx/plugin-sdk";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { validator } from "hono/validator";
import {
  CreateWorkspaceEntryInputSchema,
  MoveWorkspaceEntryInputSchema,
  PutWorkspaceFileInputSchema,
} from "../schema.ts";
import {
  createWorkspaceEntry,
  deleteWorkspaceEntry,
  listWorkspaceTree,
  moveWorkspaceEntry,
  readWorkspaceFile,
  searchWorkspace,
  writeWorkspaceFile,
} from "./files.ts";
import { resolveWorkspaceRoot, WorkspaceFilesError } from "./fs-guard.ts";
import {
  type ActiveOperationsTracker,
  getWorkspaceGitDiff,
  getWorkspaceGitHistory,
  getWorkspaceGitStatus,
} from "./git.ts";

function qStr(v: string | string[] | undefined): string | undefined {
  return Array.isArray(v) ? v[0] : v;
}

function parseBool(v: string | undefined): boolean {
  return v === "1" || v === "true";
}

function parsePositiveInt(v: string | undefined, fallback: number): number {
  if (!v) return fallback;
  const n = Number.parseInt(v, 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

export function createWorkspaceFilesRouter(
  chat: ChatServiceContract,
  auth: AuthServiceContract,
  tracker: ActiveOperationsTracker,
) {
  const getUser = (env: unknown): User => {
    const envObj = env as { hostVars?: { user?: User } } | undefined;
    const user = envObj?.hostVars?.user;
    if (!user) {
      throw new HTTPException(401, { message: "unauthorized" });
    }
    return user;
  };

  const resolveAuthorizedWorkspace = (
    env: unknown,
    workspaceId: string,
  ): { workspace: Workspace; rootReal: string } => {
    const user = getUser(env);
    const workspace = chat.getWorkspace(workspaceId);
    if (!workspace) {
      throw new WorkspaceFilesError(404, "workspace_not_found", "Workspace not found");
    }
    if (!auth.isOrgMember(user.id, workspace.orgId)) {
      throw new WorkspaceFilesError(403, "forbidden", "Forbidden");
    }
    const rootReal = resolveWorkspaceRoot(workspace.path);
    return { workspace, rootReal };
  };

  const app = new Hono();

  app.onError((err, c) => {
    if (err instanceof WorkspaceFilesError) {
      return c.json(
        { error: err.code, message: err.message },
        err.status as 400 | 401 | 403 | 404 | 409 | 413 | 500 | 503 | 504,
      );
    }
    if (err instanceof HTTPException) {
      return c.json({ error: err.message }, err.status);
    }
    return c.json({ error: "internal_error", message: String(err) }, 500);
  });

  return app
    .get("/projects/:projectId/workspace", (c) => {
      const user = getUser(c.env);
      const project = chat.getProject(c.req.param("projectId"));
      if (!project) {
        throw new WorkspaceFilesError(404, "project_not_found", "Project not found");
      }
      if (!auth.isOrgMember(user.id, project.orgId)) {
        throw new WorkspaceFilesError(403, "forbidden", "Forbidden");
      }
      const workspace = chat.getWorkspace(project.workspaceId);
      if (!workspace || workspace.orgId !== project.orgId) {
        throw new WorkspaceFilesError(404, "workspace_not_found", "Workspace not found");
      }
      return c.json({
        workspace: {
          id: workspace.id,
          orgId: workspace.orgId,
          name: workspace.name,
          path: workspace.path,
        },
      });
    })
    .get(
      "/workspaces/:workspaceId/tree",
      validator("query", (value): { path?: string; includeHidden?: string } => ({
        path: qStr(value.path),
        includeHidden: qStr(value.includeHidden),
      })),
      (c) => {
        const { workspace, rootReal } = resolveAuthorizedWorkspace(
          c.env,
          c.req.param("workspaceId"),
        );
        const q = c.req.valid("query");
        return c.json(
          listWorkspaceTree(rootReal, workspace.id, q.path, parseBool(q.includeHidden)),
        );
      },
    )
    .get(
      "/workspaces/:workspaceId/files",
      validator("query", (value): { path: string } => ({
        path: qStr(value.path) ?? "",
      })),
      (c) => {
        const { workspace, rootReal } = resolveAuthorizedWorkspace(
          c.env,
          c.req.param("workspaceId"),
        );
        const q = c.req.valid("query");
        return c.json(readWorkspaceFile(rootReal, workspace.id, q.path));
      },
    )
    .put(
      "/workspaces/:workspaceId/files",
      validator("json", (value) => {
        const parsed = PutWorkspaceFileInputSchema.safeParse(value);
        if (!parsed.success) {
          throw new WorkspaceFilesError(400, "validation_error", "Invalid file write payload");
        }
        return parsed.data;
      }),
      (c) => {
        const { workspace, rootReal } = resolveAuthorizedWorkspace(
          c.env,
          c.req.param("workspaceId"),
        );
        const body = c.req.valid("json");
        return c.json(
          writeWorkspaceFile(rootReal, workspace.id, body.path, body.content, {
            hasBom: body.hasBom,
            lineEnding: body.lineEnding,
          }),
        );
      },
    )
    .post(
      "/workspaces/:workspaceId/entries",
      validator("json", (value) => {
        const parsed = CreateWorkspaceEntryInputSchema.safeParse(value);
        if (!parsed.success) {
          throw new WorkspaceFilesError(400, "validation_error", "Invalid entry payload");
        }
        return parsed.data;
      }),
      (c) => {
        const { rootReal } = resolveAuthorizedWorkspace(c.env, c.req.param("workspaceId"));
        const entry = createWorkspaceEntry(rootReal, c.req.valid("json"));
        return c.json(entry, 201);
      },
    )
    .patch(
      "/workspaces/:workspaceId/entries",
      validator("json", (value) => {
        const parsed = MoveWorkspaceEntryInputSchema.safeParse(value);
        if (!parsed.success) {
          throw new WorkspaceFilesError(400, "validation_error", "Invalid move payload");
        }
        return parsed.data;
      }),
      (c) => {
        const { rootReal } = resolveAuthorizedWorkspace(c.env, c.req.param("workspaceId"));
        const body = c.req.valid("json");
        return c.json(moveWorkspaceEntry(rootReal, body.fromPath, body.toPath));
      },
    )
    .delete(
      "/workspaces/:workspaceId/entries",
      validator("query", (value): { path: string; recursive?: string } => ({
        path: qStr(value.path) ?? "",
        recursive: qStr(value.recursive),
      })),
      (c) => {
        const { rootReal } = resolveAuthorizedWorkspace(c.env, c.req.param("workspaceId"));
        const q = c.req.valid("query");
        return c.json(deleteWorkspaceEntry(rootReal, q.path, parseBool(q.recursive)));
      },
    )
    .get(
      "/workspaces/:workspaceId/search",
      validator(
        "query",
        (
          value,
        ): {
          q: string;
          mode?: string;
          includeHidden?: string;
          caseSensitive?: string;
          regex?: string;
          limit?: string;
        } => ({
          q: qStr(value.q) ?? "",
          mode: qStr(value.mode),
          includeHidden: qStr(value.includeHidden),
          caseSensitive: qStr(value.caseSensitive),
          regex: qStr(value.regex),
          limit: qStr(value.limit),
        }),
      ),
      async (c) => {
        const { workspace, rootReal } = resolveAuthorizedWorkspace(
          c.env,
          c.req.param("workspaceId"),
        );
        const q = c.req.valid("query");
        const mode = q.mode === "files" ? "files" : "content";
        const result = await tracker.run((signal) =>
          searchWorkspace(
            rootReal,
            workspace.id,
            {
              query: q.q,
              mode,
              includeHidden: parseBool(q.includeHidden),
              caseSensitive: parseBool(q.caseSensitive),
              regex: parseBool(q.regex),
              limit: parsePositiveInt(q.limit, 100),
            },
            signal,
          ),
        );
        return c.json(result);
      },
    )
    .get("/workspaces/:workspaceId/git/status", async (c) => {
      const { workspace, rootReal } = resolveAuthorizedWorkspace(c.env, c.req.param("workspaceId"));
      const result = await tracker.run((signal) =>
        getWorkspaceGitStatus(rootReal, workspace.id, signal),
      );
      return c.json(result);
    })
    .get(
      "/workspaces/:workspaceId/git/diff",
      validator("query", (value): { path?: string; staged?: string; commit?: string } => ({
        path: qStr(value.path),
        staged: qStr(value.staged),
        commit: qStr(value.commit),
      })),
      async (c) => {
        const { workspace, rootReal } = resolveAuthorizedWorkspace(
          c.env,
          c.req.param("workspaceId"),
        );
        const q = c.req.valid("query");
        const result = await tracker.run((signal) =>
          getWorkspaceGitDiff(
            rootReal,
            workspace.id,
            {
              path: q.path,
              staged: parseBool(q.staged),
              commit: q.commit,
            },
            signal,
          ),
        );
        return c.json(result);
      },
    )
    .get(
      "/workspaces/:workspaceId/git/history",
      validator("query", (value): { path?: string; limit?: string } => ({
        path: qStr(value.path),
        limit: qStr(value.limit),
      })),
      async (c) => {
        const { workspace, rootReal } = resolveAuthorizedWorkspace(
          c.env,
          c.req.param("workspaceId"),
        );
        const q = c.req.valid("query");
        const result = await tracker.run((signal) =>
          getWorkspaceGitHistory(
            rootReal,
            workspace.id,
            {
              path: q.path,
              limit: parsePositiveInt(q.limit, 30),
            },
            signal,
          ),
        );
        return c.json(result);
      },
    );
}

export type WorkspaceFilesRoutes = ReturnType<typeof createWorkspaceFilesRouter>;
