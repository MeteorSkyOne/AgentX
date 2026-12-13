import type { McpToolAnnotations } from "@agentx/protocol";
import { MCP_LATEST_PROTOCOL_VERSION } from "../schema.ts";
import {
  buildIsolatedChildEnv,
  DownstreamPublicError,
  redactDiagnosticText,
} from "./downstream-security.ts";

export interface DownstreamDiscoveredTool {
  rawName: string;
  title?: string;
  description: string;
  inputJsonSchema: Record<string, unknown>;
  annotations?: McpToolAnnotations;
}

export interface DownstreamClientOptions {
  command: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
  initTimeoutMs?: number;
  killGraceMs?: number;
}

interface PendingRpc {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  cleanupAbort?: () => void;
}

const MAX_STDOUT_LINE_BYTES = 8 * 1024 * 1024;
const MAX_STDERR_TAIL = 4096;

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function isProcessGroupAlive(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === "EPERM";
  }
}

function signalGroup(pid: number, sig: NodeJS.Signals): void {
  try {
    process.kill(-pid, sig);
  } catch {
    try {
      process.kill(pid, sig);
    } catch {
      // already exited
    }
  }
}

export class StdioMcpClient {
  private proc: ReturnType<typeof Bun.spawn> | null = null;
  private processGroupPid: number | null = null;
  private stdoutReader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  private stderrReader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  private readonly pending = new Map<number, PendingRpc>();
  private nextReqId = 1;
  private stderrTail = "";
  private closed = false;
  private closePromise: Promise<void> | null = null;
  private exitCleanupPromise: Promise<void> | null = null;
  private readonly initTimeoutMs: number;
  private readonly killGraceMs: number;
  private onUnexpectedExit?: (reason: string, cleanupPromise: Promise<void>) => void;

  constructor(private readonly options: DownstreamClientOptions) {
    this.initTimeoutMs = options.initTimeoutMs ?? 10_000;
    this.killGraceMs = options.killGraceMs ?? 500;
  }

  get pid(): number | null {
    return this.proc?.pid ?? this.processGroupPid;
  }

  get isAlive(): boolean {
    return !this.closed && this.proc !== null;
  }

  async connect(
    onExit?: (reason: string, cleanupPromise: Promise<void>) => void,
  ): Promise<DownstreamDiscoveredTool[]> {
    this.onUnexpectedExit = onExit;
    const childEnv = buildIsolatedChildEnv(this.options.env);

    const proc = Bun.spawn([this.options.command, ...this.options.args], {
      cwd: this.options.cwd,
      env: childEnv,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      detached: true,
    });
    this.proc = proc;
    this.processGroupPid = proc.pid;
    this.startStdoutPump(proc);
    this.startStderrPump(proc);

    void proc.exited.then((code) => {
      if (this.closed) return;
      const redactedDetail = redactDiagnosticText(this.stderrTail, this.options.env);
      const adminReason = redactedDetail
        ? `MCP server exited (code ${code}): ${redactedDetail}`
        : `MCP server exited unexpectedly (code ${code})`;
      // Never leak raw stderr or configured env values to tool callers
      this.failAllPending(
        new DownstreamPublicError(`Downstream MCP server exited unexpectedly (code ${code})`),
      );
      // Immediately reap any surviving descendants in the detached process group
      const cleanup = this.ensureExitGroupCleanup(proc.pid);
      this.onUnexpectedExit?.(adminReason, cleanup);
    });

    try {
      await this.request(
        "initialize",
        {
          protocolVersion: MCP_LATEST_PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: { name: "agentx-mcp-bridge", version: "2.0.0" },
        },
        this.initTimeoutMs,
      );
      this.notify("notifications/initialized", {});
      const listRes = await this.request("tools/list", {}, this.initTimeoutMs);
      return this.parseToolsList(listRes);
    } catch (err) {
      await this.close();
      throw err;
    }
  }

