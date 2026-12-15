export type WsConnectionStatus = "connecting" | "connected" | "reconnecting" | "disconnected";

export function buildKernelWsUrl(token: string, origin?: string): string {
  const windowOrigin =
    typeof window !== "undefined" && window.location?.origin && window.location.origin !== "null"
      ? window.location.origin
      : "http://localhost";
  const base = origin ?? windowOrigin;
  const parsed = new URL(base);
  const proto = parsed.protocol === "https:" ? "wss:" : "ws:";
  return `${proto}//${parsed.host}/api/ws?token=${encodeURIComponent(token)}`;
}

export function computeReconnectDelayMs(attempt: number, baseMs = 250, maxMs = 3_000): number {
  const safeAttempt = Math.max(0, attempt);
  return Math.min(baseMs * 2 ** safeAttempt, maxMs);
}
