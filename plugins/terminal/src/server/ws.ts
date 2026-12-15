import type {
  AuthServiceContract,
  ChatServiceContract,
  PluginWsConnection,
  PluginWsHandler,
  User,
  Workspace,
} from "@agentx/plugin-sdk";
import {
  MAX_TERMINAL_COLS,
  MAX_TERMINAL_ROWS,
  MIN_TERMINAL_COLS,
  MIN_TERMINAL_ROWS,
  type TerminalFrame,
  TerminalWsClientFrameSchema,
} from "../schema.ts";
import { TerminalError } from "./errors.ts";
import type { TerminalManager } from "./manager.ts";

interface WsSessionContext {
  workspace: Workspace;
  sessionId: string;
  userId: string;
  closed: boolean;
  unsubscribe: () => void;
  unregisterCloser: () => void;
}

function parseSessionTarget(
  subpath: string,
  url: URL,
): { sessionId: string; workspaceId: string | null } {
  const rest = subpath.replace(/^\/sessions\/?/, "");
  const parts = rest.split("/").filter(Boolean);
  if (parts.length === 2) {
    return {
      workspaceId: decodeURIComponent(parts[0] ?? ""),
      sessionId: decodeURIComponent(parts[1] ?? ""),
    };
  }
  const sessionId = parts[0]
    ? decodeURIComponent(parts[0])
    : (url.searchParams.get("sessionId") ?? "");
  const workspaceId = url.searchParams.get("workspaceId");
  return { sessionId, workspaceId };
}

function parseOptionalSize(url: URL): { cols: number; rows: number } | null | "invalid" {
  const rawCols = url.searchParams.get("cols");
  const rawRows = url.searchParams.get("rows");
  if (!rawCols && !rawRows) return null;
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
    return "invalid";
  }
  return { cols, rows };
}

