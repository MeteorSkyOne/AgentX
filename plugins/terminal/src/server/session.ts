import {
  hasTerminalControlChars,
  MAX_TERMINAL_COLS,
  MAX_TERMINAL_INPUT_BYTES,
  MAX_TERMINAL_REPLAY_BYTES,
  MAX_TERMINAL_ROWS,
  MAX_TERMINAL_TITLE_CHARS,
  MIN_TERMINAL_COLS,
  MIN_TERMINAL_ROWS,
  type TerminalFrame,
  type TerminalSessionStatus,
  type TerminalSessionSummary,
} from "../schema.ts";
import { TerminalError } from "./errors.ts";
import { type PtyHandle, spawnPtyProcess } from "./pty-process.ts";

interface RingEntry {
  seq: number;
  dataBase64: string;
  byteLength: number;
}

export interface TerminalSubscriptionSnapshot {
  session: TerminalSessionSummary;
  historyTruncated: boolean;
  history: Array<{ seq: number; data: string }>;
  exitFrame?: Extract<TerminalFrame, { type: "exit" }>;
}

export interface TerminalSessionOptions {
  id: string;
  orgId: string;
  workspaceId: string;
  userId?: string;
  title: string;
  shell: string;
  cwd: string;
  cols: number;
  rows: number;
  maxReplayBytes?: number;
  onExit?: (session: TerminalSession) => void;
}

export class TerminalSession {
  readonly id: string;
  readonly orgId: string;
  readonly workspaceId: string;
  readonly userId: string;
  readonly shell: string;
  readonly cwd: string;
  readonly createdAt: number;

  private title: string;
  private status: TerminalSessionStatus = "running";
  private cols: number;
  private rows: number;
  private exitCode: number | null = null;
  private errorMessage: string | undefined;
  private updatedAt: number;
  private lastActiveAt: number;
  private exitedAt: number | null = null;

  private readonly maxReplayBytes: number;
  private readonly ring: RingEntry[] = [];
  private ringBytes = 0;
  private latestSeq = 0;
  private evictedAny = false;

  private readonly subscribers = new Set<(frame: TerminalFrame) => void>();
  private readonly pty: PtyHandle;

  constructor(options: TerminalSessionOptions) {
    this.id = options.id;
    this.orgId = options.orgId;
    this.workspaceId = options.workspaceId;
    this.userId = options.userId ?? "";
    this.title = options.title;
    this.shell = options.shell;
    this.cwd = options.cwd;
    this.cols = options.cols;
    this.rows = options.rows;
    this.maxReplayBytes = Math.max(128, options.maxReplayBytes ?? MAX_TERMINAL_REPLAY_BYTES);
    const now = Date.now();
    this.createdAt = now;
    this.updatedAt = now;
    this.lastActiveAt = now;

    this.pty = spawnPtyProcess({
      shell: this.shell,
      cwd: this.cwd,
      cols: this.cols,
      rows: this.rows,
      onData: (bytes) => this.handleOutput(bytes),
    });

    void this.pty.exited.then(
      (code) => this.handleProcessExit(code, undefined, options.onExit),
      (err) => this.handleProcessExit(null, String(err), options.onExit),
    );
  }

  get isRunning(): boolean {
    return this.status === "running";
  }

  get subscriberCount(): number {
    return this.subscribers.size;
  }

  get lastActivityMs(): number {
    return this.lastActiveAt;
  }

  get exitedAtMs(): number | null {
    return this.exitedAt;
  }

  get pid(): number {
    return this.pty.pid;
  }

  summary(): TerminalSessionSummary {
    return {
      id: this.id,
      orgId: this.orgId,
      workspaceId: this.workspaceId,
      title: this.title,
      shell: this.shell,
      cwd: this.cwd,
      status: this.status,
      cols: this.cols,
      rows: this.rows,
      exitCode: this.exitCode,
      ...(this.errorMessage ? { error: this.errorMessage } : {}),
      createdAt: this.createdAt,
      updatedAt: this.updatedAt,
      lastActiveAt: this.lastActiveAt,
      exitedAt: this.exitedAt,
      latestSeq: this.latestSeq,
    };
  }

  rename(rawTitle: string): TerminalSessionSummary {
    if (hasTerminalControlChars(rawTitle)) {
      throw new TerminalError(
        400,
        "invalid_title",
        "Terminal title contains invalid control characters",
      );
    }
    const trimmed = rawTitle.trim();
    if (!trimmed) {
      throw new TerminalError(400, "invalid_title", "Terminal title cannot be empty");
    }
    const chars = Array.from(trimmed);
    if (chars.length > MAX_TERMINAL_TITLE_CHARS) {
      throw new TerminalError(
        400,
        "invalid_title",
        `Terminal title exceeds ${MAX_TERMINAL_TITLE_CHARS} characters`,
      );
    }
    this.title = trimmed;
    this.updatedAt = Date.now();
    return this.summary();
  }

