import type { AuthServiceContract, ChatServiceContract, User, Workspace } from "@agentx/plugin-sdk";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { validator } from "hono/validator";
import {
  CreateTerminalInputSchema,
  MAX_TERMINAL_COLS,
  MAX_TERMINAL_ROWS,
  MIN_TERMINAL_COLS,
  MIN_TERMINAL_ROWS,
  RenameTerminalInputSchema,
  type TerminalFrame,
  TerminalInputPayloadSchema,
  TerminalResizePayloadSchema,
} from "../schema.ts";
import { TerminalError } from "./errors.ts";
import type { TerminalManager } from "./manager.ts";

export const SSE_KEEPALIVE_MS = 5_000;
const encoder = new TextEncoder();

function qStr(v: string | string[] | undefined): string | undefined {
  return Array.isArray(v) ? v[0] : v;
}

function encodeSseFrame(frame: TerminalFrame): Uint8Array {
  return encoder.encode(`data: ${JSON.stringify(frame)}\n\n`);
}

function parseOptionalAttachSize(
  rawCols: string | undefined,
  rawRows: string | undefined,
): { cols: number; rows: number } | undefined {
  if (!rawCols && !rawRows) return undefined;
  const cols = Number(rawCols);
  const rows = Number(rawRows);
  if (
    !Number.isInteger(cols) ||
    !Number.isInteger(rows) ||
    cols < MIN_TERMINAL_COLS ||
    cols > MAX_TERMINAL_COLS ||
    rows < MIN_TERMINAL_ROWS ||
    rows > MAX_TERMINAL_ROWS
  ) {
    throw new TerminalError(400, "invalid_dimensions", "Terminal dimensions out of range");
  }
  return { cols, rows };
}