  async callTool(
    rawName: string,
    args: Record<string, unknown>,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<unknown> {
    if (this.closed || !this.proc) {
      throw new DownstreamPublicError("Downstream MCP server is not connected");
    }
    return this.request("tools/call", { name: rawName, arguments: args }, timeoutMs, signal);
  }

  private ensureExitGroupCleanup(pid: number): Promise<void> {
    if (this.exitCleanupPromise) return this.exitCleanupPromise;
    this.exitCleanupPromise = this.terminateProcessGroup(pid);
    return this.exitCleanupPromise;
  }

  private async terminateProcessGroup(pid: number): Promise<void> {
    void this.stdoutReader?.cancel().catch(() => undefined);
    void this.stderrReader?.cancel().catch(() => undefined);
    if (!isProcessGroupAlive(pid)) return;
    signalGroup(pid, "SIGTERM");
    const deadline = Date.now() + this.killGraceMs;
    while (Date.now() < deadline && isProcessGroupAlive(pid)) {
      await new Promise<void>((r) => setTimeout(r, 25));
    }
    if (isProcessGroupAlive(pid)) {
      signalGroup(pid, "SIGKILL");
      const killDeadline = Date.now() + 300;
      while (Date.now() < killDeadline && isProcessGroupAlive(pid)) {
        await new Promise<void>((r) => setTimeout(r, 15));
      }
    }
  }

  async close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closed = true;
    const proc = this.proc;
    const pgid = proc?.pid ?? this.processGroupPid;
    this.proc = null;
    this.failAllPending(new DownstreamPublicError("Downstream MCP server closed"));

    this.closePromise = (async () => {
      void this.stdoutReader?.cancel().catch(() => undefined);
      void this.stderrReader?.cancel().catch(() => undefined);
      if (proc) {
        try {
          if (proc.stdin && typeof proc.stdin !== "number") {
            proc.stdin.end();
          }
        } catch {
          // ignore stdin close errors
        }
      }
      if (this.exitCleanupPromise) {
        await this.exitCleanupPromise;
      }
      if (pgid !== null && pgid > 0) {
        await this.terminateProcessGroup(pgid);
      }
      if (proc) {
        await Promise.race([
          proc.exited.catch(() => undefined),
          new Promise<void>((r) => setTimeout(r, 250)),
        ]);
      }
    })();

    return this.closePromise;
  }

  private notify(method: string, params: Record<string, unknown>): void {
    const proc = this.proc;
    if (!proc || this.closed || !proc.stdin || typeof proc.stdin === "number") return;
    try {
      proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
    } catch {
      // ignore write errors during shutdown
    }
  }

  private request(
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const proc = this.proc;
    if (!proc || this.closed || !proc.stdin || typeof proc.stdin === "number") {
      return Promise.reject(new Error("Downstream MCP server is not connected"));
    }
    if (signal?.aborted) {
      return Promise.reject(new Error("Request cancelled"));
    }

    const reqId = this.nextReqId++;
    return new Promise((resolve, reject) => {
      const finish = (err: Error | null, value?: unknown) => {
        const entry = this.pending.get(reqId);
        if (!entry) return;
        this.pending.delete(reqId);
        clearTimeout(entry.timer);
        entry.cleanupAbort?.();
        if (err) reject(err);
        else resolve(value);
      };

      const timer = setTimeout(() => {
        this.notify("notifications/cancelled", { requestId: reqId, reason: "timeout" });
        finish(new Error(`Downstream MCP call "${method}" timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      let cleanupAbort: (() => void) | undefined;
      if (signal) {
        const onAbort = () => {
          this.notify("notifications/cancelled", { requestId: reqId, reason: "cancelled" });
          finish(new Error("Request cancelled"));
        };
        signal.addEventListener("abort", onAbort, { once: true });
        cleanupAbort = () => signal.removeEventListener("abort", onAbort);
      }

      this.pending.set(reqId, {
        resolve: (v) => finish(null, v),
        reject: (e) => finish(e),
        timer,
        cleanupAbort,
      });
      try {
        const stdin = proc.stdin as { write: (chunk: string) => unknown };
        stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: reqId, method, params })}\n`);
      } catch (err) {
        finish(
          new Error(
            `Failed to write to MCP server: ${err instanceof Error ? err.message : String(err)}`,
          ),
        );
      }
    });
  }

  private startStdoutPump(proc: ReturnType<typeof Bun.spawn>): void {
    const stdout = proc.stdout;
    if (!stdout || typeof stdout === "number") return;
    const reader = stdout.getReader();
    this.stdoutReader = reader;
    const decoder = new TextDecoder("utf-8");
    let buffer = "";

    void (async () => {
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          if (Buffer.byteLength(buffer, "utf8") > MAX_STDOUT_LINE_BYTES) {
            this.failAllPending(new Error("Downstream MCP server exceeded max line size"));
            void this.close();
            return;
          }
          let nl = buffer.indexOf("\n");
          while (nl !== -1) {
            const line = buffer.slice(0, nl).trim();
            buffer = buffer.slice(nl + 1);
            if (line) this.handleStdoutLine(line);
            nl = buffer.indexOf("\n");
          }
        }
        const tail = (buffer + decoder.decode()).trim();
        if (tail) this.handleStdoutLine(tail);
      } catch {
        // stream closed
      } finally {
        if (this.stdoutReader === reader) this.stdoutReader = null;
        try {
          reader.releaseLock();
        } catch {
          // ignore
        }
      }
    })();
  }

