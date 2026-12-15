import { randomBytes } from "node:crypto";
import type { Workspace } from "@agentx/plugin-sdk";
import {
  DEFAULT_TERMINAL_COLS,
  DEFAULT_TERMINAL_IDLE_TIMEOUT_MS,
  DEFAULT_TERMINAL_ROWS,
  MAX_TERMINAL_INPUT_BYTES,
  MAX_TERMINAL_REPLAY_BYTES,
  MAX_TERMINAL_SESSIONS_PER_WORKSPACE,
  MAX_TERMINAL_TITLE_CHARS,
  type TerminalFrame,
  type TerminalSessionSummary,
} from "../schema.ts";
import { TerminalError } from "./errors.ts";
import { resolveTerminalShell, resolveWorkspaceCwd } from "./pty-process.ts";
import { TerminalSession, type TerminalSubscriptionSnapshot } from "./session.ts";

const MAX_RETAINED_EXITED_PER_WORKSPACE = 16;
const STRICT_BASE64_RE = /^[A-Za-z0-9+/]*={0,2}$/;

export interface TerminalManagerOptions {
  shell?: string;
  maxSessionsPerWorkspace?: number;
  maxReplayBytes?: number;
  idleTimeoutMs?: number;
  reaperIntervalMs?: number;
}

export function decodeTerminalInputBytes(
  data: string,
  encoding: "utf8" | "base64" = "utf8",
): Uint8Array {
  if (encoding === "base64") {
    const compact = data.replace(/\s+/g, "");
    if (!compact || compact.length % 4 !== 0 || !STRICT_BASE64_RE.test(compact)) {
      throw new TerminalError(400, "invalid_input", "Invalid base64 terminal input");
    }
    const decoded = Buffer.from(compact, "base64");
    if (decoded.byteLength === 0) {
      throw new TerminalError(400, "invalid_input", "Input cannot be empty");
    }
    if (decoded.byteLength > MAX_TERMINAL_INPUT_BYTES) {
      throw new TerminalError(
        413,
        "input_too_large",
        `Input exceeds ${MAX_TERMINAL_INPUT_BYTES} byte limit`,
      );
    }
    return decoded;
  }
  const encoded = Buffer.from(data, "utf8");
  if (encoded.byteLength === 0) {
    throw new TerminalError(400, "invalid_input", "Input cannot be empty");
  }
  if (encoded.byteLength > MAX_TERMINAL_INPUT_BYTES) {
    throw new TerminalError(
      413,
      "input_too_large",
      `Input exceeds ${MAX_TERMINAL_INPUT_BYTES} byte limit`,
    );
  }
  return encoded;
}

export class TerminalManager {
  private readonly sessions = new Map<string, TerminalSession>();
  private readonly activeStreams = new Set<() => void>();
  private readonly shellOverride?: string;
  private readonly maxSessionsPerWorkspace: number;
  private readonly maxReplayBytes: number;
  private readonly idleTimeoutMs: number;
  private readonly reaperTimer: ReturnType<typeof setInterval>;

  private draining = false;
  private reaping = false;
  private nextTitleNumber = 1;
  private drainPromise: Promise<void> | null = null;

  constructor(options: TerminalManagerOptions = {}) {
    this.shellOverride = options.shell;
    this.maxSessionsPerWorkspace = Math.max(
      1,
      options.maxSessionsPerWorkspace ?? MAX_TERMINAL_SESSIONS_PER_WORKSPACE,
    );
    this.maxReplayBytes = Math.max(128, options.maxReplayBytes ?? MAX_TERMINAL_REPLAY_BYTES);
    this.idleTimeoutMs = Math.max(100, options.idleTimeoutMs ?? DEFAULT_TERMINAL_IDLE_TIMEOUT_MS);

    const intervalMs = Math.max(
      50,
      options.reaperIntervalMs ?? Math.min(30_000, Math.max(1_000, this.idleTimeoutMs / 4)),
    );
    this.reaperTimer = setInterval(() => {
      void this.reapIdleSessions();
    }, intervalMs);
    this.reaperTimer.unref?.();
  }

