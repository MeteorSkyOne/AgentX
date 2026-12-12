import type { TerminalFrame, TerminalSessionSummary } from "../schema.ts";

const MAX_DISPLAY_CHARS = 200_000;
const MAX_CSI_CARRY_CHARS = 256;
const MAX_STRING_ESC_CARRY_CHARS = 4_096;

interface CachedTerminalBuffer {
  lastSeq: number;
  decoder: TextDecoder;
  ansiCarry: string;
  text: string;
}

let activeCacheToken: string | null = null;
const terminalBuffers = new Map<string, CachedTerminalBuffer>();
const terminalInputQueues = new Map<string, Promise<void>>();

export function syncTerminalAuthScope(token: string | null | undefined): void {
  const normalized = token ?? null;
  if (normalized === activeCacheToken) return;
  activeCacheToken = normalized;
  terminalBuffers.clear();
  terminalInputQueues.clear();
}

function bufferKey(token: string | null | undefined, sessionId: string): string {
  return `${token ?? ""}\0${sessionId}`;
}

export function getCachedTerminalText(
  token: string | null | undefined,
  sessionId: string,
): { text: string; lastSeq: number } {
  const entry = terminalBuffers.get(bufferKey(token, sessionId));
  return entry ? { text: entry.text, lastSeq: entry.lastSeq } : { text: "", lastSeq: 0 };
}

export function clearCachedTerminalSession(
  token: string | null | undefined,
  sessionId: string,
): void {
  const key = bufferKey(token, sessionId);
  terminalBuffers.delete(key);
}

export function enqueueTerminalInput<T>(
  token: string | null | undefined,
  sessionId: string,
  send: () => Promise<T>,
): Promise<T> {
  const key = bufferKey(token, sessionId);
  const prev = terminalInputQueues.get(key) ?? Promise.resolve();
  const result = prev.then(send);
  const tail = result.then(
    () => {},
    () => {},
  );
  terminalInputQueues.set(key, tail);
  return result.finally(() => {
    if (terminalInputQueues.get(key) === tail) {
      terminalInputQueues.delete(key);
    }
  });
}

/**
 * Stateful ANSI escape-sequence stripper that preserves incomplete sequences
 * across chunk boundaries (e.g. `"\x1b["` + `"31mHELLO\x1b[0m"` -> `"HELLO"`).
 */
export function stripAnsiStreaming(chunk: string, carry = ""): { text: string; carry: string } {
  const input = carry ? carry + chunk : chunk;
  let out = "";
  let i = 0;

  while (i < input.length) {
    const code = input.charCodeAt(i);
    if (code === 0x0d) {
      // Strip CR so CRLF -> LF and bare CR -> "" identically across frame splits.
      i += 1;
      continue;
    }
    if (code !== 0x1b) {
      out += input[i] ?? "";
      i += 1;
      continue;
    }

    // Incomplete trailing ESC at end of chunk.
    if (i + 1 >= input.length) {
      return { text: out, carry: input.slice(i) };
    }

    const next = input.charCodeAt(i + 1);

    // CSI: ESC [ [0-?]* [ -/]* [@-~]
    if (next === 0x5b) {
      let j = i + 2;
      while (j < input.length && input.charCodeAt(j) >= 0x30 && input.charCodeAt(j) <= 0x3f) {
        j += 1;
      }
      while (j < input.length && input.charCodeAt(j) >= 0x20 && input.charCodeAt(j) <= 0x2f) {
        j += 1;
      }
      if (j >= input.length) {
        if (input.length - i <= MAX_CSI_CARRY_CHARS) {
          return { text: out, carry: input.slice(i) };
        }
        i += 2;
        continue;
      }
      const fin = input.charCodeAt(j);
      if (fin >= 0x40 && fin <= 0x7e) {
        i = j + 1;
        continue;
      }
      i += 2;
      continue;
    }

    // OSC (ESC ]) or DCS/SOS/PM/APC (ESC P / X / ^ / _)
    if (next === 0x5d || next === 0x50 || next === 0x58 || next === 0x5e || next === 0x5f) {
      const allowBel = next === 0x5d;
      let j = i + 2;
      let terminated = false;
      while (j < input.length) {
        const ch = input.charCodeAt(j);
        if (allowBel && ch === 0x07) {
          j += 1;
          terminated = true;
          break;
        }
        if (ch === 0x1b) {
          if (j + 1 >= input.length) {
            if (input.length - i <= MAX_STRING_ESC_CARRY_CHARS) {
              return { text: out, carry: input.slice(i) };
            }
            break;
          }
          if (input.charCodeAt(j + 1) === 0x5c) {
            j += 2;
            terminated = true;
            break;
          }
        }
        j += 1;
      }
      if (terminated) {
        i = j;
        continue;
      }
      if (input.length - i <= MAX_STRING_ESC_CARRY_CHARS) {
        return { text: out, carry: input.slice(i) };
      }
      i += 2;
      continue;
    }

    // 3-byte charset designation: ESC ( / ) / * / + <final>
    if (next === 0x28 || next === 0x29 || next === 0x2a || next === 0x2b) {
      if (i + 2 >= input.length) {
        return { text: out, carry: input.slice(i) };
      }
      i += 3;
      continue;
    }

    // 2-byte escape sequence (e.g., ESC =, ESC >, ESC c, ESC M)
    i += 2;
  }

  return { text: out, carry: "" };
}