  private startStderrPump(proc: ReturnType<typeof Bun.spawn>): void {
    const stderr = proc.stderr;
    if (!stderr || typeof stderr === "number") return;
    const reader = stderr.getReader();
    this.stderrReader = reader;
    const decoder = new TextDecoder("utf-8");

    void (async () => {
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          this.stderrTail += decoder.decode(value, { stream: true });
          if (this.stderrTail.length > MAX_STDERR_TAIL) {
            this.stderrTail = this.stderrTail.slice(-MAX_STDERR_TAIL);
          }
        }
      } catch {
        // ignore
      } finally {
        if (this.stderrReader === reader) this.stderrReader = null;
        try {
          reader.releaseLock();
        } catch {
          // ignore
        }
      }
    })();
  }

  private handleStdoutLine(line: string): void {
    let msg: unknown;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    if (!isRecord(msg) || typeof msg.id !== "number") return;
    const entry = this.pending.get(msg.id);
    if (!entry) return;
    if (isRecord(msg.error)) {
      const errMsg = typeof msg.error.message === "string" ? msg.error.message : "MCP error";
      entry.reject(new Error(errMsg));
      return;
    }
    entry.resolve(msg.result);
  }

  private failAllPending(err: Error): void {
    for (const entry of Array.from(this.pending.values())) {
      entry.reject(err);
    }
    this.pending.clear();
  }

  private parseToolsList(raw: unknown): DownstreamDiscoveredTool[] {
    if (!isRecord(raw) || !Array.isArray(raw.tools)) return [];
    const tools: DownstreamDiscoveredTool[] = [];
    for (const item of raw.tools) {
      if (!isRecord(item) || typeof item.name !== "string" || !item.name.trim()) continue;
      const schema = isRecord(item.inputSchema)
        ? item.inputSchema
        : { type: "object", properties: {} };
      const annotations = isRecord(item.annotations)
        ? {
            ...(typeof item.annotations.readOnlyHint === "boolean"
              ? { readOnlyHint: item.annotations.readOnlyHint }
              : {}),
            ...(typeof item.annotations.destructiveHint === "boolean"
              ? { destructiveHint: item.annotations.destructiveHint }
              : {}),
            ...(typeof item.annotations.idempotentHint === "boolean"
              ? { idempotentHint: item.annotations.idempotentHint }
              : {}),
            ...(typeof item.annotations.openWorldHint === "boolean"
              ? { openWorldHint: item.annotations.openWorldHint }
              : {}),
          }
        : undefined;
      tools.push({
        rawName: item.name.trim(),
        title: typeof item.title === "string" ? item.title : undefined,
        description: typeof item.description === "string" ? item.description : "",
        inputJsonSchema: schema,
        annotations,
      });
    }
    return tools;
  }
}