export function createTerminalWsHandler(
  chat: ChatServiceContract,
  auth: AuthServiceContract,
  manager: TerminalManager,
): PluginWsHandler {
  const active = new Map<PluginWsConnection, WsSessionContext>();

  const cleanup = (ws: PluginWsConnection) => {
    const ctx = active.get(ws);
    if (!ctx || ctx.closed) return;
    ctx.closed = true;
    active.delete(ws);
    ctx.unsubscribe();
    ctx.unregisterCloser();
  };

  const sendFrame = (ws: PluginWsConnection, frame: TerminalFrame) => {
    try {
      ws.send(JSON.stringify(frame));
    } catch {
      cleanup(ws);
    }
  };

  return {
    onUpgrade(req, subpath, user: User) {
      const url = new URL(req.url);
      const { sessionId, workspaceId } = parseSessionTarget(subpath, url);
      if (!sessionId || !workspaceId) {
        return new Response(JSON.stringify({ error: "terminal_not_found" }), { status: 404 });
      }
      const workspace = chat.getWorkspace(workspaceId);
      if (!workspace) {
        return new Response(JSON.stringify({ error: "workspace_not_found" }), { status: 404 });
      }
      if (!auth.isOrgAdmin?.(user.id, workspace.orgId)) {
        return new Response(JSON.stringify({ error: "forbidden" }), { status: 403 });
      }
      if (!manager.hasSession(workspace, sessionId, user.id)) {
        return new Response(JSON.stringify({ error: "terminal_not_found" }), { status: 404 });
      }
      if (parseOptionalSize(url) === "invalid") {
        return new Response(JSON.stringify({ error: "invalid_dimensions" }), { status: 400 });
      }
      return undefined;
    },

    onOpen(ws, subpath, user, reqUrl) {
      const { sessionId, workspaceId } = parseSessionTarget(subpath, reqUrl);
      const workspace = workspaceId ? chat.getWorkspace(workspaceId) : null;
      if (!workspace || !auth.isOrgAdmin?.(user.id, workspace.orgId)) {
        sendFrame(ws, { type: "error", code: "forbidden", message: "Forbidden" });
        ws.close(1008, "Forbidden");
        return;
      }

      const rawAfter = reqUrl.searchParams.get("afterSeq");
      const afterSeq = rawAfter ? Number(rawAfter) : 0;
      const size = parseOptionalSize(reqUrl);
      const initialSize = size && size !== "invalid" ? size : undefined;

      const pendingLive: TerminalFrame[] = [];
      let replayFlushed = false;
      let lastSentSeq = 0;

      const ctx: WsSessionContext = {
        workspace,
        sessionId,
        userId: user.id,
        closed: false,
        unsubscribe: () => {},
        unregisterCloser: () => {},
      };
      active.set(ws, ctx);

      try {
        const sub = manager.subscribeSession(
          workspace,
          sessionId,
          afterSeq,
          (frame) => {
            if (ctx.closed) return;
            if (!replayFlushed) {
              pendingLive.push(frame);
              return;
            }
            if (frame.type === "output") {
              if (frame.seq <= lastSentSeq) return;
              lastSentSeq = frame.seq;
            }
            sendFrame(ws, frame);
            if (frame.type === "exit") {
              cleanup(ws);
              ws.close(1000, "Terminal exited");
            }
          },
          initialSize,
          user.id,
        );
        ctx.unsubscribe = sub.unsubscribe;
        ctx.unregisterCloser = manager.registerStreamCloser(() => {
          cleanup(ws);
          ws.close(1001, "Plugin reloading");
        });

        for (const h of sub.snapshot.history) {
          lastSentSeq = Math.max(lastSentSeq, h.seq);
        }
        if (sub.snapshot.history.length === 0) {
          lastSentSeq = sub.snapshot.session.latestSeq;
        }

        sendFrame(ws, {
          type: "replay",
          session: sub.snapshot.session,
          historyTruncated: sub.snapshot.historyTruncated,
          history: sub.snapshot.history,
        });

        if (sub.snapshot.exitFrame) {
          sendFrame(ws, sub.snapshot.exitFrame);
          cleanup(ws);
          ws.close(1000, "Terminal exited");
          return;
        }

        replayFlushed = true;
        for (const frame of pendingLive) {
          if (ctx.closed) break;
          if (frame.type === "output") {
            if (frame.seq <= lastSentSeq) continue;
            lastSentSeq = frame.seq;
          }
          sendFrame(ws, frame);
          if (frame.type === "exit") {
            cleanup(ws);
            ws.close(1000, "Terminal exited");
            return;
          }
        }
      } catch (err) {
        const code = err instanceof TerminalError ? err.code : "terminal_error";
        const message = err instanceof Error ? err.message : String(err);
        sendFrame(ws, { type: "error", code, message });
        cleanup(ws);
        ws.close(1008, message);
      }
    },

    onMessage(ws, rawMessage) {
      const ctx = active.get(ws);
      if (!ctx || ctx.closed) return;
      const text =
        typeof rawMessage === "string" ? rawMessage : new TextDecoder("utf-8").decode(rawMessage);
      let json: unknown;
      try {
        json = JSON.parse(text);
      } catch {
        sendFrame(ws, { type: "error", code: "invalid_json", message: "Invalid JSON frame" });
        return;
      }
      const parsed = TerminalWsClientFrameSchema.safeParse(json);
      if (!parsed.success) {
        sendFrame(ws, {
          type: "error",
          code: "invalid_frame",
          message: "Invalid terminal WS frame",
        });
        return;
      }
      try {
        const frame = parsed.data;
        if (frame.type === "input") {
          manager.writeInput(
            ctx.workspace,
            ctx.sessionId,
            frame.data,
            frame.encoding ?? "utf8",
            ctx.userId,
          );
        } else if (frame.type === "resize") {
          manager.resizeSession(ctx.workspace, ctx.sessionId, frame.cols, frame.rows, ctx.userId);
        } else if (frame.type === "rename") {
          manager.renameSession(ctx.workspace, ctx.sessionId, frame.title, ctx.userId);
        }
      } catch (err) {
        const code = err instanceof TerminalError ? err.code : "terminal_error";
        const message = err instanceof Error ? err.message : String(err);
        sendFrame(ws, { type: "error", code, message });
      }
    },

    onClose(ws) {
      cleanup(ws);
    },
  };
}
