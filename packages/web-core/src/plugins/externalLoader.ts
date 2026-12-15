import type { Disposer } from "@agentx/plugin-sdk";
import type { PluginLifecycleState } from "@agentx/protocol";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import * as React from "react";
import { useEffect } from "react";
import type { AgentAvatar } from "../components/AgentAvatar.tsx";
import type { WebPluginHost, WebPluginRegistrar } from "../components/RootApp.tsx";
import { useSlotStore } from "../stores/slotStore.ts";
import {
  subscribeWebKernelEvent,
  subscribeWebSessionReset,
  webEventHub,
} from "../stores/webEventHub.ts";
import type * as uiPrimitives from "../ui/index.ts";

export interface ExternalWebPluginDescriptor {
  id: string;
  version: string;
  instanceId?: string;
  activationEpoch?: number;
  state: PluginLifecycleState;
  enabled: boolean;
  hasWebEntry: boolean;
  webEntryUrl?: string;
}

export type AgentXSharedUi = typeof uiPrimitives & {
  AgentAvatar: typeof AgentAvatar;
};

export interface AgentXSharedRuntime {
  React: typeof React;
  useQuery: typeof useQuery;
  useMutation: typeof useMutation;
  useQueryClient: typeof useQueryClient;
  useSlotStore: typeof useSlotStore;
  ui?: AgentXSharedUi;
  webEventHub: typeof webEventHub;
}

declare global {
  interface Window {
    __AGENTX_SHARED__?: AgentXSharedRuntime;
  }
}

let cachedSharedUi: AgentXSharedUi | undefined;

export function registerAgentXSharedUi(ui: AgentXSharedUi): void {
  cachedSharedUi = ui;
  if (typeof window !== "undefined" && window.__AGENTX_SHARED__) {
    window.__AGENTX_SHARED__.ui = ui;
  }
}

export function ensureAgentXSharedRuntime(): void {
  if (typeof window === "undefined") return;
  if (!window.__AGENTX_SHARED__) {
    window.__AGENTX_SHARED__ = {
      React,
      useQuery,
      useMutation,
      useQueryClient,
      useSlotStore,
      webEventHub,
      ...(cachedSharedUi ? { ui: cachedSharedUi } : {}),
    };
  } else {
    window.__AGENTX_SHARED__.webEventHub ??= webEventHub;
    if (cachedSharedUi && !window.__AGENTX_SHARED__.ui) {
      window.__AGENTX_SHARED__.ui = cachedSharedUi;
    }
  }
}

export async function ensureAgentXSharedRuntimeReady(): Promise<void> {
  if (typeof window === "undefined") return;
  if (!cachedSharedUi) {
    const [uiMod, avatarMod] = await Promise.all([
      import("../ui/index.ts"),
      import("../components/AgentAvatar.tsx"),
    ]);
    cachedSharedUi = {
      ...uiMod,
      AgentAvatar: avatarMod.AgentAvatar,
    };
  }
  ensureAgentXSharedRuntime();
}

export type ExternalModuleImporter = (
  code: string,
  sourceUrl: string,
) => Promise<{ setupWeb?: WebPluginRegistrar; default?: WebPluginRegistrar }>;

async function defaultBlobImporter(
  code: string,
  sourceUrl: string,
): Promise<{ setupWeb?: WebPluginRegistrar; default?: WebPluginRegistrar }> {
  const blob = new Blob([`${code}\n//# sourceURL=${sourceUrl}\n`], {
    type: "text/javascript",
  });
  const blobUrl = URL.createObjectURL(blob);
  try {
    return (await import(/* @vite-ignore */ blobUrl)) as {
      setupWeb?: WebPluginRegistrar;
      default?: WebPluginRegistrar;
    };
  } finally {
    URL.revokeObjectURL(blobUrl);
  }
}

export type ExternalFetcher = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

export interface ExternalPluginLoaderDeps {
  fetcher?: ExternalFetcher;
  importer?: ExternalModuleImporter;
  createHost?: (pluginId: string) => { host: WebPluginHost; cleanup: () => void };
}

function defaultCreateScopedHost(pluginId: string): { host: WebPluginHost; cleanup: () => void } {
  let disposed = false;
  const ownedDisposers: Disposer[] = [];
  const noop: Disposer = () => {};
  const host: WebPluginHost = {
    registerSlot: (slotId, entry) => {
      if (disposed) return noop;
      const dispose = useSlotStore.getState().register(slotId, { ...entry, pluginId });
      ownedDisposers.push(dispose);
      return dispose;
    },
    onEvent: (listener) => {
      if (disposed) return noop;
      const dispose = subscribeWebKernelEvent(listener);
      ownedDisposers.push(dispose);
      return dispose;
    },
    onSessionReset: (listener) => {
      if (disposed) return noop;
      const dispose = subscribeWebSessionReset(listener);
      ownedDisposers.push(dispose);
      return dispose;
    },
  };
  return {
    host,
    cleanup: () => {
      if (disposed) return;
      disposed = true;
      while (ownedDisposers.length > 0) {
        const d = ownedDisposers.pop();
        try {
          void d?.();
        } catch {
          // isolate disposer errors
        }
      }
      useSlotStore.getState().unregisterPlugin(pluginId);
    },
  };
}

/**
 * Loads active external plugin ESM frontend bundles from `/api/plugins/:id/web/entry.js`,
 * mounts their UI slots through a scoped WebPluginHost, and unwinds them cleanly on
 * plugin disable, failure, reload, or user sign-out.
 */
