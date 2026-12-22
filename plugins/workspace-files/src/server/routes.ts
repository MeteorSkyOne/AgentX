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
  readWorkspaceFileContent,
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
import {
  buildContentResponseHeaders,
  parseBool,
  parseGitScope,
  parseNonNegativeInt,
  parsePositiveInt,
  qStr,
} from "./routes-helpers.ts";
import {
  parseMultipartUploadRequest,
  uploadWorkspaceFiles,
  WorkspaceUploadConflictError,
} from "./upload.ts";

export interface WorkspaceFilesRouterOptions {
  preferRipgrep?: boolean;
  rgPath?: string | null;
  maxUploadFileBytes?: number;
  maxUploadBatchBytes?: number;
  maxUploadFiles?: number;
}

export function createWorkspaceFilesRouter(
  chat: ChatServiceContract,
  auth: AuthServiceContract,
  tracker: ActiveOperationsTracker,
  options: WorkspaceFilesRouterOptions = {},
) {
  const getUser = (env: unknown): User => {
    const envObj = env as { hostVars?: { user?: User } } | undefined;
    const user = envObj?.hostVars?.user;
    if (!user) throw new HTTPException(401, { message: "unauthorized" });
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
    return { workspace, rootReal: resolveWorkspaceRoot(workspace.path) };
  };

  const app = new Hono();
  app.onError((err, c) => {
    if (err instanceof WorkspaceUploadConflictError) {
      return c.json({ error: err.code, message: err.message, conflicts: err.conflicts }, 409);
    }
    if (err instanceof WorkspaceFilesError) {
      return c.json(
        { error: err.code, message: err.message },
        err.status as 400 | 401 | 403 | 404 | 409 | 413 | 500 | 503 | 504,
      );
    }
    if (err instanceof HTTPException) return c.json({ error: err.message }, err.status);
    return c.json({ error: "internal_error", message: String(err) }, 500);
  });

  return app
    .get("/projects/:projectId/workspace", (c) => {
      const user = getUser(c.env);
      const project = chat.getProject(c.req.param("projectId"));
      if (!project) throw new WorkspaceFilesError(404, "project_not_found", "Project not found");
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
      validator("query", (v): { path?: string; includeHidden?: string } => ({
        path: qStr(v.path),
        includeHidden: qStr(v.includeHidden),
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
      validator("query", (v): { path: string } => ({ path: qStr(v.path) ?? "" })),
      (c) => {
        const { workspace, rootReal } = resolveAuthorizedWorkspace(
          c.env,
          c.req.param("workspaceId"),
        );
        return c.json(readWorkspaceFile(rootReal, workspace.id, c.req.valid("query").path));
      },
    )
    .get(
      "/workspaces/:workspaceId/files/content",
      validator("query", (v): { path: string; download?: string } => ({
        path: qStr(v.path) ?? "",
        download: qStr(v.download),
      })),
      (c) => {
        const { rootReal } = resolveAuthorizedWorkspace(c.env, c.req.param("workspaceId"));
        const q = c.req.valid("query");
        const content = readWorkspaceFileContent(rootReal, q.path);
        const body = new Uint8Array(
          content.bytes.buffer as ArrayBuffer,
          content.bytes.byteOffset,
          content.bytes.byteLength,
        );
        return new Response(body, {
          status: 200,
          headers: buildContentResponseHeaders(
            content.contentType,
            content.size,
            content.name,
            parseBool(q.download),
          ),
        });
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
    .post("/workspaces/:workspaceId/upload", async (c) => {
      const { workspace, rootReal } = resolveAuthorizedWorkspace(c.env, c.req.param("workspaceId"));
      const parsed = await parseMultipartUploadRequest(c.req.raw, {
        maxFileBytes: options.maxUploadFileBytes,
        maxBatchBytes: options.maxUploadBatchBytes,
        maxFiles: options.maxUploadFiles,
      });
      const result = uploadWorkspaceFiles(rootReal, workspace.id, parsed.files, {
        targetDir: parsed.targetDir,
        overwrite: parsed.overwrite,
        maxFileBytes: options.maxUploadFileBytes,
        maxBatchBytes: options.maxUploadBatchBytes,
        maxFiles: options.maxUploadFiles,
      });
      return c.json(result, 201);
    })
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
        return c.json(createWorkspaceEntry(rootReal, c.req.valid("json")), 201);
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
      validator("query", (v): { path: string; recursive?: string } => ({
        path: qStr(v.path) ?? "",
        recursive: qStr(v.recursive),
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
          v,
        ): {
          q: string;
          mode?: string;
          includeHidden?: string;
          caseSensitive?: string;
          wholeWord?: string;
          regex?: string;
          limit?: string;
        } => ({
          q: qStr(v.q) ?? "",
          mode: qStr(v.mode),
          includeHidden: qStr(v.includeHidden),
          caseSensitive: qStr(v.caseSensitive),
          wholeWord: qStr(v.wholeWord),
          regex: qStr(v.regex),
          limit: qStr(v.limit),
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
              wholeWord: parseBool(q.wholeWord),
              regex: parseBool(q.regex),
              limit: parsePositiveInt(q.limit, 100),
              ...(options.preferRipgrep !== undefined
                ? { preferRipgrep: options.preferRipgrep }
                : {}),
              ...(options.rgPath !== undefined ? { rgPath: options.rgPath } : {}),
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
        getWorkspaceGitStatus(rootReal, workspace.id, signal, {
          scope: parseGitScope(c.req.query("scope")),
          target: c.req.query("target"),
          compare: c.req.query("compare"),
          commit: c.req.query("commit"),
        }),
      );
      return c.json(result);
    })
    .get(
      "/workspaces/:workspaceId/git/diff",
      validator(
        "query",
        (
          v,
        ): {
          path?: string;
          staged?: string;
          commit?: string;
          scope?: string;
          base?: string;
          target?: string;
          compare?: string;
        } => ({
          path: qStr(v.path),
          staged: qStr(v.staged),
          commit: qStr(v.commit),
          scope: qStr(v.scope),
          base: qStr(v.base),
          target: qStr(v.target),
          compare: qStr(v.compare),
        }),
      ),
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
              scope: parseGitScope(q.scope),
              base: q.base,
              target: q.target,
              compare: q.compare,
            },
            signal,
          ),
        );
        return c.json(result);
      },
    )
    .get(
      "/workspaces/:workspaceId/git/history",
      validator("query", (v): { path?: string; limit?: string; offset?: string; q?: string } => ({
        path: qStr(v.path),
        limit: qStr(v.limit),
        offset: qStr(v.offset),
        q: qStr(v.q),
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
              offset: parseNonNegativeInt(q.offset, 0),
              query: q.q,
            },
            signal,
          ),
        );
        return c.json(result);
      },
    );
}

export type WorkspaceFilesRoutes = ReturnType<typeof createWorkspaceFilesRouter>;
