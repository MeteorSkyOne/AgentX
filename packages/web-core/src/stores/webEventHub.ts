import type { Disposer } from "@agentx/plugin-sdk";
import type { ConversationType } from "@agentx/protocol";
import {
  useSlotStore,
  type WorkspaceBrowserComponent,
  type WorkspaceBrowserProps,
  type WorkspaceFileFetcher,
} from "./slotStore.ts";

export type { WorkspaceBrowserComponent, WorkspaceBrowserProps, WorkspaceFileFetcher };

export function registerWorkspaceFileFetcher(fetcher: WorkspaceFileFetcher): Disposer {
  return useSlotStore.getState().registerWorkspaceFileFetcher(fetcher);
}

export function getWorkspaceFileFetcher(): WorkspaceFileFetcher | null {
  return useSlotStore.getState().workspaceFileFetcher;
}

export function registerWorkspaceBrowser(component: WorkspaceBrowserComponent): Disposer {
  return useSlotStore.getState().registerWorkspaceBrowser(component);
}

export interface WebKernelEvent {
  type: string;
  orgId?: string;
  conversationType?: ConversationType;
  conversationId?: string;
  payload: unknown;
}

export interface WebActionPayloads {
  "workspace:openPath": {
    workspaceId: string;
    path: string;
    line?: number;
    column?: number;
  };
  "workspace:openDiff": {
    workspaceId: string;
    path: string;
    scope?: string;
  };
  "terminal:open": {
    workspaceId: string;
    command?: string;
    title?: string;
  };
  "composer:insertText": {
    text: string;
    focus?: boolean;
  };
  "composer:quoteMessage": {
    messageId: string;
    author: string;
    excerpt: string;
  };
  "rightPanel:open": {
    panelId: string;
    props?: Record<string, unknown>;
  };
  "bottomDock:open": {
    dockId: string;
  };
  "commandPalette:toggle": {
    open?: boolean;
  };
}

export type WebActionType = keyof WebActionPayloads;
export type WebActionListener<K extends WebActionType = WebActionType> = (
  payload: WebActionPayloads[K],
) => void | Promise<void>;

type WebKernelEventListener = (event: WebKernelEvent) => void | Promise<void>;
type WebSessionResetListener = () => void | Promise<void>;
type AnyActionListener = (payload: unknown) => void | Promise<void>;

const eventListeners = new Set<WebKernelEventListener>();
const sessionResetListeners = new Set<WebSessionResetListener>();
const actionListeners = new Map<WebActionType, Set<AnyActionListener>>();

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

export function subscribeWebAction<K extends WebActionType>(
  type: K,
  listener: WebActionListener<K>,
): Disposer {
  let set = actionListeners.get(type);
  if (!set) {
    set = new Set();
    actionListeners.set(type, set);
  }
  const wrapped = listener as AnyActionListener;
  set.add(wrapped);
  let active = true;
  return () => {
    if (!active) return;
    active = false;
    const current = actionListeners.get(type);
    if (!current) return;
    current.delete(wrapped);
    if (current.size === 0) {
      actionListeners.delete(type);
    }
  };
}

export function emitWebAction<K extends WebActionType>(
  type: K,
  payload: WebActionPayloads[K],
): void {
  const listeners = actionListeners.get(type);
  if (!listeners) return;
  for (const listener of Array.from(listeners)) {
    try {
      void Promise.resolve(listener(payload)).catch(() => {});
    } catch {
      // Isolate action listener errors
    }
  }
}

export function getWebActionListenerCount(): number {
  let actions = 0;
  for (const set of actionListeners.values()) {
    actions += set.size;
  }
  return actions;
}

export function getWebEventHubListenerCount(): {
  events: number;
  sessionResets: number;
} {
  return {
    events: eventListeners.size,
    sessionResets: sessionResetListeners.size,
  };
}

export const webEventHub = {
  emitWebKernelEvent,
  subscribeWebKernelEvent,
  emitWebSessionReset,
  subscribeWebSessionReset,
  emitWebAction,
  subscribeWebAction,
  getWebEventHubListenerCount,
  getWebActionListenerCount,
  registerWorkspaceFileFetcher,
  getWorkspaceFileFetcher,
  registerWorkspaceBrowser,
};
