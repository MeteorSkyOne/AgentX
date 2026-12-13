import { describe, expect, test } from "bun:test";
import type { Logger, PluginDefinition } from "../src/index.ts";
import {
  attachLazyPluginMetadata,
  PluginCycleError,
  PluginDependencyError,
  PluginEngine,
  PluginLifecycleError,
  PluginPermissionError,
} from "../src/index.ts";

const silentLogger: Logger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
};

function makePlugin(
  overrides: Partial<PluginDefinition["manifest"]> & { id: string },
  setup: PluginDefinition["setup"] = () => {},
): PluginDefinition {
  return {
    manifest: {
      name: overrides.id,
      version: "1.0.0",
      engineVersion: "^2.0.0",
      mode: "in-process",
      inject: { required: [], optional: [] },
      provides: [],
      permissions: [],
      ...overrides,
    },
    setup,
  };
}

describe("PluginEngine lifecycle & topology", () => {
  test("starts plugins in topological order regardless of registration order", async () => {
    const engine = new PluginEngine({ logger: silentLogger });
    const order: string[] = [];

    // Register consumer BEFORE provider
    engine.register(
      makePlugin({ id: "consumer", inject: { required: ["mockDb"], optional: [] } }, (ctx) => {
        const db = ctx.service("mockDb") as { ok: boolean };
        expect(db.ok).toBe(true);
        order.push("consumer");
      }),
    );
    engine.register(
      makePlugin({ id: "provider", provides: ["mockDb"] }, (ctx) => {
        ctx.provide("mockDb", { ok: true });
        order.push("provider");
      }),
    );

    const result = await engine.startAll();
    expect(result.failed).toEqual([]);
    expect(order).toEqual(["provider", "consumer"]);
    expect(engine.getSnapshot("provider").state).toBe("active");
    expect(engine.getSnapshot("consumer").state).toBe("active");
  });

  test("rejects missing required dependencies upfront", async () => {
    const engine = new PluginEngine({ logger: silentLogger });
    engine.register(
      makePlugin({ id: "orphan", inject: { required: ["nonexistent"], optional: [] } }),
    );
    await expect(engine.startAll()).rejects.toThrow(PluginDependencyError);
  });

  test("detects circular dependencies upfront", async () => {
    const engine = new PluginEngine({ logger: silentLogger });
    engine.register(
      makePlugin({ id: "a", provides: ["svc-a"], inject: { required: ["svc-b"], optional: [] } }),
    );
    engine.register(
      makePlugin({ id: "b", provides: ["svc-b"], inject: { required: ["svc-a"], optional: [] } }),
    );
    await expect(engine.startAll()).rejects.toThrow(PluginCycleError);
  });

  test("unwinds effects in strict LIFO order and isolates failing disposers", async () => {
    const engine = new PluginEngine({ logger: silentLogger });
    const log: string[] = [];

    engine.register(
      makePlugin({ id: "lifo-plugin", permissions: ["events:subscribe"] }, async (ctx) => {
        await ctx.effect(() => {
          log.push("init-1");
          return () => {
            log.push("dispose-1");
          };
        });
        await ctx.effect(() => {
          log.push("init-2");
          return () => {
            log.push("dispose-2-throws");
            throw new Error("boom in disposer 2");
          };
        });
        await ctx.effect(() => {
          log.push("init-3");
          return () => {
            log.push("dispose-3");
          };
        });
        ctx.events.onCustom("ping", () => {});
      }),
    );

    await engine.startAll();
    expect(engine.events.listenerCount("custom:ping")).toBe(1);

    await engine.stopPlugin("lifo-plugin");
    expect(log).toEqual([
      "init-1",
      "init-2",
      "init-3",
      "dispose-3",
      "dispose-2-throws",
      "dispose-1",
    ]);
    expect(engine.events.listenerCount("custom:ping")).toBe(0);
    expect(engine.getSnapshot("lifo-plugin").state).toBe("stopped");
  });

  test("rolls back partial effects when setup throws and isolates failure from unrelated plugins", async () => {
    const engine = new PluginEngine({ logger: silentLogger });
    let rolledBack = false;

    engine.register(
      makePlugin({ id: "broken", provides: ["svc-broken"] }, async (ctx) => {
        ctx.provide("svc-broken", { alive: true });
        await ctx.effect(() => () => {
          rolledBack = true;
        });
        throw new Error("setup exploded");
      }),
    );
    engine.register(makePlugin({ id: "healthy" }, () => {}));

    const res = await engine.startAll();
    expect(rolledBack).toBe(true);
    expect(engine.services.has("svc-broken")).toBe(false);
    expect(res.started).toEqual(["healthy"]);
    expect(res.failed).toHaveLength(1);
    expect(res.failed[0]?.id).toBe("broken");
    expect(engine.getSnapshot("broken").state).toBe("failed");
    expect(engine.getSnapshot("healthy").state).toBe("active");
  });

  test("drains active work before LIFO cleanup and supports force stop", async () => {
    const engine = new PluginEngine({ logger: silentLogger });
    const trace: string[] = [];

    engine.register(
      makePlugin({ id: "worker" }, async (ctx) => {
        await ctx.effect(() => () => {
          trace.push("disposed");
        });
        ctx.onDrain(async ({ force }) => {
          trace.push(force ? "drain-force" : "drain-graceful");
          await Bun.sleep(20);
          trace.push("drain-done");
        });
      }),
    );

    await engine.startAll();
    await engine.stopPlugin("worker");
    expect(trace).toEqual(["drain-graceful", "drain-done", "disposed"]);

    // Restart and force stop
    trace.length = 0;
    await engine.startPlugin("worker");
    await engine.stopPlugin("worker", { force: true });
    expect(trace).toEqual(["drain-force", "drain-done", "disposed"]);
  });

  test("reloads plugin cleanly with replacement definition", async () => {
    const engine = new PluginEngine({ logger: silentLogger });
    engine.register(
      makePlugin({ id: "greeter", provides: ["greeter"] }, (ctx) => {
        ctx.provide("greeter", () => "v1");
      }),
    );
    await engine.startAll();
    expect((engine.getService("greeter") as () => string)()).toBe("v1");

    await engine.reloadPlugin(
      "greeter",
      makePlugin({ id: "greeter", version: "2.0.0", provides: ["greeter"] }, (ctx) => {
        ctx.provide("greeter", () => "v2");
      }),
    );
    expect((engine.getService("greeter") as () => string)()).toBe("v2");
    expect(engine.getSnapshot("greeter").version).toBe("2.0.0");
  });

  test("enforces manifest permission guardrails", async () => {
    const engine = new PluginEngine({ logger: silentLogger });
    engine.register(
      makePlugin({ id: "no-perms", permissions: [] }, (ctx) => {
        ctx.events.onCustom("foo", () => {});
      }),
    );

    await expect(engine.startPlugin("no-perms")).rejects.toThrow(PluginPermissionError);
    expect(engine.getSnapshot("no-perms").state).toBe("failed");
  });

  test("blocks accessing undeclared services", async () => {
    const engine = new PluginEngine({ logger: silentLogger });
    engine.provideHostService("secretSvc", { secret: 123 });
    engine.register(
      makePlugin({ id: "sneaky" }, (ctx) => {
        ctx.service("secretSvc");
      }),
    );

    await expect(engine.startPlugin("sneaky")).rejects.toThrow(/without declaring it/);
  });

  test("serializes stopPlugin called mid-setup and never leaves plugin active or leaked", async () => {
    const engine = new PluginEngine({ logger: silentLogger });
    let capturedCtx: Parameters<PluginDefinition["setup"]>[0] | undefined;
    let lateDisposed = false;

    engine.register(
      makePlugin({ id: "slow-start", provides: ["slow-svc"] }, async (ctx) => {
        capturedCtx = ctx;
        await Bun.sleep(40);
        if (!ctx.signal.aborted) {
          ctx.provide("slow-svc", { ok: true });
        }
      }),
    );

    const startP = engine.startPlugin("slow-start");
    await Bun.sleep(10);
    expect(engine.getSnapshot("slow-start").state).toBe("starting");

    // Concurrent stop calls during setup must coalesce and leave plugin cleanly stopped.
    const stopP1 = engine.stopPlugin("slow-start");
    const stopP2 = engine.stopPlugin("slow-start");
    await Promise.all([startP, stopP1, stopP2]);

    expect(engine.getSnapshot("slow-start").state).toBe("stopped");
    expect(engine.services.has("slow-svc")).toBe(false);

    // Attempting to register an effect on the old closed scope must throw & auto-dispose.
    if (!capturedCtx) throw new Error("expected capturedCtx");
    await expect(
      capturedCtx.effect(() => () => {
        lateDisposed = true;
      }),
    ).rejects.toThrow(/closed scope/);
    expect(lateDisposed).toBe(false);
  });

  test("executes three-phase Quiesce -> Drain -> Dispose and skips hooks while draining", async () => {
    const engine = new PluginEngine({ logger: silentLogger });
    const trace: string[] = [];
    let releaseDrain: (() => void) | undefined;

    engine.register(
      makePlugin({ id: "phased", permissions: ["orchestrator:intercept"] }, async (ctx) => {
        ctx.hooks.use<string>("msg.beforeSend", (v) => `${v}+hooked`);
        await ctx.effect(() => () => {
          trace.push("dispose");
        });
        ctx.onQuiesce(() => {
          trace.push("quiesce");
        });
        ctx.onDrain(async () => {
          trace.push("drain-start");
          await new Promise<void>((resolve) => {
            releaseDrain = resolve;
          });
          trace.push("drain-end");
        });
      }),
    );

    await engine.startAll();
    expect(await engine.hooks.run("msg.beforeSend", "hi")).toBe("hi+hooked");

    const stopPromise = engine.stopPlugin("phased");
    await Bun.sleep(15);

    // While draining, new hook invocations must be skipped and isAcceptingWork must be false.
    expect(engine.getSnapshot("phased").state).toBe("draining");
    expect(engine.isAcceptingWork("phased")).toBe(false);
    expect(await engine.hooks.run("msg.beforeSend", "hi")).toBe("hi");

    releaseDrain?.();
    await stopPromise;

    expect(trace).toEqual(["quiesce", "drain-start", "drain-end", "dispose"]);
    expect(engine.getSnapshot("phased").state).toBe("stopped");
  });

  test("shuts down plugins in reverse topological dependency order and guards active dependents", async () => {
    const engine = new PluginEngine({ logger: silentLogger });
    const stopOrder: string[] = [];

    // Register Consumer BEFORE DB provider.
    engine.register(
      makePlugin(
        { id: "consumer", inject: { required: ["mockDb"], optional: [] } },
        async (ctx) => {
          await ctx.effect(() => () => {
            // DB must still be alive when consumer cleans up.
            expect(engine.services.has("mockDb")).toBe(true);
            stopOrder.push("consumer");
          });
        },
      ),
    );
    engine.register(
      makePlugin({ id: "db", provides: ["mockDb"] }, async (ctx) => {
        ctx.provide("mockDb", { open: true });
        await ctx.effect(() => () => {
          stopOrder.push("db");
        });
      }),
    );

    await engine.startAll();

    // Direct stop of DB while consumer is active must be rejected unless cascade or force is set.
    await expect(engine.stopPlugin("db")).rejects.toThrow(/active dependents/);

    // shutdownAll must unwind in reverse topological order: consumer -> db.
    await engine.shutdownAll();
    expect(stopOrder).toEqual(["consumer", "db"]);
  });

  test("P1 #1 (R5): enforces absolute totalTimeoutMs across hanging onQuiesce, hanging drain, and multiple hanging disposers", async () => {
    const warnings: string[] = [];
    const errors: string[] = [];
    const engine = new PluginEngine({
      logger: {
        debug: () => {},
        info: () => {},
        warn: (msg) => warnings.push(msg),
        error: (msg) => errors.push(msg),
      },
    });

    let syncCleaned = false;
    let secondPluginCleaned = false;

    engine.register(
      makePlugin({ id: "second-plugin" }, async (ctx) => {
        await ctx.effect(() => () => {
          secondPluginCleaned = true;
        });
      }),
    );

    engine.register(
      makePlugin({ id: "hanging-quiesce-and-disposers" }, async (ctx) => {
        ctx.onQuiesce(async () => {
          await new Promise<void>(() => {});
        });
        ctx.onDrain(async () => {
          await new Promise<void>(() => {});
        });
        // Register a fast sync cleanup FIRST (runs LAST in LIFO)
        await ctx.effect(() => () => {
          syncCleaned = true;
        });
        // Register 4 permanently hanging disposers
        for (let i = 0; i < 4; i++) {
          await ctx.effect(() => async () => {
            await new Promise<void>(() => {});
          });
        }
      }),
    );

    await engine.startAll();
    const t0 = Date.now();
    await engine.shutdownAll({ totalTimeoutMs: 100, drainTimeoutMs: 250, disposeTimeoutMs: 100 });
    const elapsed = Date.now() - t0;

    // Must complete near the single 100ms total budget (NOT hang forever on onQuiesce and NOT wait 4x100ms!)
    expect(elapsed).toBeLessThan(250);
    expect(syncCleaned).toBe(true);
    expect(secondPluginCleaned).toBe(true);
    expect(engine.getSnapshot("hanging-quiesce-and-disposers").state).toBe("stopped");
    expect(engine.getSnapshot("second-plugin").state).toBe("stopped");
    expect(warnings.some((m) => m.includes("quiesce"))).toBe(true);
    expect(errors.length).toBeGreaterThanOrEqual(4);
  });

  test("P1 #1 (R6): plugin.state_changed draining listener waiting on ctx.signal cannot deadlock shutdown", async () => {
    const warnings: string[] = [];
    const engine = new PluginEngine({
      logger: {
        debug: () => {},
        info: () => {},
        warn: (msg) => warnings.push(msg),
        error: () => {},
      },
    });
    let syncCleaned = false;

    engine.register(
      makePlugin(
        { id: "state-listener-deadlock", permissions: ["events:subscribe"] },
        async (ctx) => {
          ctx.events.on("plugin.state_changed", async ({ state, pluginId }) => {
            if (state === "draining" && pluginId === ctx.pluginId) {
              await new Promise<void>((resolve) => {
                ctx.signal.addEventListener("abort", () => resolve(), { once: true });
              });
            }
          });
          await ctx.effect(() => () => {
            syncCleaned = true;
          });
        },
      ),
    );

    await engine.startAll();
    const t0 = Date.now();
    await engine.shutdownAll({ totalTimeoutMs: 100 });
    const elapsed = Date.now() - t0;

    expect(elapsed).toBeLessThan(250);
    expect(syncCleaned).toBe(true);
    expect(engine.getSnapshot("state-listener-deadlock").state).toBe("stopped");
    expect(warnings.some((m) => m.includes("state_changed"))).toBe(true);
  });

  test("P1 #1 (R6): mid-start cancel rollback AND already-active stopPlugin both honor tighter shutdown deadline", async () => {
    const engine = new PluginEngine({ logger: silentLogger });
    let startEntered!: () => void;
    const startedP = new Promise<void>((r) => {
      startEntered = r;
    });

    engine.register(
      makePlugin({ id: "mid-start-slow-dispose" }, async (ctx) => {
        await ctx.effect(() => async () => {
          await Bun.sleep(350);
        });
        startEntered();
        await new Promise<void>((resolve) => {
          if (ctx.signal.aborted) {
            resolve();
            return;
          }
          ctx.signal.addEventListener("abort", () => resolve(), { once: true });
        });
      }),
    );

    engine.register(
      makePlugin({ id: "already-stopping" }, async (ctx) => {
        await ctx.effect(() => async () => {
          await Bun.sleep(350);
        });
      }),
    );

    // 1. Mid-start cancel with 100ms budget -> rollback disposer (350ms) MUST be cut at 100ms!
    const startPromise = engine.startPlugin("mid-start-slow-dispose");
    await startedP;
    const t0 = Date.now();
    await engine.stopPlugin("mid-start-slow-dispose", { totalTimeoutMs: 100 });
    await startPromise;
    expect(Date.now() - t0).toBeLessThan(250);
    expect(engine.getSnapshot("mid-start-slow-dispose").state).toBe("stopped");

    // 2. Existing stopPlugin (default 5000ms budget) tightened by shutdownAll({ totalTimeoutMs: 100 })!
    await engine.startPlugin("already-stopping");
    const firstStop = engine.stopPlugin("already-stopping");
    await Bun.sleep(15);
    const t1 = Date.now();
    await engine.shutdownAll({ totalTimeoutMs: 100 });
    await firstStop;
    expect(Date.now() - t1).toBeLessThan(250);
    expect(engine.getSnapshot("already-stopping").state).toBe("stopped");
  });

  test("P2 (M1 R7): rejected stopPlugin with short timeout does NOT pollute provider's subsequent shutdown budget", async () => {
    const engine = new PluginEngine({ logger: silentLogger });
    let providerCleanupFinished = false;

    engine.register(
      makePlugin({ id: "provider", provides: ["svc"] }, async (ctx) => {
        ctx.provide("svc", { ok: true });
        await ctx.effect(() => async () => {
          await Bun.sleep(50);
          providerCleanupFinished = true;
        });
      }),
    );
    engine.register(
      makePlugin({ id: "consumer", inject: { required: ["svc"], optional: [] } }, async () => {}),
    );

    await engine.startAll();

    // Rejected stop with tiny 20ms timeout must NOT poison provider's shutdownDeadline!
    await expect(engine.stopPlugin("provider", { totalTimeoutMs: 20 })).rejects.toThrow(
      /active dependents/,
    );

    // Wait past the rejected 20ms deadline
    await Bun.sleep(40);

    // Subsequent clean shutdown with 500ms budget must allow provider's 50ms async cleanup to succeed!
    const t0 = Date.now();
    await engine.shutdownAll({ totalTimeoutMs: 500 });
    const elapsed = Date.now() - t0;

    expect(providerCleanupFinished).toBe(true);
    expect(elapsed).toBeGreaterThanOrEqual(40);
    expect(elapsed).toBeLessThan(300);
  });

  test("reportFault unwinds active plugin effects in LIFO order, transitions to failed, ignores stale scopes, and allows reload recovery", async () => {
    const engine = new PluginEngine({ logger: silentLogger });
    const trace: string[] = [];
    const faults: Array<(err: string) => Promise<void>> = [];

    engine.register(
      makePlugin({ id: "faultable", permissions: ["orchestrator:intercept"] }, async (ctx) => {
        faults.push((err) => ctx.reportFault(err));
        await ctx.effect(() => () => {
          trace.push("first-registered");
        });
        await ctx.effect(() =>
          ctx.hooks.use("msg.beforeSend", () => {
            throw new Error("should not run after fault");
          }),
        );
        await ctx.effect(() => () => {
          trace.push("last-registered");
        });
      }),
    );

    await engine.startAll();
    expect(engine.getSnapshot("faultable").state).toBe("active");

    await faults[0]?.("child exited unexpectedly");
    expect(engine.getSnapshot("faultable").state).toBe("failed");
    expect(engine.getSnapshot("faultable").error).toContain("child exited unexpectedly");
    expect(trace).toEqual(["last-registered", "first-registered"]);
    // Hook was cleanly unwound on fault
    expect(await engine.hooks.run("msg.beforeSend", "ok")).toBe("ok");

    // Reload recovers cleanly to active
    await engine.reloadPlugin("faultable");
    expect(engine.getSnapshot("faultable").state).toBe("active");

    // Stale generation reportFault must NOT affect the reloaded active generation
    await faults[0]?.("stale crash");
    expect(engine.getSnapshot("faultable").state).toBe("active");
    await engine.shutdownAll();
  });

  test("R2 P1 #4: reportFault bounds hanging failed state_changed listeners and honors shutdownAll/reloadPlugin deadline tightening", async () => {
    const warnings: string[] = [];
    const engine = new PluginEngine({
      logger: {
        debug: () => {},
        info: () => {},
        warn: (msg) => warnings.push(msg),
        error: () => {},
      },
    });
    let reportFault!: (err: string) => Promise<void>;

    engine.register(
      makePlugin({ id: "probe" }, async (ctx) => {
        reportFault = (err) => ctx.reportFault(err);
      }),
    );
    await engine.startAll();

    let releaseListener!: () => void;
    const listenerGate = new Promise<void>((resolve) => {
      releaseListener = resolve;
    });
    let listenerEntered = false;
    engine.events.subscribe("plugin.state_changed", "observer", async (raw) => {
      const payload = raw as { pluginId?: string; state?: string };
      if (payload.pluginId === "probe" && payload.state === "failed") {
        listenerEntered = true;
        await listenerGate;
      }
    });

    const faultJob = reportFault("child crashed");
    for (let i = 0; i < 40 && !listenerEntered; i++) await Bun.sleep(5);
    expect(listenerEntered).toBe(true);

    // Tightening via shutdownAll({ totalTimeoutMs: 100 }) must interrupt the in-flight failed listener
    // well below the 1000ms default bound instead of hanging forever.
    const t0 = Date.now();
    await engine.shutdownAll({ totalTimeoutMs: 100 });
    const elapsed = Date.now() - t0;
    expect(elapsed).toBeLessThan(400);
    expect(warnings.some((m) => m.includes("state_changed (failed)"))).toBe(true);

    releaseListener();
    await faultJob;

    // Also verify reloadPlugin(..., { totalTimeoutMs: 100 }) tightens an in-flight fault listener.
    await engine.startPlugin("probe");
    let releaseReloadListener!: () => void;
    const reloadGate = new Promise<void>((resolve) => {
      releaseReloadListener = resolve;
    });
    let reloadEntered = false;
    const offReload = engine.events.subscribe("plugin.state_changed", "observer2", async (raw) => {
      const p = raw as { pluginId?: string; state?: string };
      if (p.pluginId === "probe" && p.state === "failed") {
        reloadEntered = true;
        await reloadGate;
      }
    });
    const faultJob2 = reportFault("second crash");
    for (let i = 0; i < 40 && !reloadEntered; i++) await Bun.sleep(5);
    expect(reloadEntered).toBe(true);
    const t1 = Date.now();
    await engine.reloadPlugin("probe", undefined, { totalTimeoutMs: 100 });
    expect(Date.now() - t1).toBeLessThan(400);
    expect(engine.getSnapshot("probe").state).toBe("active");
    releaseReloadListener();
    offReload();
    await faultJob2;
    await engine.shutdownAll();
  });

  test("R2 P2 #2: reportFault cascades required dependents (including transitive chain) to stopped before revoking services", async () => {
    const engine = new PluginEngine({ logger: silentLogger });
    let reportFault!: (err: string) => Promise<void>;
    const disposeTrace: string[] = [];
    let consumeSvc!: () => number;

    engine.register(
      makePlugin({ id: "src", provides: ["svc"] }, async (ctx) => {
        ctx.provide("svc", { v: 1 });
        reportFault = (err) => ctx.reportFault(err);
        await ctx.effect(() => () => {
          disposeTrace.push("src");
        });
      }),
    );
    engine.register(
      makePlugin(
        { id: "dep", provides: ["svc2"], inject: { required: ["svc"], optional: [] } },
        async (ctx) => {
          ctx.provide("svc2", { v: 2 });
          consumeSvc = () => (ctx.service("svc") as { v: number }).v;
          await ctx.effect(() => () => {
            // Provider service must still be present while dependent cleans up.
            expect(engine.services.has("svc")).toBe(true);
            disposeTrace.push("dep");
          });
        },
      ),
    );
    engine.register(
      makePlugin({ id: "dep2", inject: { required: ["svc2"], optional: [] } }, async (ctx) => {
        await ctx.effect(() => () => {
          expect(engine.services.has("svc2")).toBe(true);
          disposeTrace.push("dep2");
        });
      }),
    );

    await engine.startAll();
    expect(consumeSvc()).toBe(1);

    // Normal non-cascade stop of provider is still rejected while dependents are active.
    await expect(engine.stopPlugin("src")).rejects.toThrow(/active dependents/);

    // Faulting provider must cascade-stop dep2 -> dep -> unwind src -> transition src to failed.
    await reportFault("provider crashed");
    expect(engine.getSnapshot("src").state).toBe("failed");
    expect(engine.getSnapshot("dep").state).toBe("stopped");
    expect(engine.getSnapshot("dep2").state).toBe("stopped");
    expect(engine.isAcceptingWork("src")).toBe(false);
    expect(engine.isAcceptingWork("dep")).toBe(false);
    expect(engine.isAcceptingWork("dep2")).toBe(false);
    expect(disposeTrace).toEqual(["dep2", "dep", "src"]);
    expect(() => consumeSvc()).toThrow(/Service "svc" is not available/);

    // Reloading provider restores service; startAll cleanly brings stopped dependents back online.
    await engine.reloadPlugin("src");
    expect(consumeSvc()).toBe(1);
    const restarted = await engine.startAll();
    expect(restarted.failed).toEqual([]);
    expect(engine.getSnapshot("dep").state).toBe("active");
    expect(engine.getSnapshot("dep2").state).toBe("active");
    await engine.shutdownAll();
  });

  test("R3 P2 #1: blocks starting or activating a required dependent while provider is faulting or draining", async () => {
    const engine = new PluginEngine({ logger: silentLogger });
    let reportFault!: (err: string) => Promise<void>;
    let enterDisposer!: () => void;
    let releaseDisposer!: () => void;
    const enteredDisposer = new Promise<void>((r) => {
      enterDisposer = r;
    });
    const disposerGate = new Promise<void>((r) => {
      releaseDisposer = r;
    });
    let depActivations = 0;

    engine.register(
      makePlugin({ id: "src", provides: ["svc"] }, async (ctx) => {
        ctx.provide("svc", { v: 1 });
        await ctx.effect(() => async () => {
          enterDisposer();
          await disposerGate;
        });
        reportFault = (err) => ctx.reportFault(err);
      }),
    );
    engine.register(
      makePlugin({ id: "dep", inject: { required: ["svc"], optional: [] } }, async (ctx) => {
        depActivations++;
        expect((ctx.service("svc") as { v: number }).v).toBe(1);
      }),
    );

    await engine.startAll();
    expect(depActivations).toBe(1);

    const faultJob = reportFault("boom");
    await enteredDisposer;
    expect(engine.getSnapshot("dep").state).toBe("stopped");

    // Provider is faulting/draining even though its service disposer hasn't run yet:
    // restarting dep must be rejected instead of activating an orphaned dependent.
    await expect(engine.startPlugin("dep")).rejects.toThrow(/requires service "svc"/);
    releaseDisposer();
    await faultJob;

    expect(engine.getSnapshot("src").state).toBe("failed");
    expect(engine.isAcceptingWork("dep")).toBe(false);
    expect(depActivations).toBe(1);

    // After reloading provider, dependent can start cleanly again.
    await engine.reloadPlugin("src");
    await engine.startPlugin("dep");
    expect(engine.getSnapshot("dep").state).toBe("active");
    expect(depActivations).toBe(2);
    await engine.shutdownAll();
  });

  test("R4 P2 #1: blocks restarting a dependent during transitive fault cascade and direct cascade stop", async () => {
    const engine = new PluginEngine({ logger: silentLogger });
    let reportFault!: (err: string) => Promise<void>;
    let enterSlow!: () => void;
    let releaseSlow!: () => void;
    const makeSlowGate = () => {
      const entered = new Promise<void>((r) => {
        enterSlow = r;
      });
      const gate = new Promise<void>((r) => {
        releaseSlow = r;
      });
      return { entered, gate };
    };
    let slowGate = makeSlowGate();
    let depActivations = 0;

    engine.register(
      makePlugin({ id: "src", provides: ["svc"] }, async (ctx) => {
        ctx.provide("svc", { v: 1 });
        reportFault = (err) => ctx.reportFault(err);
      }),
    );
    engine.register(
      makePlugin(
        { id: "mid", provides: ["svc2"], inject: { required: ["svc"], optional: [] } },
        async (ctx) => {
          ctx.provide("svc2", { v: 2 });
        },
      ),
    );
    engine.register(
      makePlugin({ id: "dep", inject: { required: ["svc2"], optional: [] } }, async (ctx) => {
        depActivations++;
        expect((ctx.service("svc2") as { v: number }).v).toBe(2);
      }),
    );
    engine.register(
      makePlugin({ id: "slow", inject: { required: ["svc2"], optional: [] } }, async (ctx) => {
        await ctx.effect(() => async () => {
          enterSlow();
          await slowGate.gate;
        });
      }),
    );

    await engine.startAll();
    expect(depActivations).toBe(1);

    // 1. Transitive fault cascade: src faults -> mid cascade-stops dep then pauses in slow's disposer.
    const faultJob = reportFault("root crashed");
    await slowGate.entered;
    expect(engine.getSnapshot("dep").state).toBe("stopped");

    await expect(engine.startPlugin("dep")).rejects.toThrow(/requires service "svc2"/);
    releaseSlow();
    await faultJob;

    expect(engine.getSnapshot("src").state).toBe("failed");
    expect(engine.getSnapshot("mid").state).toBe("stopped");
    expect(engine.getSnapshot("slow").state).toBe("stopped");
    expect(engine.isAcceptingWork("dep")).toBe(false);
    expect(depActivations).toBe(1);

    // Reload root provider and restore full graph cleanly.
    slowGate = makeSlowGate();
    await engine.reloadPlugin("src");
    const recovered = await engine.startAll();
    expect(recovered.failed).toEqual([]);
    expect(engine.getSnapshot("mid").state).toBe("active");
    expect(engine.getSnapshot("slow").state).toBe("active");
    await engine.startPlugin("dep");
    expect(engine.getSnapshot("dep").state).toBe("active");
    expect(depActivations).toBe(2);

    // 2. Direct cascading stop of mid: dep stops first, slow pauses in disposer -> dep cannot restart.
    const cascadeStop = engine.stopPlugin("mid", { cascade: true });
    await slowGate.entered;
    expect(engine.getSnapshot("dep").state).toBe("stopped");

    await expect(engine.startPlugin("dep")).rejects.toThrow(/requires service "svc2"/);
    releaseSlow();
    await cascadeStop;

    expect(engine.getSnapshot("mid").state).toBe("stopped");
    expect(engine.getSnapshot("slow").state).toBe("stopped");
    expect(engine.isAcceptingWork("dep")).toBe(false);
    expect(depActivations).toBe(2);

    // Restarting mid + dep after cascade stop completes still succeeds cleanly.
    slowGate = makeSlowGate();
    await engine.startPlugin("mid");
    await engine.startPlugin("dep");
    expect(engine.getSnapshot("dep").state).toBe("active");
    expect(depActivations).toBe(3);
    releaseSlow();
    await engine.shutdownAll();
  });

  test("R5 P1 #2 & P2: rejected cascade never pollutes scope deadline and concurrent non-cascade stop never defeats fault/cascade stop", async () => {
    const { mkdtempSync, writeFileSync, unlinkSync, rmSync } = await import("node:fs");
    const { join } = await import("node:path");
    const { tmpdir } = await import("node:os");

    // 1. R5 P2: concurrent non-cascade stopPlugin('mid') cannot defeat src fault cascade or src cascade stop
    for (const mode of ["normal", "before", "concurrent", "cascade", "prestop"] as const) {
      const engine = new PluginEngine({ logger: silentLogger });
      let reportFault!: (err: string) => Promise<void>;
      let disposed = 0;

      engine.register(
        makePlugin({ id: "src", provides: ["svc"] }, async (ctx) => {
          ctx.provide("svc", { v: 1 });
          reportFault = (err) => ctx.reportFault(err);
        }),
      );
      engine.register(
        makePlugin(
          { id: "mid", provides: ["child"], inject: { required: ["svc"], optional: [] } },
          async (ctx) => {
            ctx.provide("child", { v: 2 });
            await ctx.effect(() => () => {
              disposed++;
            });
          },
        ),
      );
      engine.register(
        makePlugin({ id: "dep", inject: { required: ["child"], optional: [] } }, async () => {}),
      );

      await engine.startAll();
      try {
        if (mode === "before") {
          await expect(engine.stopPlugin("mid")).rejects.toThrow(/active dependents/);
        }
        const primary =
          mode === "prestop"
            ? engine.stopPlugin("src", { cascade: true, totalTimeoutMs: 200 })
            : reportFault("test fault");
        const secondary =
          mode === "concurrent" || mode === "prestop"
            ? engine.stopPlugin("mid").catch((e: Error) => e.message)
            : mode === "cascade"
              ? engine.stopPlugin("mid", { cascade: true })
              : Promise.resolve(undefined);

        await primary;
        await secondary;

        expect(engine.getSnapshot("src").state).toBe(mode === "prestop" ? "stopped" : "failed");
        expect(engine.getSnapshot("mid").state).toBe("stopped");
        expect(engine.getSnapshot("dep").state).toBe("stopped");
        expect(disposed).toBe(1);
        expect(engine.isAcceptingWork("mid")).toBe(false);
      } finally {
        await engine.shutdownAll();
      }
    }

    // 2. R5 P1 #2A: concurrent stopPlugin('src', { cascade: true, totalTimeoutMs: 100 }) + stopPlugin('mid')
    // followed by 130ms wait and reloadPlugin('src') preserves exclusive resource (peak === 1, no EEXIST)
    const lockDir = mkdtempSync(join(tmpdir(), "agentx-core-r5-excl-"));
    try {
      const engine = new PluginEngine({ logger: silentLogger });
      let active = 0;
      let peak = 0;
      let version = 0;
      let getDeadline!: () => number | undefined;
      const resourcePath = join(lockDir, "resource");

      engine.register(
        makePlugin({ id: "src", provides: ["svc"] }, async (ctx) => {
          ctx.provide("svc", { v: 1 });
          getDeadline = () => ctx.getShutdownDeadlineAt?.();
          await ctx.effect(() => {
            writeFileSync(resourcePath, "held", { flag: "wx" });
            version++;
            active++;
            peak = Math.max(peak, active);
            return async () => {
              await Bun.sleep(80);
              unlinkSync(resourcePath);
              active--;
            };
          });
        }),
      );
      engine.register(
        makePlugin(
          { id: "mid", provides: ["child"], inject: { required: ["svc"], optional: [] } },
          async (ctx) => {
            ctx.provide("child", { v: 2 });
          },
        ),
      );
      engine.register(
        makePlugin({ id: "dep", inject: { required: ["child"], optional: [] } }, async () => {}),
      );

      await engine.startAll();
      try {
        await Promise.allSettled([
          engine.stopPlugin("src", { cascade: true, totalTimeoutMs: 100 }),
          engine.stopPlugin("mid"),
        ]);
        await Bun.sleep(130);
        await engine.reloadPlugin("src", undefined, { cascade: true, totalTimeoutMs: 1_000 });
        expect(engine.getSnapshot("src").state).toBe("active");
        expect(version).toBe(2);
        expect(active).toBe(1);
        expect(peak).toBe(1);
        expect(getDeadline()).toBeUndefined();
      } finally {
        await engine.shutdownAll();
      }
    } finally {
      rmSync(lockDir, { recursive: true, force: true });
    }

    // 3. R5 P1 #2B: if a dependent stop throws during cascade, provider scope deadline stays unpolluted
    {
      const engine = new PluginEngine({ logger: silentLogger });
      let active = 0;
      let peak = 0;
      let getDeadline!: () => number | undefined;

      engine.register(
        makePlugin({ id: "src", provides: ["svc"] }, async (ctx) => {
          ctx.provide("svc", { v: 1 });
          getDeadline = () => ctx.getShutdownDeadlineAt?.();
          await ctx.effect(() => {
            active++;
            peak = Math.max(peak, active);
            return async () => {
              await Bun.sleep(80);
              active--;
            };
          });
        }),
      );
      engine.register(
        makePlugin({ id: "dep", inject: { required: ["svc"], optional: [] } }, async () => {}),
      );

      await engine.startAll();
      try {
        const origStop = engine.stopPlugin.bind(engine);
        let failOnce = true;
        engine.stopPlugin = ((id: string, opts?: Parameters<typeof origStop>[1]) => {
          if (id === "dep" && failOnce) {
            failOnce = false;
            return Promise.reject(new Error("simulated dependent stop failure"));
          }
          return origStop(id, opts);
        }) as typeof engine.stopPlugin;

        await expect(
          engine.stopPlugin("src", { cascade: true, totalTimeoutMs: 50 }),
        ).rejects.toThrow(/simulated dependent stop failure/);
        expect(engine.getSnapshot("src").state).toBe("active");
        expect(getDeadline()).toBeUndefined();

        await Bun.sleep(80);
        const t0 = Date.now();
        await engine.reloadPlugin("src", undefined, { cascade: true, totalTimeoutMs: 1_000 });
        expect(Date.now() - t0).toBeGreaterThanOrEqual(70);
        expect(engine.getSnapshot("src").state).toBe("active");
        expect(active).toBe(1);
        expect(peak).toBe(1);
      } finally {
        await engine.shutdownAll();
      }
    }
  });

  test("R6 P1 #2 & P2: stronger concurrent stop preserves FIFO opQueue order ahead of start/reload and honors cascade after force", async () => {
    // 1. R6 P1 #2: stopPlugin(weak) -> stopPlugin(force/cascade) -> startPlugin/reloadPlugin
    // must NEVER let the stronger stop jump behind start/reload and stop generation 2.
    for (const mode of ["weak", "strong", "cascade", "reload", "serial"] as const) {
      const engine = new PluginEngine({ logger: silentLogger });
      const trace: string[] = [];
      let gen = 0;
      engine.register(
        makePlugin({ id: "p" }, async (ctx) => {
          const i = ++gen;
          trace.push(`setup${i}`);
          ctx.onQuiesce(() => {
            trace.push(`quiesce${i}`);
          });
          ctx.onDrain(({ force }) => {
            trace.push(`drain${i}:${force}`);
          });
          await ctx.effect(() => () => {
            trace.push(`dispose${i}`);
          });
          await Bun.sleep(10);
          trace.push(`finish${i}:${ctx.signal.aborted}`);
        }),
      );
      await engine.startAll();
      try {
        const a = engine.stopPlugin("p");
        const b = engine.stopPlugin(
          "p",
          mode === "weak" ? {} : mode === "cascade" ? { cascade: true } : { force: true },
        );
        if (mode === "serial") await Promise.all([a, b]);
        const c = mode === "reload" ? engine.reloadPlugin("p") : engine.startPlugin("p");
        const ops = await Promise.allSettled([a, b, c]);
        expect(ops.map((x) => x.status)).toEqual(["fulfilled", "fulfilled", "fulfilled"]);
        expect(engine.getSnapshot("p").state).toBe("active");
        expect(gen).toBe(2);
        expect(trace.includes("dispose2")).toBe(false);
      } finally {
        await engine.shutdownAll();
      }
    }

    // 2. R6 P1 #2 + P2: force-first vs cascade-first, fault+force, parallel cascade+force, and rejected->strong->reload
    for (const mode of [
      "cascade-first",
      "force-first",
      "fault",
      "parallel",
      "strong-reload",
    ] as const) {
      const engine = new PluginEngine({ logger: silentLogger });
      let reportFault!: (err: string) => Promise<void>;
      let midVersion = 0;
      let depDisposed = 0;

      engine.register(
        makePlugin({ id: "src", provides: ["svc"] }, async (ctx) => {
          ctx.provide("svc", { v: 1 });
          reportFault = (err) => ctx.reportFault(err);
        }),
      );
      engine.register(
        makePlugin(
          { id: "mid", provides: ["child"], inject: { required: ["svc"], optional: [] } },
          async (ctx) => {
            midVersion++;
            ctx.provide("child", { v: 2 });
          },
        ),
      );
      engine.register(
        makePlugin({ id: "dep", inject: { required: ["child"], optional: [] } }, async (ctx) => {
          await ctx.effect(() => () => {
            depDisposed++;
          });
        }),
      );

      await engine.startAll();
      try {
        const strong = { cascade: true, force: true };
        const ops =
          mode === "fault"
            ? [reportFault("test"), engine.stopPlugin("mid", { force: true })]
            : mode === "parallel"
              ? [engine.stopPlugin("src", strong), engine.stopPlugin("mid", { force: true })]
              : mode === "strong-reload"
                ? [
                    engine.stopPlugin("mid"),
                    engine.stopPlugin("mid", strong),
                    engine.reloadPlugin("mid", undefined, { cascade: true }),
                  ]
                : [
                    engine.stopPlugin("mid", mode === "cascade-first" ? strong : { force: true }),
                    engine.stopPlugin("mid", mode === "cascade-first" ? { force: true } : strong),
                  ];

        const results = await Promise.allSettled(ops);
        if (mode === "strong-reload") {
          expect(results.map((r) => r.status)).toEqual(["rejected", "fulfilled", "fulfilled"]);
          expect(engine.getSnapshot("mid").state).toBe("active");
          expect(midVersion).toBe(2);
        } else {
          expect(results.map((r) => r.status)).toEqual(["fulfilled", "fulfilled"]);
          expect(engine.getSnapshot("mid").state).toBe("stopped");
        }
        expect(engine.getSnapshot("dep").state).toBe("stopped");
        expect(engine.isAcceptingWork("dep")).toBe(false);
        expect(depDisposed).toBe(1);
      } finally {
        await engine.shutdownAll();
      }
    }
  });

  test("R7 P1: stop coalescing respects start/reload opQueue boundaries and binds deadlines per stop generation", async () => {
    // 1. Stops submitted after startPlugin / reloadPlugin must never coalesce with pre-restart stops.
    for (const mode of [
      "same",
      "upgrade",
      "reload-upgrade",
      "upgrade-force",
      "reload-upgrade-force",
      "shutdown",
      "up-shutdown",
      "reload-shutdown",
      "reload-up-shutdown",
    ] as const) {
      const engine = new PluginEngine({ logger: silentLogger });
      let gen = 0;
      const trace: string[] = [];
      engine.register(
        makePlugin({ id: "aaa" }, async (ctx) => {
          await ctx.effect(() => async () => {
            await Bun.sleep(40);
          });
        }),
      );
      engine.register(
        makePlugin({ id: "probe" }, async (ctx) => {
          const i = ++gen;
          trace.push(`setup${i}`);
          await ctx.effect(() => async () => {
            await Bun.sleep(15);
            trace.push(`dispose${i}`);
          });
        }),
      );
      await engine.startAll();
      try {
        const first = engine.stopPlugin("probe");
        const extra = mode.includes("up") ? engine.stopPlugin("probe", { force: true }) : undefined;
        const restart = mode.includes("reload")
          ? engine.reloadPlugin("probe")
          : engine.startPlugin("probe");
        const last = mode.includes("shutdown")
          ? engine.shutdownAll()
          : engine.stopPlugin("probe", mode.endsWith("-force") ? { force: true } : {});

        expect(last).not.toBe(first);
        if (extra) expect(last).not.toBe(extra);

        const settled = await Promise.allSettled([first, extra, restart, last].filter(Boolean));
        expect(settled.every((r) => r.status === "fulfilled")).toBe(true);
        expect(engine.getSnapshot("probe").state).toBe("stopped");
        // Queued restart is superseded by the subsequent stop/shutdown in the same tick, so
        // doomed gen-2 setup is cleanly skipped without leaking an active instance.
        expect(gen).toBe(1);
        expect(trace).toEqual(["setup1", "dispose1"]);
      } finally {
        await engine.shutdownAll();
      }
    }

    // 2. Coalesced deadline tightening after start never leaks back to gen-1 stop,
    //    and once gen-2 is running, coalescing tightens gen-2 stop.
    {
      const engine = new PluginEngine({ logger: silentLogger });
      const observedDeadlines: Array<number | undefined> = [];
      let gen = 0;
      engine.register(
        makePlugin({ id: "probe" }, async (ctx) => {
          const current = ++gen;
          await ctx.effect(() => async () => {
            if (current === 1) await Bun.sleep(40);
            observedDeadlines.push(ctx.getShutdownDeadlineAt?.());
          });
        }),
      );
      await engine.startAll();
      try {
        const now = Date.now();
        const gen1Deadline = now + 5_000;
        const gen2TightDeadline = now + 250;
        const s1 = engine.stopPlugin("probe", { deadlineAt: gen1Deadline });
        const start = engine.startPlugin("probe");
        const s2 = engine.stopPlugin("probe", { deadlineAt: gen1Deadline });
        const s3 = engine.stopPlugin("probe", { deadlineAt: gen2TightDeadline });
        expect(s2).not.toBe(s1);
        expect(s3).toBe(s2);

        const settled = await Promise.allSettled([s1, start, s2, s3]);
        expect(settled.every((r) => r.status === "fulfilled")).toBe(true);
        expect(engine.getSnapshot("probe").state).toBe("stopped");
        expect(observedDeadlines).toEqual([gen1Deadline]);

        // Explicit start after stop settles activates gen-2 and honors coalesced tightening.
        await engine.startPlugin("probe");
        const g2Stop1 = engine.stopPlugin("probe", { deadlineAt: gen1Deadline });
        const g2Stop2 = engine.stopPlugin("probe", { deadlineAt: gen2TightDeadline });
        expect(g2Stop2).toBe(g2Stop1);
        await g2Stop2;
        expect(observedDeadlines).toEqual([gen1Deadline, gen2TightDeadline]);
      } finally {
        await engine.shutdownAll();
      }
    }
  });

  test("R7 P2: multi-level cascade and fault cascade traverse draining/stopped intermediates while protecting other active owners", async () => {
    // 1. 3-level reverse concurrent, draining, stopped, and fault matrix (src -> mid -> dep).
    for (const mode of [
      "control",
      "upstream-first",
      "mid-first",
      "mid-draining",
      "mid-stopped",
      "direct",
      "fault-draining",
      "fault-stopped",
      "fault-after-restart",
    ] as const) {
      const engine = new PluginEngine({ logger: silentLogger });
      const trace: string[] = [];
      let reportFault!: (err: string) => Promise<void>;
      for (const [id, needs, provides] of [
        ["src", [], ["svc"]],
        ["mid", ["svc"], ["child"]],
        ["dep", ["child"], []],
      ] as const) {
        engine.register(
          makePlugin(
            { id, provides: [...provides], inject: { required: [...needs], optional: [] } },
            async (ctx) => {
              if (id === "src") reportFault = (err) => ctx.reportFault(err);
              if (provides[0]) ctx.provide(provides[0], { v: 1 });
              ctx.onDrain(async () => {
                if (id === "mid") await Bun.sleep(40);
              });
              await ctx.effect(() => () => {
                trace.push(`dispose-${id}`);
              });
            },
          ),
        );
      }
      await engine.startAll();
      try {
        const strong = { cascade: true, force: true };
        const root = () =>
          mode.startsWith("fault")
            ? reportFault("test")
            : engine.stopPlugin(mode === "direct" ? "mid" : "src", strong);
        const mid = () => engine.stopPlugin("mid", { force: true });
        const first = mode === "upstream-first" ? root() : mode === "control" ? undefined : mid();
        if (mode.endsWith("draining")) await Bun.sleep(10);
        if (mode.endsWith("stopped") || mode === "direct" || mode.endsWith("restart")) await first;
        if (mode.endsWith("restart")) await engine.startPlugin("mid");
        const second = mode === "upstream-first" ? mid() : root();
        const settled = await Promise.allSettled([first, second].filter(Boolean));
        expect(settled.every((r) => r.status === "fulfilled")).toBe(true);
        expect(engine.getSnapshot("dep").state).toBe("stopped");
        expect(engine.isAcceptingWork("dep")).toBe(false);
        expect(trace).toContain("dispose-dep");
      } finally {
        await engine.shutdownAll();
      }
    }

    // 2. 4-level deep stopped intermediates (src -> mid[stopped] -> node[stopped] -> dep[active])
    //    for both cascade stop and fault cascade.
    for (const useFault of [false, true] as const) {
      const engine = new PluginEngine({ logger: silentLogger });
      let reportFault!: (err: string) => Promise<void>;
      let depDisposed = 0;
      for (const [id, needs, provides] of [
        ["src", [], ["svc"]],
        ["mid", ["svc"], ["middle"]],
        ["node", ["middle"], ["child"]],
        ["dep", ["child"], []],
      ] as const) {
        engine.register(
          makePlugin(
            { id, provides: [...provides], inject: { required: [...needs], optional: [] } },
            async (ctx) => {
              if (id === "src") reportFault = (err) => ctx.reportFault(err);
              if (provides[0]) ctx.provide(provides[0], { id });
              if (id === "dep") {
                await ctx.effect(() => () => {
                  depDisposed++;
                });
              }
            },
          ),
        );
      }
      await engine.startAll();
      try {
        await engine.stopPlugin("node", { force: true });
        await engine.stopPlugin("mid", { force: true });
        expect(engine.getSnapshot("dep").state).toBe("active");

        if (useFault) {
          await reportFault("src fault");
          expect(engine.getSnapshot("src").state).toBe("failed");
        } else {
          await engine.stopPlugin("src", { cascade: true });
          expect(engine.getSnapshot("src").state).toBe("stopped");
        }
        expect(engine.getSnapshot("dep").state).toBe("stopped");
        expect(engine.isAcceptingWork("dep")).toBe(false);
        expect(depDisposed).toBe(1);
      } finally {
        await engine.shutdownAll();
      }
    }

    // 3. Ownership protection: if another active provider owns "child", cascade through stopped mid1
    //    must NOT touch dep or mid2; diamond dependencies still stop leaf once without cycles.
    {
      const engine = new PluginEngine({ logger: silentLogger });
      let depDisposed = 0;
      engine.register(
        makePlugin({ id: "src", provides: ["svc"] }, (ctx) => {
          ctx.provide("svc", { v: 1 });
        }),
      );
      engine.register(
        makePlugin(
          { id: "mid1", provides: ["child"], inject: { required: ["svc"], optional: [] } },
          (ctx) => {
            ctx.provide("child", { owner: "mid1" });
          },
        ),
      );
      engine.register(
        makePlugin({ id: "mid2", provides: ["child"] }, (ctx) => {
          ctx.provide("child", { owner: "mid2" });
        }),
      );
      engine.register(
        makePlugin({ id: "dep", inject: { required: ["child"], optional: [] } }, async (ctx) => {
          await ctx.effect(() => () => {
            depDisposed++;
          });
        }),
      );

      await engine.startPlugin("src");
      await engine.startPlugin("mid1");
      await engine.stopPlugin("mid1", { force: true });
      await engine.startPlugin("mid2");
      await engine.startPlugin("dep");
      try {
        await engine.stopPlugin("src", { cascade: true });
        expect(engine.getSnapshot("src").state).toBe("stopped");
        expect(engine.getSnapshot("mid2").state).toBe("active");
        expect(engine.getSnapshot("dep").state).toBe("active");
        expect(depDisposed).toBe(0);
      } finally {
        await engine.shutdownAll();
      }
    }
  });

  test("R8 P1 #1 & P2: shutdownAll/stop cancels in-flight setup behind duplicate start/reload and tightens same-generation fault/rollback deadlines", async () => {
    // 1. P1 #1: Abort-only cooperative plugin must receive abort during setup even if a duplicate
    //    startPlugin() or reloadPlugin() was queued behind it before shutdownAll().
    for (const mode of ["direct", "duplicate", "reload"] as const) {
      const engine = new PluginEngine({ logger: silentLogger });
      const entered = Promise.withResolvers<void>();
      let signal!: AbortSignal;
      let starts = 0;

      engine.register(
        makePlugin({ id: "p" }, async (ctx) => {
          if (++starts === 1) {
            signal = ctx.signal;
            entered.resolve();
            await new Promise<void>((resolve) => {
              ctx.signal.addEventListener("abort", () => resolve(), { once: true });
            });
          }
        }),
      );

      const first = engine.startPlugin("p");
      await entered.promise;
      const extra =
        mode === "duplicate"
          ? engine.startPlugin("p")
          : mode === "reload"
            ? engine.reloadPlugin("p")
            : undefined;

      const watchdog = Promise.withResolvers<string>();
      const timer = setTimeout(() => watchdog.resolve("watchdog"), 800);
      const outcome = await Promise.race([
        Promise.allSettled([first, extra, engine.shutdownAll({ totalTimeoutMs: 100 })]).then(
          () => "finished",
        ),
        watchdog.promise,
      ]);
      clearTimeout(timer);

      expect(outcome).toBe("finished");
      expect(signal.aborted).toBe(true);
      expect(engine.getSnapshot("p").state).toBe("stopped");
    }

    // 2. P2: Consecutive coalesced or upgraded stops must tighten in-flight fault cleanup AND
    //    canceled startup rollback disposer deadlines immediately.
    for (const phase of ["active", "fault", "rollback"] as const) {
      for (const kind of ["direct", "coalesce", "upgrade", "global"] as const) {
        const engine = new PluginEngine({ logger: silentLogger });
        const started = Promise.withResolvers<void>();
        const disposing = Promise.withResolvers<void>();
        let reportFault!: (err: string) => Promise<void>;
        let getDeadline!: () => number | undefined;

        engine.register(
          makePlugin({ id: "p" }, async (ctx) => {
            reportFault = (err) => ctx.reportFault(err);
            getDeadline = () => ctx.getShutdownDeadlineAt?.();
            await ctx.effect(() => async () => {
              disposing.resolve();
              await Bun.sleep(450);
            });
            started.resolve();
            if (phase === "rollback") {
              await new Promise<void>((resolve) => {
                ctx.signal.addEventListener("abort", () => resolve(), { once: true });
              });
            }
          }),
        );

        const p = engine.startPlugin("p");
        await started.promise;
        if (phase !== "rollback") await p;

        const ops: Promise<unknown>[] = [p];
        if (phase === "fault") ops.push(reportFault("test"));
        if (kind !== "direct") {
          ops.push(engine.stopPlugin("p", { totalTimeoutMs: 2_500 }));
          await disposing.promise;
        }

        const t0 = Date.now();
        const finalOp =
          kind === "global"
            ? engine.shutdownAll({ totalTimeoutMs: 100 })
            : engine.stopPlugin("p", { totalTimeoutMs: 100, force: kind === "upgrade" });
        const remaining = (getDeadline() ?? Number.POSITIVE_INFINITY) - t0;
        await finalOp;
        const elapsed = Date.now() - t0;

        if (phase !== "active" || kind !== "direct") {
          expect(remaining).toBeLessThanOrEqual(150);
        }
        expect(elapsed).toBeLessThan(280);
        expect(engine.getSnapshot("p").state).toBe("stopped");
        await Promise.allSettled(ops);
      }
    }
  });

  test("R8 P1 #2: cascade and fault cascade re-verify target generation and dependency ownership at execution time", async () => {
    // 1. Hot-replacing probe v1 -> v2 (decoupled from src) while leaf is disposing, BOTH when reload
    //    finishes before leaf ends AND when reload is still draining (queued behind reload in opQueue).
    for (const mode of ["cascade", "fault", "cascade-queued", "fault-queued"] as const) {
      const engine = new PluginEngine({ logger: silentLogger });
      const leafEntered = Promise.withResolvers<void>();
      const leafRelease = Promise.withResolvers<void>();
      const probeV1Draining = Promise.withResolvers<void>();
      let reportFault!: (err: string) => Promise<void>;
      let v2Disposed = 0;

      engine.register(
        makePlugin({ id: "src", provides: ["svc"] }, (ctx) => {
          reportFault = (err) => ctx.reportFault(err);
          ctx.provide("svc", { v: 1 });
        }),
      );
      engine.register(
        makePlugin(
          {
            id: "probe",
            version: "1.0.0",
            provides: ["child"],
            inject: { required: ["svc"], optional: [] },
          },
          async (ctx) => {
            ctx.provide("child", { v: 1 });
            await ctx.effect(() => async () => {
              probeV1Draining.resolve();
              if (mode.endsWith("-queued")) await Bun.sleep(40);
            });
          },
        ),
      );
      engine.register(
        makePlugin({ id: "leaf", inject: { required: ["child"], optional: [] } }, async (ctx) => {
          await ctx.effect(() => async () => {
            leafEntered.resolve();
            await leafRelease.promise;
          });
        }),
      );

      const replacementV2 = makePlugin({ id: "probe", version: "2.0.0" }, async (ctx) => {
        await ctx.effect(() => () => {
          v2Disposed++;
        });
      });

      await engine.startAll();
      try {
        const root = mode.startsWith("fault")
          ? reportFault("src fault")
          : engine.stopPlugin("src", { cascade: true });
        await leafEntered.promise;

        const reload = engine.reloadPlugin("probe", replacementV2);
        if (mode.endsWith("-queued")) {
          await probeV1Draining.promise;
          leafRelease.resolve();
        } else {
          await reload;
          leafRelease.resolve();
        }

        const settled = await Promise.allSettled([root, reload]);
        expect(settled.map((r) => r.status)).toEqual(["fulfilled", "fulfilled"]);
        expect(engine.getSnapshot("leaf").state).toBe("stopped");
        expect(engine.getSnapshot("probe").version).toBe("2.0.0");
        expect(engine.getSnapshot("probe").state).toBe("active");
        expect(v2Disposed).toBe(0);
      } finally {
        leafRelease.resolve();
        await engine.shutdownAll();
      }
    }

    // 2. If mid is replaced with an independent mid v2 (same scope on probe v1, no longer depends on src),
    //    execution-time dependency re-verification preserves probe v1 as active.
    {
      const engine = new PluginEngine({ logger: silentLogger });
      const leafEntered = Promise.withResolvers<void>();
      const leafRelease = Promise.withResolvers<void>();
      let probeDisposed = 0;

      engine.register(
        makePlugin({ id: "src", provides: ["svc"] }, (ctx) => {
          ctx.provide("svc", { v: 1 });
        }),
      );
      engine.register(
        makePlugin(
          { id: "mid", provides: ["child"], inject: { required: ["svc"], optional: [] } },
          (ctx) => {
            ctx.provide("child", { owner: "mid-v1" });
          },
        ),
      );
      engine.register(
        makePlugin(
          { id: "probe", provides: ["sub"], inject: { required: ["child"], optional: [] } },
          async (ctx) => {
            ctx.provide("sub", { v: 1 });
            await ctx.effect(() => () => {
              probeDisposed++;
            });
          },
        ),
      );
      engine.register(
        makePlugin({ id: "leaf", inject: { required: ["sub"], optional: [] } }, async (ctx) => {
          await ctx.effect(() => async () => {
            leafEntered.resolve();
            await leafRelease.promise;
          });
        }),
      );

      await engine.startAll();
      try {
        const root = engine.stopPlugin("src", { cascade: true });
        await leafEntered.promise;
        await engine.reloadPlugin(
          "mid",
          makePlugin({ id: "mid", version: "2.0.0", provides: ["child"] }, (ctx) => {
            ctx.provide("child", { owner: "mid-v2" });
          }),
          { force: true },
        );
        leafRelease.resolve();
        await root;

        expect(engine.getSnapshot("src").state).toBe("stopped");
        expect(engine.getSnapshot("leaf").state).toBe("stopped");
        expect(engine.getSnapshot("mid").version).toBe("2.0.0");
        expect(engine.getSnapshot("mid").state).toBe("active");
        expect(engine.getSnapshot("probe").state).toBe("active");
        expect(probeDisposed).toBe(0);
      } finally {
        leafRelease.resolve();
        await engine.shutdownAll();
      }
    }
  });

  test("R9 P1 #1: shutdownAll() halts an in-flight startAll() batch before unstarted plugins activate and allows later restart", async () => {
    const engine = new PluginEngine({ logger: silentLogger });
    const gateEntered = Promise.withResolvers<void>();
    let probeStarts = 0;

    engine.register(
      makePlugin({ id: "sibling" }, async (ctx) => {
        await ctx.effect(() => async () => {
          await Bun.sleep(60);
        });
      }),
    );
    engine.register(
      makePlugin({ id: "gate" }, async (ctx) => {
        gateEntered.resolve();
        await new Promise<void>((resolve) => {
          ctx.signal.addEventListener("abort", () => resolve(), { once: true });
        });
      }),
    );
    engine.register(
      makePlugin({ id: "probe" }, () => {
        probeStarts++;
      }),
    );

    const starting = engine.startAll();
    await gateEntered.promise;
    const shuttingDown = engine.shutdownAll({ totalTimeoutMs: 250 });
    const [startRes] = await Promise.all([starting, shuttingDown]);

    expect(probeStarts).toBe(0);
    expect(startRes.started).toEqual(["sibling"]);
    expect(engine.getSnapshot("sibling").state).toBe("stopped");
    expect(engine.getSnapshot("gate").state).toBe("stopped");
    expect(engine.getSnapshot("probe").state).toBe("registered");

    // Explicit restart after shutdownAll() completes must work normally.
    await engine.startPlugin("probe");
    expect(probeStarts).toBe(1);
    expect(engine.getSnapshot("probe").state).toBe("active");
    await engine.shutdownAll();
    expect(engine.getSnapshot("probe").state).toBe("stopped");
  });

  test("R9 P1 #2 & #3: shutdownAll() skips queued starts/reloads and guarded cascade cancels in-flight setup while preserving decoupled replacements", async () => {
    // 1. P1 #2: Every generation waits on ctx.signal; shutdownAll() must complete without hanging
    //    even across duplicate start, reload, same-tick start+shutdown, reload-first, and twice.
    for (const mode of [
      "single",
      "duplicate",
      "reload",
      "same-tick",
      "reload-first",
      "twice",
    ] as const) {
      const engine = new PluginEngine({ logger: silentLogger });
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const signals: AbortSignal[] = [];

      engine.register(
        makePlugin({ id: "p", version: "1.0.0" }, async (ctx) => {
          signals.push(ctx.signal);
          entered.resolve();
          if (!ctx.signal.aborted) {
            await Promise.race([
              release.promise,
              new Promise<void>((resolve) => {
                ctx.signal.addEventListener("abort", () => resolve(), { once: true });
              }),
            ]);
          }
        }),
      );

      const ops: Promise<unknown>[] = [engine.startPlugin("p")];
      if (mode !== "same-tick") await entered.promise;
      if (mode === "duplicate" || mode === "twice") ops.push(engine.startPlugin("p"));
      if (mode === "reload" || mode === "twice") ops.push(engine.reloadPlugin("p"));
      if (mode === "reload-first") {
        ops.push(
          engine.reloadPlugin(
            "p",
            makePlugin({ id: "p", version: "2.0.0" }, () => {}),
          ),
        );
      }
      const shutdown = engine.shutdownAll({ totalTimeoutMs: 100 });
      const outcome = await Promise.race([
        shutdown.then(() => "done"),
        Bun.sleep(400).then(() => "timeout"),
      ]);
      release.resolve();
      await Promise.allSettled([...ops, shutdown]);

      expect(outcome).toBe("done");
      expect(signals.every((s) => s.aborted)).toBe(true);
      expect(engine.getSnapshot("p").state).toBe("stopped");
    }

    // 2. P1 #3: Guarded cascade and fault cascade cancel in-flight setup even when duplicate start,
    //    same-manifest reload, or decoupled replacement reload is queued behind it.
    for (const action of ["cascade", "fault"] as const) {
      for (const mode of ["single", "duplicate", "reload", "replace"] as const) {
        const engine = new PluginEngine({ logger: silentLogger });
        const entered = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        let reportFault!: (err: string) => Promise<void>;
        let v1Signal!: AbortSignal;

        engine.register(
          makePlugin({ id: "src", provides: ["svc"] }, (ctx) => {
            reportFault = (err) => ctx.reportFault(err);
            ctx.provide("svc", {});
          }),
        );
        engine.register(
          makePlugin(
            { id: "p", version: "1.0.0", inject: { required: ["svc"], optional: [] } },
            async (ctx) => {
              v1Signal = ctx.signal;
              entered.resolve();
              await Promise.race([
                release.promise,
                new Promise<void>((resolve) => {
                  ctx.signal.addEventListener("abort", () => resolve(), { once: true });
                }),
              ]);
            },
          ),
        );

        await engine.startPlugin("src");
        const first = engine.startPlugin("p");
        await entered.promise;

        const extra =
          mode === "duplicate"
            ? engine.startPlugin("p")
            : mode === "reload"
              ? engine.reloadPlugin("p")
              : mode === "replace"
                ? engine.reloadPlugin(
                    "p",
                    makePlugin({ id: "p", version: "2.0.0" }, () => {}),
                  )
                : undefined;
        const root =
          action === "cascade"
            ? engine.stopPlugin("src", { cascade: true, totalTimeoutMs: 100 })
            : reportFault("src fault");

        const outcome = await Promise.race([
          root.then(() => "done"),
          Bun.sleep(400).then(() => "timeout"),
        ]);
        release.resolve();
        await Promise.allSettled([root, first, extra].filter(Boolean));

        expect(outcome).toBe("done");
        expect(v1Signal.aborted).toBe(true);
        if (mode === "replace") {
          expect(engine.getSnapshot("p").version).toBe("2.0.0");
          expect(engine.getSnapshot("p").state).toBe("active");
        } else {
          expect(engine.isAcceptingWork("p")).toBe(false);
        }
        await engine.shutdownAll({ force: true });
      }
    }
  });

  test("R9 P2: external stop tightens an accepted guarded cascade stop without leaking across queued reload", async () => {
    // 1. Direct target, force target, upstream source, global shutdown, and coalesced follow-up
    //    all tighten an already-accepted guarded cascade/fault stop immediately.
    for (const action of ["cascade", "fault"] as const) {
      for (const mode of ["target", "force", "coalesce", "source", "global"] as const) {
        const engine = new PluginEngine({ logger: silentLogger });
        const enteredDispose = Promise.withResolvers<void>();
        let reportFault!: (err: string) => Promise<void>;
        let probeCtx!: { getShutdownDeadlineAt?: () => number | undefined };

        engine.register(
          makePlugin({ id: "src", provides: ["svc"] }, (ctx) => {
            reportFault = (err) => ctx.reportFault(err);
            ctx.provide("svc", {});
          }),
        );
        engine.register(
          makePlugin({ id: "p", inject: { required: ["svc"], optional: [] } }, async (ctx) => {
            probeCtx = ctx;
            await ctx.effect(() => async () => {
              enteredDispose.resolve();
              await Bun.sleep(450);
            });
          }),
        );

        await engine.startAll();
        const root =
          action === "cascade"
            ? engine.stopPlugin("src", { cascade: true, totalTimeoutMs: 2_500 })
            : reportFault("src fault");
        await enteredDispose.promise;

        const startedAt = Date.now();
        let follow: Promise<void>;
        if (mode === "source") {
          follow = engine.stopPlugin("src", { totalTimeoutMs: 100 });
        } else if (mode === "global") {
          follow = engine.shutdownAll({ totalTimeoutMs: 100 });
        } else if (mode === "coalesce") {
          const firstFollow = engine.stopPlugin("p", { totalTimeoutMs: 300 });
          follow = engine.stopPlugin("p", { totalTimeoutMs: 100 });
          expect(follow).toBe(firstFollow);
        } else {
          follow = engine.stopPlugin("p", { force: mode === "force", totalTimeoutMs: 100 });
        }

        const remaining =
          (probeCtx.getShutdownDeadlineAt?.() ?? Number.POSITIVE_INFINITY) - startedAt;
        await follow;
        const elapsed = Date.now() - startedAt;
        await root;

        expect(remaining).toBeGreaterThanOrEqual(0);
        expect(remaining).toBeLessThanOrEqual(150);
        expect(elapsed).toBeLessThan(280);
        expect(engine.getSnapshot("p").state).toBe("stopped");
        await engine.shutdownAll({ force: true });
      }
    }

    // 2. Cross-reload isolation: an external stop queued AFTER reloadPlugin("p", v2) must NOT
    //    tighten v1's already-accepted guarded cascade scope.
    {
      const engine = new PluginEngine({ logger: silentLogger });
      const enteredV1Dispose = Promise.withResolvers<void>();
      const releaseV1Dispose = Promise.withResolvers<void>();
      let v1Ctx!: { getShutdownDeadlineAt?: () => number | undefined };
      let v2Starts = 0;

      engine.register(
        makePlugin({ id: "src", provides: ["svc"] }, (ctx) => {
          ctx.provide("svc", {});
        }),
      );
      engine.register(
        makePlugin(
          { id: "p", version: "1.0.0", inject: { required: ["svc"], optional: [] } },
          async (ctx) => {
            v1Ctx = ctx;
            await ctx.effect(() => async () => {
              enteredV1Dispose.resolve();
              await releaseV1Dispose.promise;
            });
          },
        ),
      );

      await engine.startAll();
      const root = engine.stopPlugin("src", { cascade: true, totalTimeoutMs: 2_500 });
      await enteredV1Dispose.promise;

      const v1DeadlineBefore = v1Ctx.getShutdownDeadlineAt?.();
      expect(v1DeadlineBefore).toBeDefined();

      const reload = engine.reloadPlugin(
        "p",
        makePlugin({ id: "p", version: "2.0.0" }, () => {
          v2Starts++;
        }),
      );
      const stopV2 = engine.stopPlugin("p", { totalTimeoutMs: 50 });

      expect(v1Ctx.getShutdownDeadlineAt?.()).toBe(v1DeadlineBefore);
      releaseV1Dispose.resolve();
      await Promise.all([root, reload, stopV2]);
      expect(v2Starts).toBe(0);
      expect(engine.getSnapshot("p").version).toBe("2.0.0");
      expect(engine.getSnapshot("p").state).toBe("stopped");
    }
  });

  test("R10 P1 #1: subsequent stopPlugin() never tightens an in-flight reloadPlugin() internal stop or causes resource overlap", async () => {
    const { mkdtempSync, rmSync, unlinkSync, writeFileSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");

    for (const mode of ["immediate", "during", "coalesce", "force", "unlocked"] as const) {
      const dir = mkdtempSync(join(tmpdir(), "agentx-r10-lock-"));
      const lockFile = join(dir, "held");
      const engine = new PluginEngine({ logger: silentLogger });
      const enteredV1Dispose = Promise.withResolvers<void>();
      const v1DisposeDone = Promise.withResolvers<void>();
      let v1Ctx!: { getShutdownDeadlineAt?: () => number | undefined };
      let live = 0;
      let peak = 0;
      const events: string[] = [];

      const makeDef = (version: string) =>
        makePlugin({ id: "p", version }, async (ctx) => {
          if (version === "1.0.0") v1Ctx = ctx;
          events.push(`setup${version}`);
          await ctx.effect(() => {
            if (mode !== "unlocked") writeFileSync(lockFile, version, { flag: "wx" });
            peak = Math.max(++live, peak);
            return async () => {
              if (version === "1.0.0") {
                enteredV1Dispose.resolve();
                await Bun.sleep(240);
              }
              if (mode !== "unlocked") unlinkSync(lockFile);
              live--;
              events.push(`free${version}`);
              if (version === "1.0.0") v1DisposeDone.resolve();
            };
          });
        });

      try {
        engine.register(makeDef("1.0.0"));
        await engine.startAll();

        const startedAt = Date.now();
        const reload = engine.reloadPlugin("p", makeDef("2.0.0"), { totalTimeoutMs: 2_000 });
        if (mode !== "immediate") await enteredV1Dispose.promise;

        const before = (v1Ctx.getShutdownDeadlineAt?.() ?? 0) - startedAt;
        if (mode === "coalesce") void engine.stopPlugin("p");
        const stop = engine.stopPlugin("p", { totalTimeoutMs: 100, force: mode === "force" });
        const after = (v1Ctx.getShutdownDeadlineAt?.() ?? 0) - startedAt;

        const settled = await Promise.allSettled([reload, stop]);
        const elapsed = Date.now() - startedAt;
        await v1DisposeDone.promise;

        expect(settled.every((r) => r.status === "fulfilled")).toBe(true);
        if (mode !== "immediate") {
          expect(before).toBeGreaterThan(1_000);
          expect(after).toBeGreaterThan(1_000);
          expect(after).toBe(before);
        }
        expect(elapsed).toBeGreaterThanOrEqual(220);
        expect(peak).toBe(1);
        expect(events[0]).toBe("setup1.0.0");
        expect(events[1]).toBe("free1.0.0");
        expect(engine.getSnapshot("p").state).toBe("stopped");
      } finally {
        await engine.shutdownAll({ force: true });
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  test("R10 P1 #2, P1 #3 & P2 #2: blocks starts/reloads during shutdown, cancels queued starts on independent stopPlugin(), and bounds skipped stopped notifications", async () => {
    // 1. P1 #2: startPlugin/reloadPlugin submitted while shutdownAll() is unwinding a disposer
    //    must never reactivate the plugin after shutdownAll() settles, while post-shutdown restart works.
    for (const opsSeq of ["s", "ss", "r"] as const) {
      const engine = new PluginEngine({ logger: silentLogger });
      const enteredDispose = Promise.withResolvers<void>();
      const releaseDispose = Promise.withResolvers<void>();
      let starts = 0;

      engine.register(
        makePlugin({ id: "probe" }, async (ctx) => {
          starts++;
          await ctx.effect(() => async () => {
            enteredDispose.resolve();
            await releaseDispose.promise;
          });
        }),
      );
      await engine.startAll();

      const closing = engine.shutdownAll({ totalTimeoutMs: 500 });
      await enteredDispose.promise;
      const lateOps = [...opsSeq].map((c) =>
        c === "s" ? engine.startPlugin("probe") : engine.reloadPlugin("probe"),
      );
      releaseDispose.resolve();

      const settled = await Promise.allSettled([closing, ...lateOps]);
      expect(settled.every((r) => r.status === "fulfilled")).toBe(true);
      expect(starts).toBe(1);
      expect(engine.getSnapshot("probe").state).toBe("stopped");

      // Post-shutdown explicit restart still works normally.
      await engine.startPlugin("probe");
      expect(starts).toBe(2);
      expect(engine.getSnapshot("probe").state).toBe("active");
      await engine.shutdownAll({ force: true });
    }

    // 2. P1 #3: independent stopPlugin() cancels queued starts/reloads (with or without timeout,
    //    and even when a later startPlugin() is queued behind stopPlugin()).
    for (const mode of [
      "single",
      "duplicate",
      "reload",
      "same-tick",
      "same-tick-no-timeout",
      "reload-first",
      "twice",
      "stop-then-restart",
    ] as const) {
      const engine = new PluginEngine({ logger: silentLogger });
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const signals: AbortSignal[] = [];

      engine.register(
        makePlugin({ id: "p", version: "1.0.0" }, async (ctx) => {
          signals.push(ctx.signal);
          entered.resolve();
          if (!ctx.signal.aborted && mode !== "stop-then-restart") {
            await Promise.race([
              release.promise,
              new Promise<void>((resolve) => {
                ctx.signal.addEventListener("abort", () => resolve(), { once: true });
              }),
            ]);
          }
        }),
      );

      const ops: Promise<unknown>[] = [engine.startPlugin("p")];
      if (!mode.startsWith("same-tick") && mode !== "stop-then-restart") await entered.promise;
      if (mode === "duplicate" || mode === "twice") ops.push(engine.startPlugin("p"));
      if (mode === "reload" || mode === "twice") ops.push(engine.reloadPlugin("p"));
      if (mode === "reload-first") {
        ops.push(
          engine.reloadPlugin(
            "p",
            makePlugin({ id: "p", version: "2.0.0" }, () => {}),
          ),
        );
      }
      const stop = engine.stopPlugin(
        "p",
        mode === "same-tick-no-timeout" ? {} : { totalTimeoutMs: 100 },
      );
      const laterStart = mode === "stop-then-restart" ? engine.startPlugin("p") : undefined;

      const outcome = await Promise.race([
        stop.then(() => "done"),
        Bun.sleep(350).then(() => "timeout"),
      ]);
      release.resolve();
      await Promise.allSettled([...ops, stop, laterStart].filter(Boolean));

      expect(outcome).toBe("done");
      if (mode === "stop-then-restart") {
        expect(signals.length).toBe(1);
        expect(engine.getSnapshot("p").state).toBe("active");
        await engine.shutdownAll({ force: true });
      } else {
        expect(signals.every((s) => s.aborted)).toBe(true);
        expect(engine.getSnapshot("p").state).toBe("stopped");
      }
    }

    // 3. P2 #2: skipping a queued "registered" start during shutdownAll() bounds slow/hanging
    //    stopped state_changed listeners to the shutdown totalTimeoutMs budget.
    for (const mode of ["same-tick-slow", "same-tick-stuck"] as const) {
      const engine = new PluginEngine({ logger: silentLogger });
      engine.register(makePlugin({ id: "p" }, () => {}));
      engine.events.subscribe("plugin.state_changed", "r10-p2-2", async (ev) => {
        if ((ev as { state?: string }).state === "stopped") {
          await (mode === "same-tick-stuck" ? new Promise(() => {}) : Bun.sleep(450));
        }
      });

      const start = engine.startPlugin("p");
      const t0 = Date.now();
      await Promise.all([start, engine.shutdownAll({ totalTimeoutMs: 100 })]);
      const elapsed = Date.now() - t0;

      expect(elapsed).toBeLessThan(250);
      expect(engine.getSnapshot("p").state).toBe("stopped");
    }
  });

  test("R10 P2 #1: guarded cascade and fault cascade release upstream once old scope is retired by decoupled slow-init replacement", async () => {
    for (const action of ["cascade", "fault"] as const) {
      const engine = new PluginEngine({ logger: silentLogger });
      const enteredV1 = Promise.withResolvers<void>();
      const enteredV2 = Promise.withResolvers<void>();
      const releaseV2 = Promise.withResolvers<void>();
      let reportFault!: (err: string) => Promise<void>;
      let v1Signal!: AbortSignal;
      let v2Signal: AbortSignal | undefined;

      engine.register(
        makePlugin({ id: "src", provides: ["svc"] }, (ctx) => {
          reportFault = (err) => ctx.reportFault(err);
          ctx.provide("svc", {});
        }),
      );
      engine.register(
        makePlugin(
          { id: "p", version: "1.0.0", inject: { required: ["svc"], optional: [] } },
          async (ctx) => {
            v1Signal = ctx.signal;
            enteredV1.resolve();
            await new Promise<void>((resolve) => {
              ctx.signal.addEventListener("abort", () => resolve(), { once: true });
            });
          },
        ),
      );

      await engine.startPlugin("src");
      const first = engine.startPlugin("p");
      await enteredV1.promise;

      const replace = engine.reloadPlugin(
        "p",
        makePlugin({ id: "p", version: "2.0.0" }, async (ctx) => {
          v2Signal = ctx.signal;
          enteredV2.resolve();
          await releaseV2.promise;
        }),
      );

      const t0 = Date.now();
      const root =
        action === "cascade"
          ? engine.stopPlugin("src", { cascade: true, totalTimeoutMs: 100 })
          : reportFault("src fault");

      const outcome = await Promise.race([
        root.then(() => "done"),
        Bun.sleep(350).then(() => "timeout"),
      ]);
      const upstreamMs = Date.now() - t0;

      expect(outcome).toBe("done");
      expect(upstreamMs).toBeLessThan(250);
      expect(v1Signal.aborted).toBe(true);
      await enteredV2.promise;
      expect(v2Signal?.aborted).toBe(false);
      expect(engine.isAcceptingWork("src")).toBe(false);
      expect(engine.getSnapshot("src").state).toBe(action === "cascade" ? "stopped" : "failed");

      releaseV2.resolve();
      const settled = await Promise.allSettled([first, replace, root]);
      expect(settled.every((r) => r.status === "fulfilled")).toBe(true);
      expect(engine.getSnapshot("p").version).toBe("2.0.0");
      expect(engine.getSnapshot("p").state).toBe("active");
      await engine.shutdownAll({ force: true });
    }
  });

  test("R11 P1 #1 & P2 #3: eliminates start admission microtask gap, blocks canceled setup() side effects, and scales O(n) for alternating start/stop queues", async () => {
    const { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = await import(
      "node:fs"
    );
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");

    // 1. P1 #1A: 0, 1, and 2 microtasks between startPlugin() and stopPlugin()/shutdownAll()
    //    must never deadlock a cooperative setup() waiting on ctx.signal.
    for (const action of ["shutdown", "stop"] as const) {
      for (const ticks of [0, 1, 2] as const) {
        const engine = new PluginEngine({ logger: silentLogger });
        const release = Promise.withResolvers<void>();
        const signals: AbortSignal[] = [];

        engine.register(
          makePlugin({ id: "p" }, async (ctx) => {
            signals.push(ctx.signal);
            if (!ctx.signal.aborted) {
              await Promise.race([
                release.promise,
                new Promise<void>((resolve) => {
                  ctx.signal.addEventListener("abort", () => resolve(), { once: true });
                }),
              ]);
            }
          }),
        );

        const starting = engine.startPlugin("p");
        for (let i = 0; i < ticks; i++) await Promise.resolve();
        const stopping =
          action === "shutdown"
            ? engine.shutdownAll({ totalTimeoutMs: 100 })
            : engine.stopPlugin("p", { totalTimeoutMs: 100 });

        const outcome = await Promise.race([
          stopping.then(() => "done"),
          Bun.sleep(300).then(() => "timeout"),
        ]);
        release.resolve();
        await Promise.allSettled([starting, stopping]);

        expect(outcome).toBe("done");
        expect(signals.every((s) => s.aborted)).toBe(true);
        expect(engine.getSnapshot("p").state).toBe("stopped");
      }
    }

    // 2. P1 #1B: stop/shutdown during starting state_changed notification must prevent setup()
    //    from ever running or producing side effects.
    for (const mode of ["control", "shutdown", "stop"] as const) {
      const dir = mkdtempSync(join(tmpdir(), "agentx-r11-pre-"));
      const sideEffectFile = join(dir, "entered.json");
      const engine = new PluginEngine({ logger: silentLogger });
      const enteredStarting = Promise.withResolvers<void>();
      const releaseStarting = Promise.withResolvers<void>();

      engine.register(
        makePlugin({ id: "p" }, (ctx) => {
          writeFileSync(sideEffectFile, JSON.stringify({ aborted: ctx.signal.aborted }));
        }),
      );
      engine.events.subscribe("plugin.state_changed", "r11-pre", async (ev) => {
        if ((ev as { state?: string }).state === "starting") {
          enteredStarting.resolve();
          await releaseStarting.promise;
        }
      });

      try {
        const starting = engine.startPlugin("p");
        await enteredStarting.promise;
        const stopping =
          mode === "shutdown"
            ? engine.shutdownAll({ totalTimeoutMs: 100 })
            : mode === "stop"
              ? engine.stopPlugin("p", { totalTimeoutMs: 100 })
              : undefined;
        releaseStarting.resolve();
        await Promise.allSettled([starting, stopping].filter(Boolean));

        if (mode === "control") {
          expect(existsSync(sideEffectFile)).toBe(true);
          expect(JSON.parse(readFileSync(sideEffectFile, "utf8"))).toEqual({ aborted: false });
          expect(engine.getSnapshot("p").state).toBe("active");
        } else {
          expect(existsSync(sideEffectFile)).toBe(false);
          expect(engine.getSnapshot("p").state).toBe("stopped");
        }
      } finally {
        await engine.shutdownAll({ force: true });
        rmSync(dir, { recursive: true, force: true });
      }
    }

    // 3. P2 #3: alternating start/stop pairs scale linearly (O(n)) instead of O(n^2) filtering.
    const measurePairs = async (pairs: number): Promise<number> => {
      const engine = new PluginEngine({ logger: silentLogger });
      engine.register(makePlugin({ id: "p" }, () => {}));
      const t0 = performance.now();
      const ops: Promise<void>[] = [];
      for (let i = 0; i < pairs; i++) {
        ops.push(engine.startPlugin("p"), engine.stopPlugin("p"));
      }
      await Promise.all(ops);
      expect(engine.getSnapshot("p").state).toBe("stopped");
      return performance.now() - t0;
    };
    await measurePairs(200); // warmup
    const t2000 = await measurePairs(2_000);
    const t8000 = await measurePairs(8_000);
    // O(n^2) previously took ~1400-1600ms for 8000 pairs (~12x-16x over 2000); O(n) stays < 350ms.
    expect(t8000).toBeLessThan(400);
    expect(t8000).toBeLessThan(Math.max(t2000 * 8, 120));
  });

  test("R11 P1 #2 & P2 #1: bounds hanging active state_changed during stop/shutdown without polluting scope deadline, and avoids opQueue self-deadlock in draining listeners", async () => {
    const { existsSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");

    // 1. P1 #2A: hanging active state_changed listener must not stall shutdownAll() or stopPlugin(),
    //    and a rejected stopPlugin() during hanging active listener must not pollute scope.shutdownDeadline.
    for (const mode of ["shutdown", "stop", "rejected-stop"] as const) {
      const engine = new PluginEngine({ logger: silentLogger });
      const activeEntered = Promise.withResolvers<void>();
      const releaseActive = Promise.withResolvers<void>();
      let cleaned = false;

      engine.register(
        makePlugin({ id: "p", provides: mode === "rejected-stop" ? ["svc"] : [] }, (ctx) => {
          if (mode === "rejected-stop") ctx.provide("svc", {});
          ctx.effect(() => async () => {
            await Bun.sleep(40);
            cleaned = true;
          });
        }),
      );
      if (mode === "rejected-stop") {
        engine.register(
          makePlugin({ id: "c", inject: { required: ["svc"], optional: [] } }, () => {}),
        );
      }

      engine.events.subscribe("plugin.state_changed", "r11-active-hang", async (ev) => {
        const payload = ev as { pluginId?: string; state?: string };
        if (payload.pluginId === "p" && payload.state === "active") {
          activeEntered.resolve();
          await releaseActive.promise;
        }
      });

      const starting = engine.startPlugin("p");
      await activeEntered.promise;

      if (mode === "rejected-stop") {
        // Start dependent c while p is already active (service provided) but active listener is still paused.
        await engine.startPlugin("c");
        const t0 = Date.now();
        await expect(engine.stopPlugin("p", { totalTimeoutMs: 50 })).rejects.toThrow(/dependents/i);
        expect(Date.now() - t0).toBeLessThan(200);
        await starting;
        // Later normal stop after dependent stops must still get full cleanup budget (no polluted 50ms deadline).
        await engine.stopPlugin("c");
        await engine.stopPlugin("p");
        expect(cleaned).toBe(true);
        expect(engine.getSnapshot("p").state).toBe("stopped");
      } else {
        const t0 = Date.now();
        const stopping =
          mode === "shutdown"
            ? engine.shutdownAll({ totalTimeoutMs: 200 })
            : engine.stopPlugin("p", { totalTimeoutMs: 200 });
        const outcome = await Promise.race([
          stopping.then(() => "done"),
          Bun.sleep(300).then(() => "timeout"),
        ]);
        const elapsed = Date.now() - t0;
        releaseActive.resolve();
        await Promise.allSettled([starting, stopping]);

        expect(outcome).toBe("done");
        expect(elapsed).toBeLessThan(250);
        expect(cleaned).toBe(true);
        expect(engine.getSnapshot("p").state).toBe("stopped");
      }
      releaseActive.resolve();
      await engine.shutdownAll({ force: true });
    }

    // 2. P2 #1: awaiting startPlugin()/reloadPlugin() inside a draining state_changed listener
    //    during shutdownAll() must not self-deadlock on record.opQueue.
    for (const op of ["start", "reload"] as const) {
      const dir = mkdtempSync(join(tmpdir(), `agentx-r11-reenter-${op}-`));
      const lockFile = join(dir, "plugin.lock");
      const engine = new PluginEngine({ logger: silentLogger });
      let disposed = false;

      engine.register(
        makePlugin({ id: "p" }, (ctx) => {
          writeFileSync(lockFile, "locked", { flag: "wx" });
          ctx.effect(() => async () => {
            await Bun.sleep(60);
            unlinkSync(lockFile);
            disposed = true;
          });
        }),
      );

      engine.events.subscribe("plugin.state_changed", "r11-reenter", async (ev) => {
        const payload = ev as { pluginId?: string; state?: string };
        if (payload.pluginId === "p" && payload.state === "draining") {
          if (op === "start") {
            await engine.startPlugin("p");
          } else {
            await engine.reloadPlugin("p");
          }
        }
      });

      try {
        await engine.startPlugin("p");
        const t0 = Date.now();
        await engine.shutdownAll({ totalTimeoutMs: 200 });
        const elapsed = Date.now() - t0;

        expect(elapsed).toBeLessThan(170);
        expect(disposed).toBe(true);
        expect(existsSync(lockFile)).toBe(false);
        expect(engine.getSnapshot("p").state).toBe("stopped");
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  test("R11 P2 #2: queued reloadPlugin() internal stop inherits active shutdownAll() deadline without relaxing ordinary stopPlugin() isolation", async () => {
    for (const mode of ["before", "queued"] as const) {
      const engine = new PluginEngine({ logger: silentLogger });
      let starts = 0;

      engine.register(
        makePlugin({ id: "p" }, (ctx) => {
          starts++;
          ctx.effect(() => async () => {
            await Bun.sleep(2_000);
          });
        }),
      );

      await engine.startPlugin("p");
      const queuedHead = mode === "queued" ? engine.startPlugin("p") : undefined;

      const reloading = engine.reloadPlugin("p", undefined, { totalTimeoutMs: 2_000 });
      const t0 = Date.now();
      const shuttingDown = engine.shutdownAll({ totalTimeoutMs: 100 });
      await Promise.allSettled([queuedHead, reloading, shuttingDown].filter(Boolean));
      const elapsed = Date.now() - t0;

      expect(elapsed).toBeLessThan(300);
      expect(starts).toBe(1);
      expect(engine.getSnapshot("p").state).toBe("stopped");
    }
  });

  test("R12 P1 & P2: unblocks active state_changed on runtime faults, re-entrant fault listeners, and pre-queued reloads while preserving generation isolation", async () => {
    // 1. P1A: runtime fault during blocked active listener cascades dependent and ignores stale scope faults
    {
      const engine = new PluginEngine({ logger: silentLogger });
      const activeEntered = Promise.withResolvers<void>();
      const releaseActive = Promise.withResolvers<void>();
      let faultV1: ((err: string) => Promise<void>) | undefined;
      let depCleaned = false;

      engine.register(
        makePlugin({ id: "src", provides: ["svc"] }, (ctx) => {
          if (!faultV1) faultV1 = (err) => ctx.reportFault(err);
          ctx.provide("svc", {});
        }),
      );
      engine.register(
        makePlugin({ id: "dep", inject: { required: ["svc"], optional: [] } }, (ctx) => {
          ctx.effect(() => () => {
            depCleaned = true;
          });
        }),
      );
      engine.events.subscribe("plugin.state_changed", "r12-fault-hang", async (ev) => {
        const payload = ev as { pluginId?: string; state?: string };
        if (payload.pluginId === "src" && payload.state === "active") {
          activeEntered.resolve();
          await releaseActive.promise;
        }
      });

      const starting = engine.startPlugin("src");
      await activeEntered.promise;
      await engine.startPlugin("dep");

      const t0 = Date.now();
      expect(faultV1).toBeDefined();
      const faultPromise = faultV1 ? faultV1("fatal") : Promise.resolve();
      const outcome = await Promise.race([
        faultPromise.then(() => "done"),
        Bun.sleep(250).then(() => "timeout"),
      ]);
      const elapsed = Date.now() - t0;
      releaseActive.resolve();
      await Promise.allSettled([starting, faultPromise]);

      expect(outcome).toBe("done");
      expect(elapsed).toBeLessThan(150);
      expect(depCleaned).toBe(true);
      expect(engine.getSnapshot("src").state).toBe("failed");
      expect(engine.getSnapshot("dep").state).toBe("stopped");

      // Stale v1 reportFault during v2's active notification must NOT abort v2's active listener.
      const v2Entered = Promise.withResolvers<void>();
      const releaseV2 = Promise.withResolvers<void>();
      let v2ListenerCompleted = false;
      engine.events.subscribe("plugin.state_changed", "r12-v2-check", async (ev) => {
        const payload = ev as { pluginId?: string; state?: string };
        if (payload.pluginId === "src" && payload.state === "active") {
          v2Entered.resolve();
          await releaseV2.promise;
          v2ListenerCompleted = true;
        }
      });
      const v2Start = engine.startPlugin("src");
      await v2Entered.promise;
      await (faultV1 ? faultV1("stale-fault") : Promise.resolve());
      const earlyCheck = await Promise.race([
        v2Start.then(() => "finished-early"),
        Bun.sleep(40).then(() => "still-waiting"),
      ]);
      expect(earlyCheck).toBe("still-waiting");
      releaseV2.resolve();
      await v2Start;
      expect(v2ListenerCompleted).toBe(true);
      expect(engine.getSnapshot("src").state).toBe("active");
      await engine.shutdownAll({ force: true });
    }

    // 2. P1B: active listener directly awaiting ctx.reportFault() must not self-deadlock
    {
      const engine = new PluginEngine({ logger: silentLogger });
      let reportFault!: (err: string) => Promise<void>;
      const listenerSettled = Promise.withResolvers<void>();
      engine.register(
        makePlugin({ id: "p" }, (ctx) => {
          reportFault = (err) => ctx.reportFault(err);
        }),
      );
      engine.events.subscribe("plugin.state_changed", "r12-reentrant-fault", async (ev) => {
        const payload = ev as { pluginId?: string; state?: string };
        if (payload.pluginId === "p" && payload.state === "active") {
          await reportFault("listener-fault");
          listenerSettled.resolve();
        }
      });

      const outcome = await Promise.race([
        Promise.all([engine.startPlugin("p"), listenerSettled.promise]).then(() => "done"),
        Bun.sleep(250).then(() => "timeout"),
      ]);
      expect(outcome).toBe("done");
      expect(engine.getSnapshot("p").state).toBe("failed");
      await engine.shutdownAll({ force: true });
    }

    // 3. P2: reloadPlugin queued during setup() unblocks gen-1 active listener (including cyclic await)
    //    without aborting gen-2's own active listener
    {
      const engine = new PluginEngine({ logger: silentLogger });
      const setupEntered = Promise.withResolvers<void>();
      const releaseSetup = Promise.withResolvers<void>();
      const v2ActiveEntered = Promise.withResolvers<void>();
      const releaseV2Active = Promise.withResolvers<void>();
      let starts = 0;
      let activeCount = 0;
      let v2ActiveCompleted = false;
      let queuedReload!: Promise<void>;

      engine.register(
        makePlugin({ id: "p" }, async () => {
          if (++starts === 1) {
            setupEntered.resolve();
            await releaseSetup.promise;
          }
        }),
      );
      engine.events.subscribe("plugin.state_changed", "r12-prequeued-reload", async (ev) => {
        const payload = ev as { pluginId?: string; state?: string };
        if (payload.pluginId !== "p" || payload.state !== "active") return;
        activeCount++;
        if (activeCount === 1) {
          // Deterministic cycle if gen-1 active notification doesn't unblock for queued reload
          await queuedReload;
        } else {
          v2ActiveEntered.resolve();
          await releaseV2Active.promise;
          v2ActiveCompleted = true;
        }
      });

      const firstStart = engine.startPlugin("p");
      await setupEntered.promise;
      queuedReload = engine.reloadPlugin("p", undefined, { totalTimeoutMs: 180 });
      releaseSetup.resolve();

      await v2ActiveEntered.promise;
      // Gen-2 active listener must NOT be aborted by gen-1's reload
      const v2Premature = await Promise.race([
        queuedReload.then(() => "aborted-early"),
        Bun.sleep(40).then(() => "waiting-normally"),
      ]);
      expect(v2Premature).toBe("waiting-normally");
      releaseV2Active.resolve();

      await Promise.all([firstStart, queuedReload]);
      expect(starts).toBe(2);
      expect(v2ActiveCompleted).toBe(true);
      expect(engine.getSnapshot("p").state).toBe("active");
      await engine.shutdownAll({ force: true });
    }
  });

  test("R13 P1 #1 & #2: isolates queued FaultOperation per generation and prevents pre-reload faults from tightening reload v1 stop deadlines", async () => {
    const { existsSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");

    // 1. P1 #1A: stale queued v1 fault must NOT swallow v2/v3 faults, must NOT reject healthy v2 dependents,
    //    must preserve same-gen fault coalescing, and must not deadlock v2 active listener awaiting reportFault.
    {
      const engine = new PluginEngine({ logger: silentLogger });
      const faults: Array<(err: string) => Promise<void>> = [];
      const disposed: string[] = [];
      let gen = 0;

      const makeGenPlugin = (version: string) =>
        makePlugin({ id: "p", version, provides: ["svc"] }, (ctx) => {
          const id = `v${++gen}`;
          faults.push((err) => ctx.reportFault(err));
          ctx.provide("svc", { id });
          ctx.effect(() => () => {
            disposed.push(id);
          });
        });

      engine.register(makeGenPlugin("1.0.0"));
      engine.register(
        makePlugin({ id: "dep", inject: { required: ["svc"], optional: [] } }, () => {}),
      );

      await engine.startPlugin("p");
      const v2Active = Promise.withResolvers<void>();
      let v2FaultPromise: Promise<void> | undefined;
      let v2FaultDup: Promise<void> | undefined;
      let depStartedWhileV2Active = false;

      engine.events.subscribe("plugin.state_changed", "r13-v2-fault", async (ev) => {
        const payload = ev as { pluginId?: string; state?: string };
        if (payload.pluginId === "p" && payload.state === "active" && gen === 2) {
          // Healthy v2 must allow dependent startup even though v1's fault is still queued behind reload
          await engine.startPlugin("dep");
          depStartedWhileV2Active = engine.getSnapshot("dep").state === "active";
          const f2 = faults[1];
          if (f2) {
            v2FaultPromise = f2("v2 failure");
            v2FaultDup = f2("v2 duplicate");
            await v2FaultPromise;
          }
          v2Active.resolve();
        }
      });

      const reload = engine.reloadPlugin("p", makeGenPlugin("2.0.0"));
      const f1 = faults[0];
      expect(f1).toBeDefined();
      const oldFault = f1 ? f1("v1 failure") : Promise.resolve();

      const outcome = await Promise.race([
        Promise.all([reload, oldFault, v2Active.promise]).then(() => "done"),
        Bun.sleep(300).then(() => "timeout"),
      ]);

      expect(outcome).toBe("done");
      expect(depStartedWhileV2Active).toBe(true);
      expect(v2FaultPromise).toBeDefined();
      expect(v2FaultPromise).not.toBe(oldFault);
      expect(v2FaultDup).toBe(v2FaultPromise);
      expect(disposed).toEqual(["v1", "v2"]);
      expect(engine.getSnapshot("p").state).toBe("failed");
      expect(engine.getSnapshot("dep").state).toBe("stopped");
      await engine.shutdownAll({ force: true });
    }

    // 2. P1 #2: queued v1 fault behind reloadV2 must NOT let subsequent reloadV3/stopPlugin
    //    tighten v1's disposer deadline or cause exclusive-lock EEXIST / resource peak > 1.
    for (const action of ["stop", "reload", "same-tick-reload"] as const) {
      const dir = mkdtempSync(join(tmpdir(), `agentx-r13-lock-${action}-`));
      const lockFile = join(dir, "exclusive.lock");
      const engine = new PluginEngine({ logger: silentLogger });
      const enteredV1Dispose = Promise.withResolvers<void>();
      let faultV1: ((err: string) => Promise<void>) | undefined;
      let activeResources = 0;
      let peakResources = 0;
      let remainingAfterFollowup: number | undefined;

      const makeLockedPlugin = (version: string, disposeMs: number) =>
        makePlugin({ id: "p", version }, (ctx) => {
          writeFileSync(lockFile, version, { flag: "wx" });
          activeResources++;
          peakResources = Math.max(peakResources, activeResources);
          if (version === "1.0.0") faultV1 = (err) => ctx.reportFault(err);
          ctx.effect(() => async () => {
            if (version === "1.0.0") enteredV1Dispose.resolve();
            if (disposeMs > 0) await Bun.sleep(disposeMs);
            if (existsSync(lockFile)) unlinkSync(lockFile);
            activeResources--;
          });
        });

      engine.register(makeLockedPlugin("1.0.0", 240));
      try {
        await engine.startPlugin("p");
        const reloadV2 = engine.reloadPlugin("p", makeLockedPlugin("2.0.0", 0), {
          totalTimeoutMs: 2_000,
        });
        const oldFault = faultV1 ? faultV1("old failure") : Promise.resolve();

        let followup: Promise<void>;
        if (action === "same-tick-reload") {
          followup = engine.reloadPlugin("p", makeLockedPlugin("3.0.0", 0), {
            totalTimeoutMs: 80,
          });
        } else {
          await enteredV1Dispose.promise;
          followup =
            action === "stop"
              ? engine.stopPlugin("p", { totalTimeoutMs: 80 })
              : engine.reloadPlugin("p", makeLockedPlugin("3.0.0", 0), {
                  totalTimeoutMs: 80,
                });
        }

        const t0 = Date.now();
        const settled = await Promise.allSettled([reloadV2, oldFault, followup]);
        remainingAfterFollowup = Date.now() - t0;

        expect(settled.every((r) => r.status === "fulfilled")).toBe(true);
        expect(peakResources).toBe(1);
        expect(remainingAfterFollowup).toBeGreaterThanOrEqual(200);
        expect(engine.getSnapshot("p").state).toBe(action === "stop" ? "stopped" : "active");
      } finally {
        await engine.shutdownAll({ force: true });
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  test("R14 P1 & P2: isolates stop+start generation boundaries from queued faults and restores same-scope sync deadline after rejected reload", async () => {
    const { mkdtempSync, rmSync, unlinkSync, writeFileSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");

    // 1. P1: stop(v1, 2000ms) -> start(v2) -> fault(v1) -> reload/stop/coalesce(80ms)
    //    must keep v1's 2000ms cleanup budget intact (zero EEXIST, peak 1, sequential free order).
    for (const mode of ["reload-lock", "reload-unlocked", "stop-coalesce"] as const) {
      const withLock = mode === "reload-lock";
      const dir = mkdtempSync(join(tmpdir(), `agentx-r14-${mode}-`));
      const lockPath = join(dir, "resource.lock");
      const engine = new PluginEngine({ logger: silentLogger });
      const enteredV1Dispose = Promise.withResolvers<void>();
      const events: string[] = [];
      let gen = 0;
      let live = 0;
      let peak = 0;
      let reportV1!: (err: string) => Promise<void>;
      let deadlineV1!: () => number | undefined;

      engine.register(
        makePlugin({ id: "p" }, async (ctx) => {
          const id = ++gen;
          if (id === 1) {
            reportV1 = (err) => ctx.reportFault(err);
            deadlineV1 = () => ctx.getShutdownDeadlineAt?.();
          }
          await ctx.effect(() => {
            if (withLock) writeFileSync(lockPath, String(id), { flag: "wx" });
            events.push(`setup${id}`);
            peak = Math.max(peak, ++live);
            return async () => {
              if (id === 1) {
                enteredV1Dispose.resolve();
                await Bun.sleep(220);
              }
              if (withLock) unlinkSync(lockPath);
              live--;
              events.push(`free${id}`);
            };
          });
        }),
      );

      try {
        await engine.startPlugin("p");
        const firstStop = engine.stopPlugin("p", { totalTimeoutMs: 2_000 });
        const restart = engine.startPlugin("p");
        const oldFault = reportV1("v1 failure");
        await enteredV1Dispose.promise;

        const beforeDeadline = deadlineV1();
        const t0 = Date.now();
        const followups =
          mode === "stop-coalesce"
            ? [engine.stopPlugin("p"), engine.stopPlugin("p", { totalTimeoutMs: 80 })]
            : [engine.reloadPlugin("p", undefined, { totalTimeoutMs: 80 })];
        const afterDeadline = deadlineV1();

        const settled = await Promise.allSettled([firstStop, restart, oldFault, ...followups]);
        const elapsed = Date.now() - t0;

        expect(settled.every((r) => r.status === "fulfilled")).toBe(true);
        expect(afterDeadline).toBe(beforeDeadline);
        expect(peak).toBe(1);
        expect(elapsed).toBeGreaterThanOrEqual(190);
        if (mode === "stop-coalesce") {
          expect(events).toEqual(["setup1", "free1"]);
          expect(engine.getSnapshot("p").state).toBe("stopped");
        } else {
          expect(events).toEqual(["setup1", "free1", "setup2", "free2", "setup3"]);
          expect(engine.getSnapshot("p").state).toBe("active");
        }
      } finally {
        await engine.shutdownAll({ force: true });
        rmSync(dir, { recursive: true, force: true });
      }
    }

    // 2. P2: rejected reloadPlugin() clears pendingActivationSeq so a later same-scope fault
    //    synchronously receives stopPlugin() deadline tightening and notifies listeners.
    {
      const engine = new PluginEngine({ logger: silentLogger });
      let reportFault!: (err: string) => Promise<void>;
      let getDeadline!: () => number | undefined;
      let notifyCount = 0;

      engine.register(
        makePlugin({ id: "p", provides: ["svc"] }, async (ctx) => {
          reportFault = (err) => ctx.reportFault(err);
          getDeadline = () => ctx.getShutdownDeadlineAt?.();
          ctx.provide("svc", {});
          await ctx.effect(
            () =>
              ctx.onShutdownDeadlineChange?.(() => {
                notifyCount++;
              }) ?? (() => {}),
          );
        }),
      );
      engine.register(
        makePlugin({ id: "d", inject: { required: ["svc"], optional: [] } }, () => {}),
      );

      await engine.startAll();
      await expect(engine.reloadPlugin("p")).rejects.toThrow("active dependents");
      await engine.stopPlugin("d");
      expect(getDeadline()).toBeUndefined();

      const fault = reportFault("same-scope failure");
      const targetDeadline = Date.now() + 100;
      const stop = engine.stopPlugin("p", { deadlineAt: targetDeadline });
      const syncSnapshot = [getDeadline(), notifyCount];
      await Promise.all([fault, stop]);

      expect(syncSnapshot).toEqual([targetDeadline, 1]);
      expect(engine.getSnapshot("p").state).toBe("stopped");
      await engine.shutdownAll({ force: true });
    }
  });
});

describe("R15 global shutdown of queued stops", () => {
  for (const mode of [
    "restart",
    "restart-fault",
    "duplicate-restart-fault",
    "shorter-stop",
  ] as const) {
    test(`applies the earliest deadline to a queued stop across ${mode}`, async () => {
      const engine = new PluginEngine({ logger: silentLogger });
      const release = Promise.withResolvers<void>();
      let observed: number | undefined;
      let fault!: (error: string) => Promise<void>;
      let starts = 0;
      engine.register(
        makePlugin({ id: "p" }, async (ctx) => {
          starts++;
          fault = ctx.reportFault;
          await ctx.effect(() => async () => {
            observed = ctx.getShutdownDeadlineAt?.();
            await release.promise;
          });
        }),
      );
      await engine.startPlugin("p");
      const now = Date.now();
      const stopAt = now + (mode === "shorter-stop" ? 60 : 2000);
      const shutdownAt = now + 100;
      const operations: Promise<void>[] = [];
      if (mode === "duplicate-restart-fault") operations.push(engine.startPlugin("p"));
      operations.push(engine.stopPlugin("p", { deadlineAt: stopAt }), engine.startPlugin("p"));
      if (mode !== "restart") operations.push(fault("fatal"));
      operations.push(engine.shutdownAll({ deadlineAt: shutdownAt }));
      const all = Promise.all(operations);
      const timer = setTimeout(() => release.resolve(), 450);
      try {
        await all;
        expect(observed).toBe(Math.min(stopAt, shutdownAt));
        expect(Date.now() - now).toBeLessThan(300);
        expect(starts).toBe(1);
        expect(engine.getSnapshot("p").state).toBe("stopped");
      } finally {
        clearTimeout(timer);
        release.resolve();
        await Promise.allSettled(operations);
      }
    });
  }

  test("M3 Batch 8 R1 P1 #4: startAll({ skipIds }) ignores missing deps of skipped plugins while still blocking enabled consumers of skipped providers", async () => {
    const engine = new PluginEngine({ logger: silentLogger });
    let consumerActivated = false;

    engine.register(makePlugin({ id: "healthy" }, async () => {}));
    engine.register(
      makePlugin(
        { id: "disabled-broken", inject: { required: ["nonexistent-svc"], optional: [] } },
        async () => {},
      ),
    );
    engine.register(
      makePlugin({ id: "disabled-provider", provides: ["svc.disabled"] }, async (ctx) => {
        ctx.provide("svc.disabled", { ok: true });
      }),
    );
    engine.register(
      makePlugin(
        { id: "enabled-consumer", inject: { required: ["svc.disabled"], optional: [] } },
        async () => {
          consumerActivated = true;
        },
      ),
    );

    const res = await engine.startAll({
      skipIds: new Set(["disabled-broken", "disabled-provider"]),
    });

    expect(res.started).toEqual(["healthy"]);
    expect(res.failed.map((f) => f.id)).toEqual(["enabled-consumer"]);
    expect(consumerActivated).toBe(false);
    expect(engine.getSnapshot("healthy").state).toBe("active");
    expect(engine.getSnapshot("disabled-broken").state).toBe("registered");
    expect(engine.getSnapshot("disabled-provider").state).toBe("registered");
    expect(engine.getSnapshot("enabled-consumer").state).toBe("failed");

    await engine.shutdownAll();
  });

  test("M3 Batch 8 R2 P1 #1 & P2 #1: disabled missing-dep plugin never breaks shutdownAll order, and disabled duplicate provider never reorders enabled provider ahead of consumer", async () => {
    // 1. P2 #1: consumer -> provider -> disabled (all declaring/using svc)
    const engine1 = new PluginEngine({ logger: silentLogger });
    const startSeq: string[] = [];
    engine1.register(
      makePlugin({ id: "consumer", inject: { required: ["svc"], optional: [] } }, async () => {
        startSeq.push("consumer");
      }),
    );
    engine1.register(
      makePlugin({ id: "provider", provides: ["svc"] }, async (ctx) => {
        startSeq.push("provider");
        ctx.provide("svc", { from: "provider" });
      }),
    );
    engine1.register(
      makePlugin({ id: "disabled-dup", provides: ["svc"] }, async (ctx) => {
        startSeq.push("disabled-dup");
        ctx.provide("svc", { from: "disabled" });
      }),
    );

    const startRes = await engine1.startAll({ skipIds: new Set(["disabled-dup"]) });
    expect(startRes.failed).toEqual([]);
    expect(startSeq).toEqual(["provider", "consumer"]);
    expect(engine1.getSnapshot("consumer").state).toBe("active");
    await engine1.shutdownAll();

    // 2. P1 #1: independent -> consumer (requires svc) -> provider (provides svc) -> disabled (requires absent)
    const engine2 = new PluginEngine({ logger: silentLogger });
    const stopSeq: string[] = [];
    engine2.register(
      makePlugin({ id: "independent" }, async (ctx) => {
        await ctx.effect(() => () => {
          stopSeq.push("independent");
        });
      }),
    );
    engine2.register(
      makePlugin({ id: "consumer", inject: { required: ["svc"], optional: [] } }, async (ctx) => {
        await ctx.effect(() => () => {
          stopSeq.push("consumer");
        });
      }),
    );
    engine2.register(
      makePlugin({ id: "provider", provides: ["svc"] }, async (ctx) => {
        ctx.provide("svc", { ok: true });
        await ctx.effect(() => () => {
          stopSeq.push("provider");
        });
      }),
    );
    engine2.register(
      makePlugin(
        { id: "disabled-missing", inject: { required: ["absent"], optional: [] } },
        async () => {},
      ),
    );

    expect((await engine2.startAll({ skipIds: new Set(["disabled-missing"]) })).failed).toEqual([]);
    await engine2.shutdownAll();
    expect(stopSeq.indexOf("consumer")).toBeLessThan(stopSeq.indexOf("provider"));
    expect(stopSeq).toContain("independent");
    expect(engine2.getSnapshot("provider").state).toBe("stopped");
    expect(engine2.getSnapshot("consumer").state).toBe("stopped");
    expect(engine2.getSnapshot("independent").state).toBe("stopped");
  });

  test("M3 Batch 8 R3 P1 #1 & P2 #1: host-owned service shadowing by disabled plugin never breaks shutdown, optional deps stop before providers with required precedence, and stuck live plugins are reclaimed", async () => {
    // 1. P1 #1: disabled plugin shadows host-owned service "mcp" and forms spurious cycle
    const engine1 = new PluginEngine({ logger: silentLogger });
    engine1.services.provide("mcp", "__host__", { kind: "host-mcp" });
    const stopOrder1: string[] = [];

    engine1.register(
      makePlugin(
        { id: "disabled", provides: ["mcp"], inject: { required: ["child"], optional: [] } },
        async () => {},
      ),
    );
    engine1.register(
      makePlugin(
        { id: "provider", provides: ["svc"], inject: { required: ["mcp"], optional: [] } },
        async (ctx) => {
          ctx.provide("svc", { ok: true });
          await ctx.effect(() => () => {
            stopOrder1.push("provider");
          });
        },
      ),
    );
    engine1.register(
      makePlugin(
        { id: "consumer", provides: ["child"], inject: { required: ["svc"], optional: [] } },
        async (ctx) => {
          ctx.provide("child", { ok: true });
          await ctx.effect(() => () => {
            expect(engine1.services.has("svc")).toBe(true);
            stopOrder1.push("consumer");
          });
        },
      ),
    );

    expect((await engine1.startAll({ skipIds: new Set(["disabled"]) })).failed).toEqual([]);
    await engine1.shutdownAll();
    expect(stopOrder1).toEqual(["consumer", "provider"]);
    expect(engine1.getSnapshot("consumer").state).toBe("stopped");
    expect(engine1.getSnapshot("provider").state).toBe("stopped");
    expect(engine1.services.has("svc")).toBe(false);
    expect(engine1.services.has("mcp")).toBe(true);

    // 2. P2 #1: optional consumer registered before provider stops before provider so disposer can flush
    const engine2 = new PluginEngine({ logger: silentLogger });
    const log2: string[] = [];
    engine2.register(
      makePlugin({ id: "consumer", inject: { required: [], optional: ["svc"] } }, async (ctx) => {
        log2.push(ctx.optionalService("svc") ? "seen" : "none");
        await ctx.effect(() => () => {
          log2.push("consumer-stopped");
          const svc = ctx.optionalService("svc") as { write: () => void } | undefined;
          if (svc) svc.write();
          else log2.push("missing");
        });
      }),
    );
    engine2.register(
      makePlugin({ id: "provider", provides: ["svc"] }, async (ctx) => {
        ctx.provide("svc", {
          write() {
            log2.push("flush");
          },
        });
        await ctx.effect(() => () => {
          log2.push("provider-stopped");
        });
      }),
    );

    expect((await engine2.startAll()).failed).toEqual([]);
    await engine2.shutdownAll();
    expect(log2).toEqual(["seen", "consumer-stopped", "flush", "provider-stopped"]);

    // 3. P2 #1: optional cycle yields to required dependency precedence (reqConsumer stops before provider)
    const engine3 = new PluginEngine({ logger: silentLogger });
    const stopOrder3: string[] = [];
    engine3.register(
      makePlugin(
        {
          id: "req-consumer",
          provides: ["svcA"],
          inject: { required: ["svcB"], optional: [] },
        },
        async (ctx) => {
          ctx.provide("svcA", { ok: true });
          await ctx.effect(() => () => {
            expect(engine3.services.has("svcB")).toBe(true);
            stopOrder3.push("req-consumer");
          });
        },
      ),
    );
    engine3.register(
      makePlugin(
        {
          id: "req-provider",
          provides: ["svcB"],
          inject: { required: [], optional: ["svcA"] },
        },
        async (ctx) => {
          ctx.provide("svcB", { ok: true });
          await ctx.effect(() => () => {
            stopOrder3.push("req-provider");
          });
        },
      ),
    );
    await engine3.startPlugin("req-provider");
    await engine3.startPlugin("req-consumer");
    await engine3.shutdownAll();
    expect(stopOrder3).toEqual(["req-consumer", "req-provider"]);

    // 4. P1 #1 fallback reclamation: even if a runtime required-dep cycle exists, shutdownAll reclaims all live plugins
    const engine4 = new PluginEngine({ logger: silentLogger });
    engine4.register(
      makePlugin(
        { id: "cyc-a", provides: ["sa"], inject: { required: ["sb"], optional: [] } },
        async () => {},
      ),
    );
    engine4.register(
      makePlugin(
        { id: "cyc-b", provides: ["sb"], inject: { required: ["sa"], optional: [] } },
        async (ctx) => {
          ctx.provide("sb", { ok: true });
        },
      ),
    );
    const disposeTmp = engine4.provideHostService("sa", { temp: true });
    await engine4.startPlugin("cyc-b");
    await engine4.startPlugin("cyc-a");
    disposeTmp();
    engine4.services.provide("sa", "cyc-a", { ok: true });
    expect(engine4.getSnapshot("cyc-a").state).toBe("active");
    expect(engine4.getSnapshot("cyc-b").state).toBe("active");

    await expect(engine4.shutdownAll()).rejects.toThrow(/active dependents/);
    expect(engine4.getSnapshot("cyc-a").state).toBe("stopped");
    expect(engine4.getSnapshot("cyc-b").state).toBe("stopped");
  });

  test("M3 Batch 8 R6 P2 #1 & #3: explicit reload replacement clears unconsumed lazy resolver and null resolution without cancellation fails instead of activating", async () => {
    for (const mode of ["lazy-replace", "lazy-replace-after-cancel", "null"] as const) {
      const engine = new PluginEngine({ logger: silentLogger });
      const ran: string[] = [];
      let calls = 0;
      const entered = Promise.withResolvers<void>();
      const makeVer = (v: number) =>
        makePlugin({ id: "probe", version: `${v}.0.0` }, () => {
          ran.push(`setup${v}`);
        });

      engine.register(makeVer(0), {
        resolveDefinition: async (signal) => {
          calls++;
          if (mode === "null") return null;
          if (mode === "lazy-replace-after-cancel" && calls === 1) {
            entered.resolve();
            await new Promise<void>((resolve) =>
              signal.addEventListener("abort", () => resolve(), { once: true }),
            );
            return null;
          }
          return makeVer(1);
        },
      });

      if (mode === "lazy-replace-after-cancel") {
        const firstStart = engine.startPlugin("probe");
        await entered.promise;
        await engine.stopPlugin("probe");
        await firstStart;
      }

      if (mode === "null") {
        await expect(engine.startPlugin("probe")).rejects.toThrow();
        const snap = engine.getSnapshot("probe");
        expect(snap.state).toBe("failed");
        expect(engine.isAcceptingWork("probe")).toBe(false);
        expect(ran).toEqual([]);
        expect(calls).toBe(1);
      } else {
        await engine.reloadPlugin("probe", makeVer(2));
        const snap = engine.getSnapshot("probe");
        expect(snap.version).toBe("2.0.0");
        expect(snap.state).toBe("active");
        expect(ran).toEqual(["setup2"]);
        expect(calls).toBe(mode === "lazy-replace" ? 0 : 1);
      }
      await engine.shutdownAll();
    }
  });

  test("resolves chained lazy plugins iteratively and rejects cycles and excessive depth without activating placeholder setup", async () => {
    // 1. Multi-hop lazy chain resolves to final concrete plugin and runs its setup
    {
      const engine = new PluginEngine({ logger: silentLogger });
      const ran: string[] = [];
      const finalDef = makePlugin({ id: "chain", version: "3.0.0" }, () => {
        ran.push("v3");
      });
      const hop2 = attachLazyPluginMetadata(
        makePlugin({ id: "chain", version: "2.0.0" }, () => {
          ran.push("v2-stub");
        }),
        { resolveDefinition: async () => finalDef },
      );
      engine.register(
        makePlugin({ id: "chain", version: "1.0.0" }, () => {
          ran.push("v1-stub");
        }),
        { resolveDefinition: async () => hop2 },
      );

      await engine.startPlugin("chain");
      expect(engine.getSnapshot("chain").version).toBe("3.0.0");
      expect(engine.getSnapshot("chain").state).toBe("active");
      expect(ran).toEqual(["v3"]);
      await engine.shutdownAll();
    }

    // 2. Self-referential resolver cycle fails cleanly with PluginLifecycleError
    {
      const engine = new PluginEngine({ logger: silentLogger });
      let ranStub = false;
      const selfResolver = async (): Promise<PluginDefinition> =>
        attachLazyPluginMetadata(
          makePlugin({ id: "cyc", version: "0.0.0" }, () => {
            ranStub = true;
          }),
          { resolveDefinition: selfResolver },
        );
      engine.register(
        makePlugin({ id: "cyc", version: "1.0.0" }, () => {
          ranStub = true;
        }),
        { resolveDefinition: selfResolver },
      );

      await expect(engine.startPlugin("cyc")).rejects.toBeInstanceOf(PluginLifecycleError);
      expect(ranStub).toBe(false);
      expect(engine.getSnapshot("cyc").state).toBe("failed");
      expect(engine.isAcceptingWork("cyc")).toBe(false);
      await engine.shutdownAll();
    }

    // 3. Infinite fresh-closure chain hits depth limit and fails cleanly
    {
      const engine = new PluginEngine({ logger: silentLogger });
      let ranStub = false;
      let hop = 0;
      const makeNext = (): PluginDefinition =>
        attachLazyPluginMetadata(
          makePlugin({ id: "deep", version: `0.0.${++hop}` }, () => {
            ranStub = true;
          }),
          { resolveDefinition: async () => makeNext() },
        );
      engine.register(
        makePlugin({ id: "deep", version: "0.0.0" }, () => {
          ranStub = true;
        }),
        { resolveDefinition: async () => makeNext() },
      );

      await expect(engine.startPlugin("deep")).rejects.toBeInstanceOf(PluginLifecycleError);
      expect(ranStub).toBe(false);
      expect(hop).toBeLessThanOrEqual(10);
      expect(engine.getSnapshot("deep").state).toBe("failed");
      await engine.shutdownAll();
    }
  });
});
