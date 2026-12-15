import type { TerminalFrame, TerminalSessionSummary, TerminalWsClientFrame } from "../schema.ts";

export type TerminalConnState = "connecting" | "connected" | "reconnecting" | "closed";

export function base64ToBytes(b64: string): Uint8Array {
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

export function buildTerminalWsUrl(
  sessionId: string,
  workspaceId: string,
  token: string,
  options: { afterSeq?: number; cols?: number; rows?: number } = {},
): string {
  const loc = typeof window !== "undefined" ? window.location : null;
  const proto = loc?.protocol === "https:" ? "wss:" : "ws:";
  const host = loc?.host || "127.0.0.1";
  const params = new URLSearchParams({
    workspaceId,
    token,
  });
  if (options.afterSeq && options.afterSeq > 0) params.set("afterSeq", String(options.afterSeq));
  if (options.cols && options.rows) {
    params.set("cols", String(options.cols));
    params.set("rows", String(options.rows));
  }
  return `${proto}//${host}/api/plugins/terminal/sessions/${encodeURIComponent(sessionId)}?${params.toString()}`;
}

export interface ConnectTerminalWsOptions {
  sessionId: string;
  workspaceId: string;
  token: string;
  cols?: number;
  rows?: number;
  createWebSocket?: (url: string) => WebSocket;
  onReplay: (
    session: TerminalSessionSummary,
    historyTruncated: boolean,
    history: Array<{ seq: number; data: string }>,
  ) => void;
  onOutput: (seq: number, bytes: Uint8Array) => void;
  onResized: (cols: number, rows: number) => void;
  onExit: (exitCode: number | null, error?: string) => void;
  onError: (message: string) => void;
  onConnectionState: (state: TerminalConnState) => void;
}

export interface TerminalWsConnectionHandle {
  sendInput: (data: string, encoding?: "utf8" | "base64") => boolean;
  sendResize: (cols: number, rows: number) => boolean;
  sendRename: (title: string) => boolean;
  close: () => void;
}

export function connectTerminalWs(options: ConnectTerminalWsOptions): TerminalWsConnectionHandle {
  const wsFactory = options.createWebSocket ?? ((url: string) => new WebSocket(url));
  let disposed = false;
  let exited = false;
  let attempt = 0;
  let lastSeq = 0;
  let socket: WebSocket | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;

  const sendFrame = (frame: TerminalWsClientFrame): boolean => {
    if (socket?.readyState !== 1) return false;
    socket.send(JSON.stringify(frame));
    return true;
  };

  const connect = () => {
    if (disposed || exited) return;
    options.onConnectionState(attempt === 0 ? "connecting" : "reconnecting");
    const url = buildTerminalWsUrl(options.sessionId, options.workspaceId, options.token, {
      afterSeq: lastSeq,
      cols: attempt === 0 ? options.cols : undefined,
      rows: attempt === 0 ? options.rows : undefined,
    });
    const ws = wsFactory(url);
    socket = ws;

    ws.addEventListener("open", () => {
      if (disposed) return;
      attempt = 0;
      options.onConnectionState("connected");
    });

    ws.addEventListener("message", (ev) => {
      if (disposed) return;
      try {
        const frame = JSON.parse(String(ev.data)) as TerminalFrame;
        if (frame.type === "replay") {
          for (const h of frame.history) {
            lastSeq = Math.max(lastSeq, h.seq);
          }
          if (frame.history.length === 0) {
            lastSeq = Math.max(lastSeq, frame.session.latestSeq);
          }
          options.onReplay(frame.session, frame.historyTruncated, frame.history);
          if (frame.session.status === "exited") {
            exited = true;
            options.onConnectionState("closed");
          }
        } else if (frame.type === "ready") {
          options.onReplay(frame.session, frame.historyTruncated, []);
        } else if (frame.type === "output") {
          if (frame.seq <= lastSeq) return;
          lastSeq = frame.seq;
          options.onOutput(frame.seq, base64ToBytes(frame.data));
        } else if (frame.type === "resized") {
          options.onResized(frame.cols, frame.rows);
        } else if (frame.type === "exit") {
          exited = true;
          options.onConnectionState("closed");
          options.onExit(frame.exitCode, frame.error);
        } else if (frame.type === "error") {
          options.onError(frame.message);
        }
      } catch {
        options.onError("Malformed terminal frame");
      }
    });

    ws.addEventListener("close", (ev) => {
      if (disposed || exited) return;
      if (ev && typeof (ev as CloseEvent).code === "number" && (ev as CloseEvent).code === 1008) {
        options.onConnectionState("closed");
        return;
      }
      attempt += 1;
      options.onConnectionState("reconnecting");
      const delayMs = Math.min(2_000, 200 * 2 ** Math.min(attempt - 1, 3));
      retryTimer = setTimeout(connect, delayMs);
    });
  };

  connect();

  return {
    sendInput: (data, encoding = "utf8") => sendFrame({ type: "input", data, encoding }),
    sendResize: (cols, rows) => sendFrame({ type: "resize", cols, rows }),
    sendRename: (title) => sendFrame({ type: "rename", title }),
    close: () => {
      disposed = true;
      if (retryTimer !== null) clearTimeout(retryTimer);
      try {
        socket?.close();
      } catch {
        // ignore
      }
      socket = null;
    },
  };
}