  get isDraining(): boolean {
    return this.draining;
  }

  registerStreamCloser(closeFn: () => void): () => void {
    if (this.draining) {
      closeFn();
      return () => {};
    }
    this.activeStreams.add(closeFn);
    return () => {
      this.activeStreams.delete(closeFn);
    };
  }

  hasSession(workspace: Workspace, sessionId: string, userId = ""): boolean {
    const session = this.sessions.get(sessionId);
    return Boolean(
      session &&
        session.orgId === workspace.orgId &&
        session.workspaceId === workspace.id &&
        session.userId === userId,
    );
  }

  listSessions(workspace: Workspace, userId = ""): TerminalSessionSummary[] {
    return Array.from(this.sessions.values())
      .filter(
        (s) => s.orgId === workspace.orgId && s.workspaceId === workspace.id && s.userId === userId,
      )
      .sort((a, b) => a.createdAt - b.createdAt)
      .map((s) => s.summary());
  }

  createSession(
    workspace: Workspace,
    input: { title?: string; cols?: number; rows?: number } = {},
    userId = "",
  ): TerminalSessionSummary {
    if (this.draining) {
      throw new TerminalError(503, "plugin_draining", "Terminal plugin is draining");
    }
    const runningInWorkspace = Array.from(this.sessions.values()).filter(
      (s) =>
        s.orgId === workspace.orgId &&
        s.workspaceId === workspace.id &&
        s.userId === userId &&
        s.isRunning,
    ).length;
    if (runningInWorkspace >= this.maxSessionsPerWorkspace) {
      throw new TerminalError(
        409,
        "max_sessions_reached",
        `Workspace reached maximum active terminal limit (${this.maxSessionsPerWorkspace})`,
      );
    }

    const cwd = resolveWorkspaceCwd(workspace.path);
    const shell = resolveTerminalShell(this.shellOverride);
    const cols = input.cols ?? DEFAULT_TERMINAL_COLS;
    const rows = input.rows ?? DEFAULT_TERMINAL_ROWS;
    const rawTitle = input.title?.trim();
    const title = rawTitle
      ? Array.from(rawTitle).slice(0, MAX_TERMINAL_TITLE_CHARS).join("")
      : `Terminal ${this.nextTitleNumber++}`;

    this.pruneExitedSessionsForWorkspace(workspace.id, userId);

    const id = `trm_${randomBytes(10).toString("hex")}`;
    const session = new TerminalSession({
      id,
      orgId: workspace.orgId,
      workspaceId: workspace.id,
      userId,
      title,
      shell,
      cwd,
      cols,
      rows,
      maxReplayBytes: this.maxReplayBytes,
    });
    this.sessions.set(id, session);
    return session.summary();
  }

  renameSession(
    workspace: Workspace,
    sessionId: string,
    title: string,
    userId = "",
  ): TerminalSessionSummary {
    const session = this.requireScopedSession(workspace, sessionId, userId);
    return session.rename(title);
  }

  writeInput(
    workspace: Workspace,
    sessionId: string,
    data: string,
    encoding: "utf8" | "base64" = "utf8",
    userId = "",
  ): void {
    if (this.draining) {
      throw new TerminalError(503, "plugin_draining", "Terminal plugin is draining");
    }
    const session = this.requireScopedSession(workspace, sessionId, userId);
    const bytes = decodeTerminalInputBytes(data, encoding);
    session.writeInput(bytes);
  }

  resizeSession(
    workspace: Workspace,
    sessionId: string,
    cols: number,
    rows: number,
    userId = "",
  ): TerminalSessionSummary {
    if (this.draining) {
      throw new TerminalError(503, "plugin_draining", "Terminal plugin is draining");
    }
    const session = this.requireScopedSession(workspace, sessionId, userId);
    return session.resize(cols, rows);
  }

