import { describe, expect, test } from "bun:test";
import { createApiClient } from "../src/api/client.ts";
import {
  applyConfigFieldEdit,
  applyConfigLoadFailure,
  applyConfigLoadSuccess,
  applyConfigSaveSuccess,
  beginConfigSave,
  beginConfigTargetLoad,
  buildConfigTargetKey,
  canSavePluginConfig,
  createInitialPluginConfigFormState,
  enqueuePluginConfigRead,
  enqueuePluginConfigWrite,
  resetPluginConfigWriteQueues,
  resolveTypedEnumValue,
} from "../src/components/pluginConfigFormState.ts";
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

  test("R1 P2 #3: createApiClient URL-encodes scoped @scope/name plugin IDs across all management and config routes", async () => {
    const seenRequests: Array<{ method: string; path: string }> = [];
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        const url = new URL(req.url);
        seenRequests.push({ method: req.method, path: url.pathname });
        if (url.pathname.includes("/@test/demo/")) {
          return new Response("Not Found (unencoded slash)", { status: 404 });
        }
        return Response.json({
          id: "@test/demo",
          pluginId: "@test/demo",
          scopeType: "global",
          scopeId: "",
          config: {},
          effectiveConfig: {},
          state: "active",
          enabled: true,
        });
      },
    });

    try {
      const api = createApiClient(() => "tok_scoped", server.url.toString().replace(/\/$/, ""));
      await api.enablePlugin("@test/demo");
      await api.disablePlugin("@test/demo");
      await api.reloadPlugin("@test/demo");
      await api.pluginConfig("@test/demo", "global", "");
      await api.savePluginConfig("@test/demo", "global", "", { greeting: "hi" });

      expect(seenRequests).toEqual([
        { method: "POST", path: "/api/core/plugins/%40test%2Fdemo/enable" },
        { method: "POST", path: "/api/core/plugins/%40test%2Fdemo/disable" },
        { method: "POST", path: "/api/core/plugins/%40test%2Fdemo/reload" },
        { method: "GET", path: "/api/core/plugins/%40test%2Fdemo/config" },
        { method: "PUT", path: "/api/core/plugins/%40test%2Fdemo/config" },
      ]);
    } finally {
      server.stop(true);
    }
  });

  test("R1 P1 #6 & P2 #4: PluginConfigForm state binds drafts to scope/session target, blocks saving after GET failure, never locks Saving… on scope switch, and preserves typed enum values", () => {
    const orgKey = buildConfigTargetKey("tok_a", "ext-widget", "org", "org_1");
    const globalKey = buildConfigTargetKey("tok_a", "ext-widget", "global", "org_1");

    // 1. Load Org config cleanly
    let state = createInitialPluginConfigFormState(orgKey);
    const orgLoad = beginConfigTargetLoad(state, orgKey);
    state = orgLoad.state;
    expect(canSavePluginConfig(state)).toBe(false);

    state = applyConfigLoadSuccess(
      state,
      orgLoad.loadSeq,
      orgKey,
      { greeting: "ORG" },
      { greeting: "ORG", retries: 5 },
    );
    expect(canSavePluginConfig(state)).toBe(true);
    expect(state.draft).toEqual({ greeting: "ORG" });

    // 2. Switch to Global and fail GET (503) -> Org draft MUST be cleared and saving blocked
    const globalLoadFail = beginConfigTargetLoad(state, globalKey);
    state = globalLoadFail.state;
    expect(state.draft).toEqual({});
    expect(canSavePluginConfig(state)).toBe(false);

    state = applyConfigLoadFailure(state, globalLoadFail.loadSeq, globalKey, "HTTP 503");
    expect(state.draft).toEqual({});
    expect(state.error).toBe("HTTP 503");
    expect(canSavePluginConfig(state)).toBe(false);
    expect(beginConfigSave(state)).toBeNull();

    // 3. Retry Global GET succeeds -> Global config loaded and saveable
    const globalRetry = beginConfigTargetLoad(state, globalKey);
    state = globalRetry.state;
    state = applyConfigLoadSuccess(
      state,
      globalRetry.loadSeq,
      globalKey,
      { greeting: "GLOBAL", retries: 5 },
      { greeting: "GLOBAL", retries: 5 },
    );
    expect(state.draft).toEqual({ greeting: "GLOBAL", retries: 5 });
    expect(canSavePluginConfig(state)).toBe(true);

    // 4. Slow PUT on Org, switch to Global mid-PUT, release Org PUT -> Global stays unlocked and clean
    const backToOrg = beginConfigTargetLoad(state, orgKey);
    state = applyConfigLoadSuccess(
      backToOrg.state,
      backToOrg.loadSeq,
      orgKey,
      { greeting: "ORG" },
      { greeting: "ORG", retries: 5 },
    );
    const slowOrgSave = beginConfigSave(state);
    if (!slowOrgSave) throw new Error("Expected slowOrgSave to begin");
    state = slowOrgSave.state;
    expect(state.saving).toBe(true);

    const switchGlobal = beginConfigTargetLoad(state, globalKey);
    state = switchGlobal.state;
    expect(state.saving).toBe(false);
    state = applyConfigLoadSuccess(
      state,
      switchGlobal.loadSeq,
      globalKey,
      { greeting: "GLOBAL", retries: 5 },
      { greeting: "GLOBAL", retries: 5 },
    );
    // Late Org PUT resolves AFTER switching to Global -> MUST be ignored without locking saving
    state = applyConfigSaveSuccess(
      state,
      slowOrgSave.saveSeq,
      orgKey,
      { greeting: "ORG-LATE" },
      { greeting: "ORG-LATE" },
    );
    expect(state.saving).toBe(false);
    expect(canSavePluginConfig(state)).toBe(true);
    expect(state.draft).toEqual({ greeting: "GLOBAL", retries: 5 });

    // 5. Typed enum resolution preserves integer / boolean / null / string JSON types
    expect(resolveTypedEnumValue([1, 2, 3], 2, "2")).toBe(2);
    expect(resolveTypedEnumValue([1, 2, 3], 0, "")).toBeUndefined();
    expect(resolveTypedEnumValue([true, false], 1, "true")).toBe(true);
    expect(resolveTypedEnumValue([true, false], 2, "false")).toBe(false);
    expect(resolveTypedEnumValue(["fast", "safe"], 1, "fast")).toBe("fast");
  });

  test("R1 P2 #5 & P2 #6: reloads same-version external bundle on activationEpoch bump, permanently revokes disposed scoped host, and hides/restores inactive builtin slots", async () => {
    useSlotStore.getState().clear();
    const { emitWebKernelEvent, emitWebSessionReset } = await import(
      "../src/stores/webEventHub.ts"
    );

    let bundleVersion = 1;
    let mounts = 0;
    const hostBox: { current: import("../src/components/RootApp.tsx").WebPluginHost | null } = {
      current: null,
    };
    let lateEventCalls = 0;
    let lateResetCalls = 0;

    const loader = new ExternalPluginWebLoader({
      fetcher: async (input) => {
        expect(String(input)).toContain(`epoch=${bundleVersion}`);
        return new Response(`// bundle v${bundleVersion}`, { status: 200 });
      },
      importer: async (code) => ({
        setupWeb: (host) => {
          mounts++;
          hostBox.current = host;
          host.registerSlot("nav.projectViews", {
            id: "ext-view",
            pluginId: "ext-reload",
            label: code.includes("v2") ? "Widget V2" : "Widget V1",
            component: () => null,
          });
          return () => {};
        },
      }),
    });

    const basePlugin: ExternalWebPluginDescriptor = {
      id: "ext-reload",
      version: "1.0.0",
      activationEpoch: 1,
      state: "active",
      enabled: true,
      hasWebEntry: true,
      webEntryUrl: "/api/plugins/ext-reload/web/entry.js",
    };

    // 1. Initial mount (epoch 1)
    await loader.sync([basePlugin], "tok_reload");
    expect(mounts).toBe(1);
    expect(
      useSlotStore
        .getState()
        .getSlot("nav.projectViews")
        .map((s) => s.label),
    ).toEqual(["Widget V1"]);

    // 2. Same version, incremented activationEpoch (epoch 2) -> MUST re-fetch and mount Widget V2
    bundleVersion = 2;
    await loader.sync([{ ...basePlugin, activationEpoch: 2 }], "tok_reload");
    expect(mounts).toBe(2);
    expect(
      useSlotStore
        .getState()
        .getSlot("nav.projectViews")
        .map((s) => s.label),
    ).toEqual(["Widget V2"]);

    // 3. Disable -> disposes slots and permanently revokes old host (slots, events, session reset)
    const oldHost = hostBox.current;
    await loader.sync(
      [{ ...basePlugin, activationEpoch: 2, state: "stopped", enabled: false }],
      "tok_reload",
    );
    expect(useSlotStore.getState().getSlot("nav.projectViews")).toEqual([]);
    if (!oldHost) throw new Error("Expected stashed host");
    oldHost.registerSlot("nav.projectViews", {
      id: "deferred",
      pluginId: "ext-reload",
      label: "Deferred",
      component: () => null,
    });
    oldHost.onEvent?.(() => {
      lateEventCalls++;
    });
    oldHost.onSessionReset?.(() => {
      lateResetCalls++;
    });
    emitWebKernelEvent({ type: "plugin.state_changed", payload: {} });
    emitWebSessionReset();
    expect(useSlotStore.getState().getSlot("nav.projectViews")).toEqual([]);
    expect(lateEventCalls).toBe(0);
    expect(lateResetCalls).toBe(0);

    // 4. P2 #6: Built-in plugin slots hide when inactive and restore when re-enabled
    const builtinDispose = useSlotStore.getState().register("nav.projectViews", {
      id: "roadmap-view",
      pluginId: "roadmap",
      label: "Roadmap",
      component: () => null,
    });
    expect(
      useSlotStore
        .getState()
        .getSlot("nav.projectViews")
        .map((s) => s.id),
    ).toEqual(["roadmap-view"]);
    useSlotStore.getState().setInactivePluginIds(["roadmap"]);
    expect(useSlotStore.getState().getSlot("nav.projectViews")).toEqual([]);
    useSlotStore.getState().setInactivePluginIds([]);
    expect(
      useSlotStore
        .getState()
        .getSlot("nav.projectViews")
        .map((s) => s.id),
    ).toEqual(["roadmap-view"]);
    builtinDispose();
    expect(useSlotStore.getState().getSlot("nav.projectViews")).toEqual([]);
  });

  test("R2 P2 #3: server restart with same version and activationEpoch=1 but new instanceId reloads fresh ESM bundle", async () => {
    useSlotStore.getState().clear();
    let codeVersion = 1;
    let mounts = 0;

    const loader = new ExternalPluginWebLoader({
      fetcher: async () => new Response(`// code v${codeVersion}`, { status: 200 }),
      importer: async (code) => ({
        setupWeb: (host) => {
          mounts++;
          host.registerSlot("nav.projectViews", {
            id: "restart-view",
            pluginId: "ext-restart",
            label: code.includes("v2") ? "Widget V2" : "Widget V1",
            component: () => null,
          });
          return () => {};
        },
      }),
    });

    const beforeRestart: ExternalWebPluginDescriptor = {
      id: "ext-restart",
      version: "1.0.0",
      instanceId: "boot-aaa111",
      activationEpoch: 1,
      state: "active",
      enabled: true,
      hasWebEntry: true,
      webEntryUrl: "/api/plugins/ext-restart/web/entry.js",
    };

    await loader.sync([beforeRestart], "tok_restart");
    expect(mounts).toBe(1);
    expect(
      useSlotStore
        .getState()
        .getSlot("nav.projectViews")
        .map((s) => s.label),
    ).toEqual(["Widget V1"]);

    // Server restarted -> activationEpoch resets to 1, version still 1.0.0, but instanceId changed!
    codeVersion = 2;
    await loader.sync([{ ...beforeRestart, instanceId: "boot-bbb222" }], "tok_restart");
    expect(mounts).toBe(2);
    expect(
      useSlotStore
        .getState()
        .getSlot("nav.projectViews")
        .map((s) => s.label),
    ).toEqual(["Widget V2"]);
    loader.reset();
  });

  test("R2 P2 #4 & P2 #5: preserves edits made while PUT is in flight and supports explicit empty-string enum values", () => {
    const key = buildConfigTargetKey("tok_edit", "ext-widget", "org", "org_1");
    let state = createInitialPluginConfigFormState(key);
    const load = beginConfigTargetLoad(state, key);
    state = applyConfigLoadSuccess(load.state, load.loadSeq, key, {}, {});

    // 1. P2 #4: type FIRST -> start PUT -> type SECOND while PUT in flight -> PUT resolves -> SECOND preserved!
    state = applyConfigFieldEdit(state, key, "greeting", "FIRST");
    const save = beginConfigSave(state);
    if (!save) throw new Error("Expected save to begin");
    state = save.state;
    state = applyConfigFieldEdit(state, key, "greeting", "SECOND");
    expect(state.draft.greeting).toBe("SECOND");

    state = applyConfigSaveSuccess(
      state,
      save.saveSeq,
      key,
      { greeting: "FIRST" },
      { greeting: "FIRST" },
      save.saveDraftVersion,
    );
    expect(state.saving).toBe(false);
    expect(state.draft.greeting).toBe("SECOND");
    expect(state.savedNotice).toBeNull();

    // 2. P2 #5: explicit empty-string enum ["x", ""] stays "" in draft instead of being deleted
    const enumOpts = ["x", ""] as const;
    expect(resolveTypedEnumValue(enumOpts, 2, "opt:1")).toBe("");
    expect(resolveTypedEnumValue(enumOpts, 0, "")).toBeUndefined();
    state = applyConfigFieldEdit(
      state,
      key,
      "emptyValue",
      resolveTypedEnumValue(enumOpts, 2, "opt:1"),
      { allowEmptyString: true },
    );
    expect(state.draft.emptyValue).toBe("");
    expect("emptyValue" in state.draft).toBe(true);

    // Selecting placeholder (index 0) unsets the enum property cleanly
    state = applyConfigFieldEdit(state, key, "emptyValue", resolveTypedEnumValue(enumOpts, 0, ""), {
      allowEmptyString: true,
    });
    expect("emptyValue" in state.draft).toBe(false);
  });

  test("R3 P1 #6: serializes writes per config target across scope switches while allowing independent scopes to save concurrently", async () => {
    resetPluginConfigWriteQueues();
    const orgKey = buildConfigTargetKey("tok_r3", "ext-widget", "org", "org_1");
    const globalKey = buildConfigTargetKey("tok_r3", "ext-widget", "global", "org_1");

    const dbByTarget = new Map<string, string>();
    const started: string[] = [];
    const firstGate = Promise.withResolvers<void>();
    const secondGate = Promise.withResolvers<void>();

    // 1. Start slow Org PUT #1 (FIRST)
    const p1 = enqueuePluginConfigWrite(orgKey, async () => {
      started.push("org-1");
      await firstGate.promise;
      dbByTarget.set(orgKey, "FIRST");
      return "FIRST";
    });
    await Promise.resolve();
    expect(started).toEqual(["org-1"]);

    // 2. Switch to Global and save immediately -> MUST NOT wait for slow Org PUT #1
    const pGlobal = enqueuePluginConfigWrite(globalKey, async () => {
      started.push("global-1");
      dbByTarget.set(globalKey, "GLOBAL_OK");
      return "GLOBAL_OK";
    });
    expect(await pGlobal).toBe("GLOBAL_OK");
    expect(started).toEqual(["org-1", "global-1"]);
    expect(dbByTarget.get(globalKey)).toBe("GLOBAL_OK");

    // 3. Switch back to Org and submit PUT #2 (SECOND) while PUT #1 is still in flight
    const p2 = enqueuePluginConfigWrite(orgKey, async () => {
      started.push("org-2");
      await secondGate.promise;
      dbByTarget.set(orgKey, "SECOND");
      return "SECOND";
    });
    await Bun.sleep(20);
    // PUT #2 MUST NOT have started on the wire yet (preventing out-of-order overwrite)
    expect(started).toEqual(["org-1", "global-1"]);

    // 4. Release PUT #1 -> PUT #2 starts right after, then release PUT #2 -> DB ends on SECOND
    firstGate.resolve();
    expect(await p1).toBe("FIRST");
    await Bun.sleep(10);
    expect(started).toEqual(["org-1", "global-1", "org-2"]);
    secondGate.resolve();
    expect(await p2).toBe("SECOND");
    expect(dbByTarget.get(orgKey)).toBe("SECOND");

    // 5. Failed PUT #1 never wedges subsequent PUT #2 on same target
    const fail1 = enqueuePluginConfigWrite(orgKey, async () => {
      throw new Error("transient 503");
    });
    const ok2 = enqueuePluginConfigWrite(orgKey, async () => {
      dbByTarget.set(orgKey, "THIRD");
      return "THIRD";
    });
    await expect(fail1).rejects.toThrow("transient 503");
    expect(await ok2).toBe("THIRD");
    expect(dbByTarget.get(orgKey)).toBe("THIRD");
  });

  test("R4 P1 #2: same-target GET waits for pending writes across scope switches and remounts while independent scopes load immediately", async () => {
    resetPluginConfigWriteQueues();
    const orgKey = buildConfigTargetKey("tok_r4", "ext-widget", "org", "org_1");
    const globalKey = buildConfigTargetKey("tok_r4", "ext-widget", "global", "org_1");

    const db: Record<string, Record<string, unknown>> = {
      [orgKey]: { greeting: "BASE", retries: 1 },
      [globalKey]: { greeting: "GLOBAL", retries: 5 },
    };
    const putGate = Promise.withResolvers<void>();
    const events: string[] = [];

    // 1. Start Org PUT #1 changing greeting BASE -> FIRST (held in flight)
    const put1 = enqueuePluginConfigWrite(orgKey, async () => {
      events.push("put1-start");
      await putGate.promise;
      db[orgKey] = { greeting: "FIRST", retries: 1 };
      events.push("put1-done");
      return db[orgKey];
    });
    await Promise.resolve();

    // 2. Switch to Global: GET Global runs IMMEDIATELY without waiting for Org PUT #1
    const globalData = await enqueuePluginConfigRead(globalKey, async () => {
      events.push("get-global");
      return { ...db[globalKey] };
    });
    expect(globalData).toEqual({ greeting: "GLOBAL", retries: 5 });
    expect(events).toEqual(["put1-start", "get-global"]);

    // 3. Switch back to Org (or close & reopen form): GET Org MUST wait for PUT #1
    let abandonedCalled = false;
    const abandonedRead = enqueuePluginConfigRead(
      orgKey,
      async () => {
        abandonedCalled = true;
        return { ...db[orgKey] };
      },
      () => false,
    );
    const activeRead = enqueuePluginConfigRead(orgKey, async () => {
      events.push("get-org");
      return { ...db[orgKey] };
    });

    await Bun.sleep(20);
    expect(events).toEqual(["put1-start", "get-global"]);

    // Release PUT #1 -> activeRead observes { greeting: "FIRST", retries: 1 }, abandonedRead skips GET
    putGate.resolve();
    await put1;
    expect(await abandonedRead).toBeNull();
    expect(abandonedCalled).toBe(false);
    const restored = await activeRead;
    expect(restored).toEqual({ greeting: "FIRST", retries: 1 });
    expect(events).toEqual(["put1-start", "get-global", "put1-done", "get-org"]);

    // 4. Editing only retries=2 and saving preserves greeting="FIRST"
    const nextDraft = { ...restored, retries: 2 };
    await enqueuePluginConfigWrite(orgKey, async () => {
      db[orgKey] = nextDraft;
      return db[orgKey];
    });
    expect(db[orgKey]).toEqual({ greeting: "FIRST", retries: 2 });
  });
});
