import type { Disposer } from "@agentx/plugin-sdk";
import type { ConversationType } from "@agentx/protocol";

export interface WebKernelEvent {
  type: string;
  orgId?: string;
  conversationType?: ConversationType;
  conversationId?: string;
  payload: unknown;
}

type WebKernelEventListener = (event: WebKernelEvent) => void | Promise<void>;
type WebSessionResetListener = () => void | Promise<void>;

const eventListeners = new Set<WebKernelEventListener>();
const sessionResetListeners = new Set<WebSessionResetListener>();

export function subscribeWebKernelEvent(listener: WebKernelEventListener): Disposer {
  eventListeners.add(listener);
  let active = true;
  return () => {
    if (!active) return;
    active = false;
    eventListeners.delete(listener);
  };
}

export function emitWebKernelEvent(event: WebKernelEvent): void {
  for (const listener of Array.from(eventListeners)) {
    try {
      void Promise.resolve(listener(event)).catch(() => {});
    } catch {
      // Isolate plugin event listener errors so host & sibling listeners continue cleanly
    }
  }
}

export function subscribeWebSessionReset(listener: WebSessionResetListener): Disposer {
  sessionResetListeners.add(listener);
  let active = true;
  return () => {
    if (!active) return;
    active = false;
    sessionResetListeners.delete(listener);
  };
}

export function emitWebSessionReset(): void {
  for (const listener of Array.from(sessionResetListeners)) {
    try {
      void Promise.resolve(listener()).catch(() => {});
    } catch {
      // Isolate plugin session reset errors
    }
  }
}

export function getWebEventHubListenerCount(): { events: number; sessionResets: number } {
  return {
    events: eventListeners.size,
    sessionResets: sessionResetListeners.size,
  };
}