export class ExternalPluginWebLoader {
  private readonly fetcher: ExternalFetcher;
  private readonly importer: ExternalModuleImporter;
  private readonly createHost: (pluginId: string) => { host: WebPluginHost; cleanup: () => void };
  private readonly loaded = new Map<string, { signature: string; dispose: () => void }>();
  private readonly loading = new Map<string, { signature: string; seq: number }>();
  private readonly desired = new Map<string, { signature: string; url: string }>();
  private readonly seqByPlugin = new Map<string, number>();
  private generation = 0;

  constructor(deps: ExternalPluginLoaderDeps = {}) {
    this.fetcher = deps.fetcher ?? ((input, init) => fetch(input, init));
    this.importer = deps.importer ?? defaultBlobImporter;
    this.createHost = deps.createHost ?? defaultCreateScopedHost;
  }

  async sync(
    plugins: readonly ExternalWebPluginDescriptor[] | undefined,
    token: string | null,
  ): Promise<void> {
    if (!token) {
      this.reset();
      return;
    }
    await ensureAgentXSharedRuntimeReady();

    const nextDesired = new Map<string, { signature: string; url: string }>();
    for (const p of plugins ?? []) {
      if (p.hasWebEntry && p.webEntryUrl && p.state === "active" && p.enabled) {
        const instanceTag = p.instanceId ?? "";
        const epoch = p.activationEpoch ?? 0;
        const sep = p.webEntryUrl.includes("?") ? "&" : "?";
        const epochParam = instanceTag ? `${instanceTag}-${epoch}` : String(epoch);
        nextDesired.set(p.id, {
          signature: `${p.version}:${instanceTag}:${epoch}:${p.webEntryUrl}`,
          url: `${p.webEntryUrl}${sep}epoch=${encodeURIComponent(epochParam)}`,
        });
      }
    }

    this.desired.clear();
    for (const [id, info] of nextDesired) {
      this.desired.set(id, info);
    }

    // Dispose unloaded or changed plugins immediately
    for (const [id, current] of Array.from(this.loaded.entries())) {
      const wanted = nextDesired.get(id);
      if (!wanted || wanted.signature !== current.signature) {
        this.disposePlugin(id);
      }
    }

    // Invalidate in-flight loads that are no longer desired or changed signature
    for (const [id, inFlight] of Array.from(this.loading.entries())) {
      const wanted = nextDesired.get(id);
      if (!wanted || wanted.signature !== inFlight.signature) {
        this.bumpSeq(id);
        this.loading.delete(id);
      }
    }

    const tasks: Promise<void>[] = [];
    for (const [id, wanted] of nextDesired) {
      if (this.loaded.get(id)?.signature === wanted.signature) continue;
      if (this.loading.get(id)?.signature === wanted.signature) continue;
      tasks.push(this.loadOne(id, wanted.signature, wanted.url, token));
    }
    await Promise.allSettled(tasks);
  }

  reset(): void {
    this.generation++;
    this.desired.clear();
    this.loading.clear();
    for (const id of Array.from(this.loaded.keys()).reverse()) {
      this.disposePlugin(id);
    }
  }

  getLoadedIds(): string[] {
    return Array.from(this.loaded.keys());
  }

  private bumpSeq(id: string): number {
    const next = (this.seqByPlugin.get(id) ?? 0) + 1;
    this.seqByPlugin.set(id, next);
    return next;
  }

  private disposePlugin(id: string): void {
    const entry = this.loaded.get(id);
    if (!entry) return;
    this.loaded.delete(id);
    try {
      entry.dispose();
    } catch {
      // isolate external plugin cleanup errors
    }
  }

  private async loadOne(id: string, signature: string, url: string, token: string): Promise<void> {
    const gen = this.generation;
    const seq = this.bumpSeq(id);
    this.loading.set(id, { signature, seq });

    try {
      const res = await this.fetcher(url, {
        headers: { authorization: `Bearer ${token}` },
        cache: "no-store",
      });
      if (!res.ok) return;
      const code = await res.text();
      if (!this.isCurrent(id, signature, gen, seq)) return;

      const mod = await this.importer(code, url);
      if (!this.isCurrent(id, signature, gen, seq)) return;

      const registrar = mod.setupWeb ?? mod.default;
      if (typeof registrar !== "function") return;

      const { host, cleanup } = this.createHost(id);
      let userDisposer: Disposer | undefined;
      try {
        userDisposer = registrar(host);
      } catch {
        cleanup();
        return;
      }

      if (!this.isCurrent(id, signature, gen, seq)) {
        try {
          void userDisposer?.();
        } catch {
          // ignore
        }
        cleanup();
        return;
      }

      this.loaded.set(id, {
        signature,
        dispose: () => {
          try {
            void userDisposer?.();
          } finally {
            cleanup();
          }
        },
      });
    } catch {
      // Isolate network/import failures from breaking host UI
    } finally {
      if (this.loading.get(id)?.seq === seq) {
        this.loading.delete(id);
      }
    }
  }

  private isCurrent(id: string, signature: string, gen: number, seq: number): boolean {
    return (
      this.generation === gen &&
      this.seqByPlugin.get(id) === seq &&
      this.desired.get(id)?.signature === signature
    );
  }
}

const singletonLoader = new ExternalPluginWebLoader();

export function resetExternalWebPlugins(): void {
  singletonLoader.reset();
}

export function useExternalWebPlugins(
  plugins: readonly ExternalWebPluginDescriptor[] | undefined,
  token: string | null,
): void {
  useEffect(() => {
    void singletonLoader.sync(plugins, token);
  }, [plugins, token]);
}