  subscribeSession(
    workspace: Workspace,
    sessionId: string,
    afterSeq: number,
    listener: (frame: TerminalFrame) => void,
    initialSize?: { cols: number; rows: number },
    userId = "",
  ): { snapshot: TerminalSubscriptionSnapshot; unsubscribe: () => void } {
    if (this.draining) {
      throw new TerminalError(503, "plugin_draining", "Terminal plugin is draining");
    }
    const session = this.requireScopedSession(workspace, sessionId, userId);
    if (initialSize && session.isRunning) {
      session.resize(initialSize.cols, initialSize.rows);
    }
    return session.subscribe(afterSeq, listener);
  }

  async deleteSession(workspace: Workspace, sessionId: string, userId = ""): Promise<void> {
    const session = this.requireScopedSession(workspace, sessionId, userId);
    this.sessions.delete(session.id);
    await session.terminate({ force: false, graceMs: 300 });
  }

  quiesce(): void {
    this.draining = true;
    clearInterval(this.reaperTimer);
    for (const closeStream of Array.from(this.activeStreams)) {
      try {
        closeStream();
      } catch {
        // Ignore stream close errors during shutdown.
      }
    }
    this.activeStreams.clear();
  }

  drain(): Promise<void> {
    this.quiesce();
    if (this.drainPromise) return this.drainPromise;
    const active = Array.from(this.sessions.values());
    this.sessions.clear();
    this.drainPromise = Promise.allSettled(
      active.map((session) => session.terminate({ force: true, graceMs: 0 })),
    ).then(() => {});
    return this.drainPromise;
  }

  disposeSync(): void {
    this.quiesce();
    for (const session of Array.from(this.sessions.values())) {
      void session.terminate({ force: true, graceMs: 0 });
    }
    this.sessions.clear();
  }

  private requireScopedSession(
    workspace: Workspace,
    sessionId: string,
    userId = "",
  ): TerminalSession {
    const session = this.sessions.get(sessionId);
    if (
      !session ||
      session.orgId !== workspace.orgId ||
      session.workspaceId !== workspace.id ||
      session.userId !== userId
    ) {
      throw new TerminalError(404, "terminal_not_found", "Terminal session not found");
    }
    return session;
  }

  private pruneExitedSessionsForWorkspace(workspaceId: string, userId = ""): void {
    const exited = Array.from(this.sessions.values())
      .filter(
        (s) =>
          s.workspaceId === workspaceId &&
          s.userId === userId &&
          !s.isRunning &&
          s.subscriberCount === 0,
      )
      .sort((a, b) => (a.exitedAtMs ?? a.createdAt) - (b.exitedAtMs ?? b.createdAt));
    while (exited.length >= MAX_RETAINED_EXITED_PER_WORKSPACE) {
      const oldest = exited.shift();
      if (oldest) this.sessions.delete(oldest.id);
    }
  }

  private async reapIdleSessions(): Promise<void> {
    if (this.draining || this.reaping) return;
    this.reaping = true;
    try {
      const now = Date.now();
      const toTerminate: TerminalSession[] = [];
      for (const session of Array.from(this.sessions.values())) {
        if (session.subscriberCount > 0) continue;
        if (session.isRunning && now - session.lastActivityMs >= this.idleTimeoutMs) {
          toTerminate.push(session);
        } else if (
          !session.isRunning &&
          session.exitedAtMs !== null &&
          now - session.exitedAtMs >= this.idleTimeoutMs
        ) {
          this.sessions.delete(session.id);
        }
      }
      for (const session of toTerminate) {
        if (this.draining) return;
        if (
          this.sessions.get(session.id) !== session ||
          !session.isRunning ||
          session.subscriberCount > 0 ||
          Date.now() - session.lastActivityMs < this.idleTimeoutMs
        ) {
          continue;
        }
        await session.terminate({ force: false, graceMs: 250 });
      }
    } finally {
      this.reaping = false;
    }
  }
}
