import type { Disposer } from "@agentx/plugin-sdk";
import type { UiSlotId } from "@agentx/protocol";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Component, type ErrorInfo, type ReactNode, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { useLayoutStore } from "../stores/layoutStore.ts";
import { useSlotStore } from "../stores/slotStore.ts";
import type { UiSlotEntry } from "../stores/slotTypes.ts";
import {
  subscribeWebKernelEvent,
  subscribeWebSessionReset,
  type WebKernelEvent,
} from "../stores/webEventHub.ts";
import { Button } from "../ui/button.tsx";
import { AppShell } from "./AppShell.tsx";
import { AuthGate } from "./AuthGate.tsx";

export interface WebPluginHost {
  registerSlot(slotId: UiSlotId, entry: UiSlotEntry): Disposer;
  onEvent?(listener: (event: WebKernelEvent) => void): Disposer;
  onSessionReset?(listener: () => void): Disposer;
}

export type WebPluginRegistrar = (host: WebPluginHost) => Disposer;

interface ErrorBoundaryState {
  error: Error | null;
}

export class AppErrorBoundary extends Component<{ children: ReactNode }, ErrorBoundaryState> {
  override state: ErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { error };
  }

  override componentDidCatch(_error: Error, _info: ErrorInfo): void {
    // Error is captured in boundary state for fallback UI
  }

  override render() {
    if (this.state.error) {
      return (
        <main className="flex min-h-dvh w-screen items-center justify-center bg-background p-6 text-foreground">
          <div className="max-w-md space-y-3 rounded-2xl border-2 border-border bg-card p-6 shadow-chunk-lg">
            <h2 className="font-display text-lg font-bold">Something went wrong</h2>
            <p className="text-sm text-muted-foreground">{this.state.error.message}</p>
            <Button
              type="button"
              onClick={() => {
                this.setState({ error: null });
                if (typeof window !== "undefined") {
                  window.location.reload();
                }
              }}
            >
              Reload
            </Button>
          </div>
        </main>
      );
    }
    return this.props.children;
  }
}

export function AgentXApp({ webPlugins = [] }: { webPlugins?: WebPluginRegistrar[] }) {
  const theme = useLayoutStore((s) => s.theme);

  useEffect(() => {
    if (typeof document !== "undefined") {
      document.documentElement.classList.toggle("dark", theme === "dark");
      document.documentElement.style.colorScheme = theme;
    }
  }, [theme]);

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
    <AppErrorBoundary>
      <AuthGate>
        <AppShell />
      </AuthGate>
    </AppErrorBoundary>
  );
}

export function mountAgentXApp(
  element: HTMLElement,
  webPlugins: WebPluginRegistrar[] = [],
): () => void {
  const queryClient = new QueryClient();
  const root = createRoot(element);
  root.render(
    <QueryClientProvider client={queryClient}>
      <AgentXApp webPlugins={webPlugins} />
    </QueryClientProvider>,
  );
  return () => {
    root.unmount();
    queryClient.clear();
  };
}
