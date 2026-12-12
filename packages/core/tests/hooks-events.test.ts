import { describe, expect, test } from "bun:test";
import type { Logger } from "../src/index.ts";
import { HookAbortedError, HookTimeoutError, PluginEngine } from "../src/index.ts";

const silentLogger: Logger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
};

describe("HookPipeline & EventBus", () => {
  test("runs waterfall hooks by priority and allows payload mutation", async () => {
    const engine = new PluginEngine({ logger: silentLogger });
    engine.register({
      manifest: {
        id: "p-hooks",
        name: "Hooks",
        version: "1.0.0",
        engineVersion: "^2.0.0",
        mode: "in-process",
        inject: { required: [], optional: [] },
        provides: [],
        permissions: ["orchestrator:intercept"],
      },
      setup(ctx) {
        ctx.hooks.use<string>("msg.beforeSend", (val) => `${val}+B`, { priority: 20 });
        ctx.hooks.use<string>("msg.beforeSend", (val) => `${val}+A`, { priority: 10 });
      },
    });
    await engine.startAll();

    const out = await engine.hooks.run("msg.beforeSend", "start");
    expect(out).toBe("start+A+B");

    await engine.stopPlugin("p-hooks");
    expect(engine.hooks.handlerCount("msg.beforeSend")).toBe(0);
    expect(await engine.hooks.run("msg.beforeSend", "start")).toBe("start");
  });

  test("isolates fail_open errors and timeouts while respecting fail_closed and abort", async () => {
    const engine = new PluginEngine({ logger: silentLogger });
    engine.register({
      manifest: {
        id: "p-isolation",
        name: "Isolation",
        version: "1.0.0",
        engineVersion: "^2.0.0",
        mode: "in-process",
        inject: { required: [], optional: [] },
        provides: [],
        permissions: ["orchestrator:intercept"],
      },
      setup(ctx) {
        ctx.hooks.use<string>(
          "safe.hook",
          async () => {
            await Bun.sleep(80);
            return "too-late";
          },
          { priority: 1, timeoutMs: 15, onError: "fail_open" },
        );
        ctx.hooks.use<string>(
          "safe.hook",
          () => {
            throw new Error("transient bug");
          },
          { priority: 2, onError: "fail_open" },
        );
        ctx.hooks.use<string>("safe.hook", (v) => `${v}-survived`, { priority: 3 });

        ctx.hooks.use<string>(
          "strict.hook",
          async () => {
            await Bun.sleep(60);
            return "never";
          },
          { timeoutMs: 15, onError: "fail_closed" },
        );

        ctx.hooks.use<string>("guard.hook", (v, ctrl) => {
          if (v.includes("forbidden")) {
            ctrl.abort("blocked by policy");
          }
          return v;
        });
      },
    });
    await engine.startAll();

    expect(await engine.hooks.run("safe.hook", "ok")).toBe("ok-survived");
    await expect(engine.hooks.run("strict.hook", "x")).rejects.toThrow(HookTimeoutError);
    await expect(engine.hooks.run("guard.hook", "forbidden word")).rejects.toThrow(
      HookAbortedError,
    );
  });

  test("event bus isolates throwing listeners and delivers to siblings", async () => {
    const engine = new PluginEngine({ logger: silentLogger });
    const received: unknown[] = [];

    engine.register({
      manifest: {
        id: "p-ev",
        name: "Events",
        version: "1.0.0",
        engineVersion: "^2.0.0",
        mode: "in-process",
        inject: { required: [], optional: [] },
        provides: [],
        permissions: ["events:subscribe", "events:emit"],
      },
      setup(ctx) {
        ctx.events.onCustom("demo", () => {
          throw new Error("listener crash");
        });
        ctx.events.onCustom("demo", (payload) => {
          received.push(payload);
        });
      },
    });

    await engine.startAll();
    await engine.events.emit("custom:demo", { hello: "world" });
    expect(received).toEqual([{ hello: "world" }]);
  });
});
