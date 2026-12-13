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
  writeLine: (line: string) => void | Promise<void>,
  options: ServeMcpStdioOptions = {},
): Promise<void> {
  const sessionId = options.scope?.sessionId ?? `stdio:${crypto.randomUUID()}`;
  const drainTimeoutMs = options.drainTimeoutMs ?? 2_000;
  const reader = input.getReader();
  const decoder = new TextDecoder("utf-8");

  let writeChain: Promise<void> = Promise.resolve();
  const enqueueWrite = (payload: unknown): Promise<void> => {
    const serialized = `${JSON.stringify(payload)}\n`;
    writeChain = writeChain
      .catch(() => undefined)
      .then(() => Promise.resolve(writeLine(serialized)))
      .catch(() => undefined);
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
    while (!options.signal?.aborted) {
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
    if (!options.signal?.aborted && !droppingOversized && tail) {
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
    options.signal?.removeEventListener("abort", onAbort);
    try {
      reader.releaseLock();
    } catch {
      // ignore
    }
    if (options.signal?.aborted) {
      server.cancelSession(sessionId, "Stdio transport closed");
    }
    if (pendingTasks.size > 0) {
      let drainTimer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          Promise.allSettled(Array.from(pendingTasks)),
          new Promise<void>((r) => {
            drainTimer = setTimeout(r, drainTimeoutMs);
          }),
        ]);
      } finally {
        if (drainTimer !== undefined) clearTimeout(drainTimer);
      }
    }
    await writeChain;
  }
}
