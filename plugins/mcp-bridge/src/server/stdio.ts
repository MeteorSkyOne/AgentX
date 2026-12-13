import { JSONRPC_PARSE_ERROR, type McpCallScope, type McpProtocolServer } from "./protocol.ts";

export const MAX_STDIO_LINE_BYTES = 16 * 1024 * 1024;

export interface ServeMcpStdioOptions {
  scope?: McpCallScope;
  /** Optional dynamic scope resolver invoked per incoming request (e.g. live policy reload). */
  resolveScope?: () => McpCallScope;
  signal?: AbortSignal;
  drainTimeoutMs?: number;
}

/**
 * Serves NDJSON MCP JSON-RPC 2.0 over arbitrary readable/writable streams (e.g. process stdin/stdout).
 * Dispatches requests concurrently so `notifications/cancelled` can abort in-flight `tools/call`
 * requests in real time, while serializing stdout writes cleanly.
 */
export async function serveMcpStdio(
  server: McpProtocolServer,
  input: ReadableStream<Uint8Array>,
  writeLine: (line: string, signal?: AbortSignal) => void | Promise<void>,
  options: ServeMcpStdioOptions = {},
): Promise<void> {
  const sessionId = options.scope?.sessionId ?? `stdio:${crypto.randomUUID()}`;
  const drainTimeoutMs = options.drainTimeoutMs ?? 2_000;
  const reader = input.getReader();
  const decoder = new TextDecoder("utf-8");
  const writeController = new AbortController();

  let writeChain: Promise<void> = Promise.resolve();
  const enqueueWrite = (payload: unknown): Promise<void> => {
    if (writeController.signal.aborted) return Promise.resolve();
    const serialized = `${JSON.stringify(payload)}\n`;
    writeChain = writeChain
      .catch(() => undefined)
      .then(async () => {
        if (writeController.signal.aborted) return;
        try {
          await writeLine(serialized, writeController.signal);
        } catch {
          // Transport write failure (e.g. EPIPE) -> abort remaining writes & close reader
          writeController.abort();
          server.cancelSession(sessionId, "Stdio write failed");
          void reader.cancel().catch(() => undefined);
        }
      });
    return writeChain;
  };

  const pendingTasks = new Set<Promise<void>>();
  const dispatchLine = (rawLine: string) => {
    const task = (async () => {
      const resolved = options.resolveScope ? options.resolveScope() : (options.scope ?? {});
      const resp = await server.handleRawJson(rawLine, {
        ...resolved,
        sessionId: resolved.sessionId ?? sessionId,
        signal: options.signal ?? resolved.signal,
      });
      if (resp !== null) {
        await enqueueWrite(resp);
      }
    })().finally(() => {
      pendingTasks.delete(task);
    });
    pendingTasks.add(task);
  };

  const onAbort = () => {
    writeController.abort();
    server.cancelSession(sessionId, "Stdio transport closed");
    void reader.cancel().catch(() => undefined);
  };
  if (options.signal) {
    if (options.signal.aborted) {
      onAbort();
    } else {
      options.signal.addEventListener("abort", onAbort, { once: true });
    }
  }

  let buffer = "";
  let droppingOversized = false;

  try {
    while (!options.signal?.aborted && !writeController.signal.aborted) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      while (true) {
        const nl = buffer.indexOf("\n");
        if (nl === -1) {
          if (Buffer.byteLength(buffer, "utf8") > MAX_STDIO_LINE_BYTES) {
            buffer = "";
            if (!droppingOversized) {
              droppingOversized = true;
              void enqueueWrite({
                jsonrpc: "2.0",
                id: null,
                error: { code: JSONRPC_PARSE_ERROR, message: "Message exceeds max line size" },
              });
            }
          }
          break;
        }
        const raw = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 1);
        if (droppingOversized) {
          droppingOversized = false;
          continue;
        }
        const trimmed = raw.trim();
        if (!trimmed) continue;
        if (Buffer.byteLength(trimmed, "utf8") > MAX_STDIO_LINE_BYTES) {
          void enqueueWrite({
            jsonrpc: "2.0",
            id: null,
            error: { code: JSONRPC_PARSE_ERROR, message: "Message exceeds max line size" },
          });
          continue;
        }
        dispatchLine(trimmed);
      }
    }

    const tail = (buffer + decoder.decode()).trim();
    if (!options.signal?.aborted && !writeController.signal.aborted && !droppingOversized && tail) {
      if (Buffer.byteLength(tail, "utf8") > MAX_STDIO_LINE_BYTES) {
        void enqueueWrite({
          jsonrpc: "2.0",
          id: null,
          error: { code: JSONRPC_PARSE_ERROR, message: "Message exceeds max line size" },
        });
      } else {
        dispatchLine(tail);
      }
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // ignore
    }
    if (options.signal?.aborted) {
      writeController.abort();
      server.cancelSession(sessionId, "Stdio transport closed");
    }
    const waiters: Promise<unknown>[] = [...Array.from(pendingTasks), writeChain];
    if (waiters.length > 0 && !writeController.signal.aborted) {
      let drainTimer: ReturnType<typeof setTimeout> | undefined;
      let onDrainAbort: (() => void) | undefined;
      try {
        await Promise.race([
          Promise.allSettled(waiters),
          new Promise<void>((resolve) => {
            if (writeController.signal.aborted) {
              resolve();
              return;
            }
            onDrainAbort = () => resolve();
            writeController.signal.addEventListener("abort", onDrainAbort, { once: true });
            drainTimer = setTimeout(() => {
              writeController.abort();
              server.cancelSession(sessionId, "Stdio drain timed out");
              resolve();
            }, drainTimeoutMs);
          }),
        ]);
      } finally {
        if (drainTimer !== undefined) clearTimeout(drainTimer);
        if (onDrainAbort) {
          writeController.signal.removeEventListener("abort", onDrainAbort);
        }
      }
    }
    options.signal?.removeEventListener("abort", onAbort);
  }
}