  writeInput(bytes: Uint8Array): void {
    if (this.status !== "running") {
      throw new TerminalError(409, "terminal_exited", "Terminal session has exited");
    }
    if (bytes.byteLength === 0) {
      throw new TerminalError(400, "invalid_input", "Input cannot be empty");
    }
    if (bytes.byteLength > MAX_TERMINAL_INPUT_BYTES) {
      throw new TerminalError(
        413,
        "input_too_large",
        `Input exceeds ${MAX_TERMINAL_INPUT_BYTES} byte limit`,
      );
    }
    this.lastActiveAt = Date.now();
    this.pty.write(bytes);
  }

  resize(cols: number, rows: number): TerminalSessionSummary {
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
    if (this.status !== "running") {
      throw new TerminalError(409, "terminal_exited", "Terminal session has exited");
    }
    this.cols = cols;
    this.rows = rows;
    const now = Date.now();
    this.updatedAt = now;
    this.lastActiveAt = now;
    this.pty.resize(cols, rows);
    this.broadcast({ type: "resized", cols, rows });
    return this.summary();
  }

  subscribe(
    afterSeq: number,
    listener: (frame: TerminalFrame) => void,
  ): { snapshot: TerminalSubscriptionSnapshot; unsubscribe: () => void } {
    this.lastActiveAt = Date.now();
    const safeAfter = Number.isFinite(afterSeq) && afterSeq > 0 ? Math.floor(afterSeq) : 0;

    let historyTruncated = false;
    let selected: RingEntry[] = [];

    if (safeAfter === 0) {
      selected = this.ring.slice();
      historyTruncated = this.evictedAny;
    } else if (safeAfter >= this.latestSeq) {
      selected = [];
      historyTruncated = false;
    } else {
      const firstSeq = this.ring[0]?.seq;
      if (firstSeq !== undefined && safeAfter + 1 >= firstSeq) {
        selected = this.ring.filter((entry) => entry.seq > safeAfter);
        historyTruncated = false;
      } else {
        selected = this.ring.slice();
        historyTruncated = true;
      }
    }

    const snapshot: TerminalSubscriptionSnapshot = {
      session: this.summary(),
      historyTruncated,
      history: selected.map((entry) => ({ seq: entry.seq, data: entry.dataBase64 })),
      ...(this.status === "exited"
        ? {
            exitFrame: {
              type: "exit" as const,
              exitCode: this.exitCode,
              ...(this.errorMessage ? { error: this.errorMessage } : {}),
            },
          }
        : {}),
    };

    if (this.status === "running") {
      this.subscribers.add(listener);
    }

    let active = true;
    return {
      snapshot,
      unsubscribe: () => {
        if (!active) return;
        active = false;
        this.subscribers.delete(listener);
        if (this.status === "running") {
          this.lastActiveAt = Date.now();
        }
      },
    };
  }

  async terminate(options: { force?: boolean; graceMs?: number } = {}): Promise<void> {
    if (!this.isRunning) return;
    await this.pty.terminate(options);
    if (this.status === "running") {
      this.handleProcessExit(null, "Terminated", undefined);
    }
  }

  private handleOutput(rawBytes: Uint8Array): void {
    if (rawBytes.byteLength === 0) return;
    // Cap each ring entry to at most 1/4 of maxReplayBytes so evicting the oldest
    // frame always retains >= 75% of the replay window instead of dropping nearly
    // the entire window when a single write slightly exceeds maxReplayBytes.
    const maxChunkBytes = Math.max(64, Math.floor(this.maxReplayBytes / 4));
    for (let offset = 0; offset < rawBytes.byteLength; offset += maxChunkBytes) {
      const slice = rawBytes.subarray(
        offset,
        Math.min(offset + maxChunkBytes, rawBytes.byteLength),
      );
      this.appendChunk(slice);
    }
  }

  private appendChunk(bytes: Uint8Array): void {
    const seq = ++this.latestSeq;
    const dataBase64 = Buffer.from(bytes).toString("base64");
    const entry: RingEntry = { seq, dataBase64, byteLength: bytes.byteLength };

    this.ring.push(entry);
    this.ringBytes += entry.byteLength;
    while (this.ring.length > 1 && this.ringBytes > this.maxReplayBytes) {
      const dropped = this.ring.shift();
      if (!dropped) break;
      this.ringBytes -= dropped.byteLength;
      this.evictedAny = true;
    }

    this.lastActiveAt = Date.now();
    this.broadcast({ type: "output", seq, data: dataBase64 });
  }

  private handleProcessExit(
    exitCode: number | null,
    errorMessage: string | undefined,
    onExit?: (session: TerminalSession) => void,
  ): void {
    if (this.status === "exited") return;
    this.status = "exited";
    this.exitCode = exitCode;
    this.errorMessage = errorMessage;
    const now = Date.now();
    this.exitedAt = now;
    this.updatedAt = now;
    this.pty.closeTerminal();
    this.pty.killSessionOrphans();
    this.broadcast({
      type: "exit",
      exitCode: this.exitCode,
      ...(this.errorMessage ? { error: this.errorMessage } : {}),
    });
    this.subscribers.clear();
    onExit?.(this);
  }

  private broadcast(frame: TerminalFrame): void {
    for (const listener of Array.from(this.subscribers)) {
      try {
        listener(frame);
      } catch {
        this.subscribers.delete(listener);
      }
    }
  }
}