export function createTerminalRouter(
  chat: ChatServiceContract,
  auth: AuthServiceContract,
  manager: TerminalManager,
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
  ): { user: User; workspace: Workspace } => {
    const user = getUser(env);
    const workspace = chat.getWorkspace(workspaceId);
    if (!workspace) {
      throw new TerminalError(404, "workspace_not_found", "Workspace not found");
    }
    if (!auth.isOrgAdmin?.(user.id, workspace.orgId)) {
      throw new TerminalError(403, "forbidden", "Forbidden");
    }
    return { user, workspace };
  };

  const app = new Hono();

  app.onError((err, c) => {
    if (err instanceof TerminalError) {
      return c.json(
        { error: err.code, message: err.message },
        err.status as 400 | 401 | 403 | 404 | 409 | 413 | 500 | 503,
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
        throw new TerminalError(404, "project_not_found", "Project not found");
      }
      if (!auth.isOrgAdmin?.(user.id, project.orgId)) {
        throw new TerminalError(403, "forbidden", "Forbidden");
      }
      const workspace = chat.getWorkspace(project.workspaceId);
      if (!workspace || workspace.orgId !== project.orgId) {
        throw new TerminalError(404, "workspace_not_found", "Workspace not found");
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
    .get("/workspaces/:workspaceId/sessions", (c) => {
      const { user, workspace } = resolveAuthorizedWorkspace(c.env, c.req.param("workspaceId"));
      return c.json({
        workspaceId: workspace.id,
        sessions: manager.listSessions(workspace, user.id),
      });
    })
    .post(
      "/workspaces/:workspaceId/sessions",
      validator("json", (value) => {
        const parsed = CreateTerminalInputSchema.safeParse(value ?? {});
        if (!parsed.success) {
          throw new TerminalError(400, "validation_error", "Invalid terminal creation payload");
        }
        return parsed.data;
      }),
      (c) => {
        const { user, workspace } = resolveAuthorizedWorkspace(c.env, c.req.param("workspaceId"));
        const session = manager.createSession(workspace, c.req.valid("json"), user.id);
        return c.json({ session }, 201);
      },
    )
    .patch(
      "/workspaces/:workspaceId/sessions/:sessionId",
      validator("json", (value) => {
        const parsed = RenameTerminalInputSchema.safeParse(value);
        if (!parsed.success) {
          throw new TerminalError(400, "validation_error", "Invalid terminal title payload");
        }
        return parsed.data;
      }),
      (c) => {
        const { user, workspace } = resolveAuthorizedWorkspace(c.env, c.req.param("workspaceId"));
        const session = manager.renameSession(
          workspace,
          c.req.param("sessionId"),
          c.req.valid("json").title,
          user.id,
        );
        return c.json({ session });
      },
    )
    .post(
      "/workspaces/:workspaceId/sessions/:sessionId/input",
      validator("json", (value) => {
        const parsed = TerminalInputPayloadSchema.safeParse(value);
        if (!parsed.success) {
          throw new TerminalError(400, "validation_error", "Invalid terminal input payload");
        }
        return parsed.data;
      }),
      (c) => {
        const { user, workspace } = resolveAuthorizedWorkspace(c.env, c.req.param("workspaceId"));
        const body = c.req.valid("json");
        manager.writeInput(workspace, c.req.param("sessionId"), body.data, body.encoding, user.id);
        return c.json({ ok: true });
      },
    )
    .post(
      "/workspaces/:workspaceId/sessions/:sessionId/resize",
      validator("json", (value) => {
        const parsed = TerminalResizePayloadSchema.safeParse(value);
        if (!parsed.success) {
          throw new TerminalError(400, "invalid_dimensions", "Terminal dimensions out of range");
        }
        return parsed.data;
      }),
      (c) => {
        const { user, workspace } = resolveAuthorizedWorkspace(c.env, c.req.param("workspaceId"));
        const body = c.req.valid("json");
        const session = manager.resizeSession(
          workspace,
          c.req.param("sessionId"),
          body.cols,
          body.rows,
          user.id,
        );
        return c.json({ session });
      },
    )
    .delete("/workspaces/:workspaceId/sessions/:sessionId", async (c) => {
      const { user, workspace } = resolveAuthorizedWorkspace(c.env, c.req.param("workspaceId"));
      const sessionId = c.req.param("sessionId");
      await manager.deleteSession(workspace, sessionId, user.id);
      return c.json({ ok: true, id: sessionId });
    })
    .get(
      "/workspaces/:workspaceId/sessions/:sessionId/stream",
      validator("query", (value): { afterSeq?: string; cols?: string; rows?: string } => ({
        afterSeq: qStr(value.afterSeq),
        cols: qStr(value.cols),
        rows: qStr(value.rows),
      })),
      (c) => {
        const { user, workspace } = resolveAuthorizedWorkspace(c.env, c.req.param("workspaceId"));
        const sessionId = c.req.param("sessionId");
        const q = c.req.valid("query");
        const afterSeq = q.afterSeq ? Number(q.afterSeq) : 0;
        const initialSize = parseOptionalAttachSize(q.cols, q.rows);

        let closed = false;
        let streamController: ReadableStreamDefaultController<Uint8Array> | null = null;
        let unsubscribe = () => {};
        let unregisterCloser = () => {};
        let keepalive: ReturnType<typeof setInterval> | null = null;

        const closeAll = () => {
          if (closed) return;
          closed = true;
          if (keepalive !== null) {
            clearInterval(keepalive);
            keepalive = null;
          }
          unsubscribe();
          unregisterCloser();
          c.req.raw.signal.removeEventListener("abort", closeAll);
          try {
            streamController?.close();
          } catch {
            // Stream already closed.
          }
        };

        const enqueue = (chunk: Uint8Array) => {
          if (closed || !streamController) return;
          try {
            streamController.enqueue(chunk);
          } catch {
            closeAll();
          }
        };

        const pendingLiveFrames: TerminalFrame[] = [];
        let readyFlushed = false;
        let lastSentSeq = 0;

        const sub = manager.subscribeSession(
          workspace,
          sessionId,
          afterSeq,
          (frame) => {
            if (closed) return;
            if (!readyFlushed) {
              pendingLiveFrames.push(frame);
              return;
            }
            if (frame.type === "output") {
              if (frame.seq <= lastSentSeq) return;
              lastSentSeq = frame.seq;
            }
            enqueue(encodeSseFrame(frame));
            if (frame.type === "exit") {
              closeAll();
            }
          },
          initialSize,
          user.id,
        );
        unsubscribe = sub.unsubscribe;
        lastSentSeq = sub.snapshot.history.length > 0 ? 0 : sub.snapshot.session.latestSeq;

        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            streamController = controller;
            unregisterCloser = manager.registerStreamCloser(closeAll);
            if (c.req.raw.signal.aborted) {
              closeAll();
              return;
            }
            c.req.raw.signal.addEventListener("abort", closeAll, { once: true });

            enqueue(
              encodeSseFrame({
                type: "ready",
                session: sub.snapshot.session,
                historyTruncated: sub.snapshot.historyTruncated,
              }),
            );
            for (const entry of sub.snapshot.history) {
              lastSentSeq = Math.max(lastSentSeq, entry.seq);
              enqueue(encodeSseFrame({ type: "output", seq: entry.seq, data: entry.data }));
            }
            if (sub.snapshot.exitFrame) {
              enqueue(encodeSseFrame(sub.snapshot.exitFrame));
              closeAll();
              return;
            }
            readyFlushed = true;
            for (const frame of pendingLiveFrames) {
              if (closed) break;
              if (frame.type === "output") {
                if (frame.seq <= lastSentSeq) continue;
                lastSentSeq = frame.seq;
              }
              enqueue(encodeSseFrame(frame));
              if (frame.type === "exit") {
                closeAll();
                return;
              }
            }
            pendingLiveFrames.length = 0;

            keepalive = setInterval(() => {
              enqueue(encoder.encode(": ping\n\n"));
            }, SSE_KEEPALIVE_MS);
            keepalive.unref?.();
          },
          cancel() {
            closeAll();
          },
        });

        return new Response(stream, {
          status: 200,
          headers: {
            "content-type": "text/event-stream; charset=utf-8",
            "cache-control": "no-cache",
            connection: "keep-alive",
            "x-accel-buffering": "no",
          },
        });
      },
    );
}

export type TerminalRoutes = ReturnType<typeof createTerminalRouter>;
