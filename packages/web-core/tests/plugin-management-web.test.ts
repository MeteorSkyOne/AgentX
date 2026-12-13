import { describe, expect, test } from "bun:test";
import {
  ExternalPluginWebLoader,
  type ExternalWebPluginDescriptor,
} from "../src/plugins/externalLoader.ts";
import { useSlotStore } from "../src/stores/slotStore.ts";

describe("ExternalPluginWebLoader lifecycle, slot cleanup, and async race safety (M3 Batch 8 TDD)", () => {
  test("mounts external plugin UI slots on active, disposes on disable/sign-out, and discards stale in-flight loads", async () => {
    useSlotStore.getState().clear();
    let disposeCalls = 0;

    const firstFetch = Promise.withResolvers<Response>();
    let fetchCount = 0;

    const loader = new ExternalPluginWebLoader({
      fetcher: async (_input: string | URL | Request, init?: RequestInit) => {
        fetchCount++;
        const authHeader = new Headers(init?.headers).get("authorization");
        expect(authHeader).toBe("Bearer tok_1");
        if (fetchCount === 1) return firstFetch.promise;
        return new Response("export function setupWeb() {}", {
          status: 200,
          headers: { "content-type": "text/javascript" },
        });
      },
      importer: async () => ({
        setupWeb: (host) => {
          const d1 = host.registerSlot("settings.sections", {
            id: "ext-settings",
            pluginId: "ext-demo",
            label: "External Demo Settings",
            component: () => null,
          });
          const d2 = host.registerSlot("nav.projectViews", {
            id: "ext-view",
            pluginId: "ext-demo",
            label: "External Demo",
            component: () => null,
          });
          return () => {
            disposeCalls++;
            d1();
            d2();
          };
        },
      }),
    });

    const activePlugin: ExternalWebPluginDescriptor = {
      id: "ext-demo",
      version: "1.0.0",
      state: "active",
      enabled: true,
      hasWebEntry: true,
      webEntryUrl: "/api/plugins/ext-demo/web/entry.js",
    };

    // 1. Start load while active, then disable BEFORE fetch resolves -> stale load MUST be discarded
    const staleLoad = loader.sync([activePlugin], "tok_1");
    await loader.sync([{ ...activePlugin, state: "stopped", enabled: false }], "tok_1");
    firstFetch.resolve(
      new Response("export function setupWeb() {}", {
        status: 200,
        headers: { "content-type": "text/javascript" },
      }),
    );
    await staleLoad;

    expect(loader.getLoadedIds()).toEqual([]);
    expect(useSlotStore.getState().getSlot("settings.sections")).toEqual([]);
    expect(useSlotStore.getState().getSlot("nav.projectViews")).toEqual([]);

    // 2. Re-enable -> mounts both slots cleanly
    await loader.sync([activePlugin], "tok_1");
    expect(loader.getLoadedIds()).toEqual(["ext-demo"]);
    expect(
      useSlotStore
        .getState()
        .getSlot("settings.sections")
        .map((s) => s.id),
    ).toEqual(["ext-settings"]);
    expect(
      useSlotStore
        .getState()
        .getSlot("nav.projectViews")
        .map((s) => s.id),
    ).toEqual(["ext-view"]);

    // 3. Disable -> immediately disposes and unregisters slots
    await loader.sync([{ ...activePlugin, state: "stopped", enabled: false }], "tok_1");
    expect(loader.getLoadedIds()).toEqual([]);
    expect(disposeCalls).toBe(1);
    expect(useSlotStore.getState().getSlot("settings.sections")).toEqual([]);
    expect(useSlotStore.getState().getSlot("nav.projectViews")).toEqual([]);

    // 4. Re-enable then sign out (token=null) -> disposes cleanly
    await loader.sync([activePlugin], "tok_1");
    expect(loader.getLoadedIds()).toEqual(["ext-demo"]);
    await loader.sync([activePlugin], null);
    expect(loader.getLoadedIds()).toEqual([]);
    expect(disposeCalls).toBe(2);
    expect(useSlotStore.getState().getSlot("settings.sections")).toEqual([]);
  });

  test("auto-cleans slots even if an external plugin forgets to return a disposer", async () => {
    useSlotStore.getState().clear();
    const loader = new ExternalPluginWebLoader({
      fetcher: async () => new Response("export default () => {}", { status: 200 }),
      importer: async () => ({
        default: (host) => {
          host.registerSlot("settings.sections", {
            id: "leaky-section",
            pluginId: "leaky-ext",
            label: "Leaky",
            component: () => null,
          });
          return undefined as unknown as () => void;
        },
      }),
    });

    const plugin: ExternalWebPluginDescriptor = {
      id: "leaky-ext",
      version: "1.0.0",
      state: "active",
      enabled: true,
      hasWebEntry: true,
      webEntryUrl: "/api/plugins/leaky-ext/web/entry.js",
    };

    await loader.sync([plugin], "tok_2");
    expect(
      useSlotStore
        .getState()
        .getSlot("settings.sections")
        .map((s) => s.id),
    ).toEqual(["leaky-section"]);

    loader.reset();
    expect(useSlotStore.getState().getSlot("settings.sections")).toEqual([]);
  });
});
