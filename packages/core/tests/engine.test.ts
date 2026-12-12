import { describe, expect, test } from "bun:test";
import type { Logger, PluginDefinition } from "../src/index.ts";
import {
  PluginCycleError,
  PluginDependencyError,
  PluginEngine,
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
      makePlugin({ id: "consumer", inject: { required: ["db"], optional: [] } }, (ctx) => {
        const db = ctx.service("db") as { ok: boolean };
        expect(db.ok).toBe(true);
        order.push("consumer");
      }),
    );
    engine.register(
      makePlugin({ id: "provider", provides: ["db"] }, (ctx) => {
        ctx.provide("db", { ok: true });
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
});
