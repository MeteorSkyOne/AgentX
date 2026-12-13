import type { Disposer } from "@agentx/plugin-sdk";
import type { UiSlotId } from "@agentx/protocol";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { type ComponentType, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { useSlotStore } from "../stores/slotStore.ts";
import {
  subscribeWebKernelEvent,
  subscribeWebSessionReset,
  type WebKernelEvent,
} from "../stores/webEventHub.ts";
import { AppShell } from "./AppShell.tsx";
import { AuthGate } from "./AuthGate.tsx";

export interface WebPluginHost {
  registerSlot(
    slotId: UiSlotId,
    entry: {
      id: string;
      pluginId: string;
      label: string;
      order?: number;
      component: ComponentType<Record<string, unknown>>;
    },
  ): Disposer;
  onEvent?(listener: (event: WebKernelEvent) => void): Disposer;
  onSessionReset?(listener: () => void): Disposer;
}

export type WebPluginRegistrar = (host: WebPluginHost) => Disposer;

export function AgentXApp({ webPlugins = [] }: { webPlugins?: WebPluginRegistrar[] }) {
  useEffect(() => {
    const host: WebPluginHost = {
      registerSlot: (slotId, entry) => useSlotStore.getState().register(slotId, entry),
      onEvent: (listener) => subscribeWebKernelEvent(listener),
      onSessionReset: (listener) => subscribeWebSessionReset(listener),
    };
    const disposers = webPlugins.map((register) => register(host));
    return () => {
      for (const dispose of disposers) {
        void dispose();
      }
    };
  }, [webPlugins]);

  return (
    <AuthGate>
      <AppShell />
    </AuthGate>
  );
}

export function mountAgentXApp(element: HTMLElement, webPlugins: WebPluginRegistrar[] = []): void {
  const queryClient = new QueryClient();
  createRoot(element).render(
    <QueryClientProvider client={queryClient}>
      <AgentXApp webPlugins={webPlugins} />
    </QueryClientProvider>,
  );
}