export function stripAnsiForDisplay(raw: string): string {
  return stripAnsiStreaming(raw, "").text;
}

function decodeBase64ToBytes(b64: string): Uint8Array {
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

function ensureBuffer(token: string | null | undefined, sessionId: string): CachedTerminalBuffer {
  const key = bufferKey(token, sessionId);
  let entry = terminalBuffers.get(key);
  if (!entry) {
    entry = {
      lastSeq: 0,
      decoder: new TextDecoder("utf-8", { fatal: false }),
      ansiCarry: "",
      text: "",
    };
    terminalBuffers.set(key, entry);
  }
  return entry;
}

export interface ConnectTerminalStreamOptions {
  baseUrl: string;
  token: string;
  workspaceId: string;
  sessionId: string;
  cols?: number;
  rows?: number;
  signal: AbortSignal;
  onReady: (session: TerminalSessionSummary, historyTruncated: boolean, text: string) => void;
  onText: (text: string) => void;
  onResized: (cols: number, rows: number) => void;
  onExit: (exitCode: number | null, error?: string) => void;
  onConnectionState: (state: "connecting" | "connected" | "reconnecting" | "closed") => void;
  onFatalError: (message: string) => void;
}

export async function runTerminalStreamLoop(options: ConnectTerminalStreamOptions): Promise<void> {
  let attempt = 0;
  let exited = false;

  while (!options.signal.aborted && !exited) {
    const buf = ensureBuffer(options.token, options.sessionId);
    options.onConnectionState(attempt === 0 ? "connecting" : "reconnecting");

    const params = new URLSearchParams();
    if (buf.lastSeq > 0) params.set("afterSeq", String(buf.lastSeq));
    if (attempt === 0 && options.cols && options.rows) {
      params.set("cols", String(options.cols));
      params.set("rows", String(options.rows));
    }

    const url = `${options.baseUrl}/workspaces/${encodeURIComponent(options.workspaceId)}/sessions/${encodeURIComponent(options.sessionId)}/stream?${params.toString()}`;

    try {
      const res = await fetch(url, {
        headers: { authorization: `Bearer ${options.token}` },
        signal: options.signal,
      });

      if (!res.ok) {
        if (res.status === 401 || res.status === 403 || res.status === 404 || res.status === 409) {
          options.onConnectionState("closed");
          options.onFatalError(`Terminal stream unavailable (${res.status})`);
          return;
        }
        throw new Error(`HTTP ${res.status}`);
      }

      if (!res.body) throw new Error("Empty stream body");

      attempt = 0;
      options.onConnectionState("connected");

      const reader = res.body.getReader();
      const sseDec = new TextDecoder("utf-8");
      let pending = "";

      try {
        while (!options.signal.aborted) {
          const { done, value } = await reader.read();
          if (done) break;
          pending += sseDec.decode(value, { stream: true });
          while (true) {
            const sep = pending.indexOf("\n\n");
            if (sep < 0) break;
            const block = pending.slice(0, sep);
            pending = pending.slice(sep + 2);
            for (const line of block.split("\n")) {
              if (!line.startsWith("data:")) continue;
              const raw = line.slice(5).trim();
              if (!raw) continue;
              const frame = JSON.parse(raw) as TerminalFrame;
              if (frame.type === "ready") {
                if (frame.historyTruncated && buf.lastSeq > 0) {
                  buf.text = "";
                  buf.decoder = new TextDecoder("utf-8", { fatal: false });
                  buf.ansiCarry = "";
                  buf.lastSeq = 0;
                }
                options.onReady(frame.session, frame.historyTruncated, buf.text);
              } else if (frame.type === "output") {
                if (frame.seq <= buf.lastSeq) continue;
                buf.lastSeq = frame.seq;
                const decoded = buf.decoder.decode(decodeBase64ToBytes(frame.data), {
                  stream: true,
                });
                const stripped = stripAnsiStreaming(decoded, buf.ansiCarry);
                buf.ansiCarry = stripped.carry;
                if (stripped.text) {
                  buf.text += stripped.text;
                  if (buf.text.length > MAX_DISPLAY_CHARS) {
                    buf.text = buf.text.slice(buf.text.length - MAX_DISPLAY_CHARS);
                  }
                  options.onText(buf.text);
                }
              } else if (frame.type === "resized") {
                options.onResized(frame.cols, frame.rows);
              } else if (frame.type === "exit") {
                exited = true;
                options.onConnectionState("closed");
                options.onExit(frame.exitCode, frame.error);
              }
            }
          }
        }
      } finally {
        try {
          reader.releaseLock();
        } catch {
          // ignore
        }
      }
    } catch {
      if (options.signal.aborted || exited) break;
    }

    if (options.signal.aborted || exited) break;
    attempt += 1;
    const delayMs = Math.min(1_500, 200 * 2 ** Math.min(attempt - 1, 3));
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, delayMs);
      const onAbort = () => {
        clearTimeout(timer);
        resolve();
      };
      options.signal.addEventListener("abort", onAbort, { once: true });
    });
  }

  if (!exited) {
    options.onConnectionState("closed");
  }
}
