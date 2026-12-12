import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import {
  BackgroundTaskOutputAccessError,
  createPluginRouter,
  definePlugin,
  Hono,
  hc,
  isSafeBackgroundTaskId,
  PluginRouterRegistry,
  ProcessPool,
  readBoundedTaskOutputFile,
} from "../src/index.ts";
import { createTestHost } from "../src/testing.ts";

describe("@agentx/plugin-sdk HTTP dynamic router + per-plugin Hono RPC", () => {
  test("mounts and unmounts plugin sub-apps dynamically while preserving typed Hono RPC", async () => {
    const host = createTestHost();

    // Plugin defines its own isolated Hono RPC routes — zero changes to @agentx/protocol or kernel!
    const demoRoutes = createPluginRouter()
      .get("/ping", (c) => c.json({ pong: true as const, version: 2 }))
      .post("/echo", async (c) => {
        const body = (await c.req.json()) as { text: string };
        return c.json({ echoed: body.text.toUpperCase() });
      });

    type DemoRoutes = typeof demoRoutes;

    const ConfigSchema = z.object({
      greeting: z.string().default("hi"),
    });

    const demoPlugin = definePlugin({
      manifest: {
        id: "@agentx/plugin-demo",
        name: "Demo Plugin",
        version: "1.0.0",
        inject: { required: ["httpRouterRegistry"], optional: [] },
        permissions: ["http:routes"],
      },
      configSchema: ConfigSchema,
      async setup(ctx) {
        const cfg = ctx.getConfig();
        expect(cfg.greeting).toBe("hello-v2");
        const registry = ctx.service("httpRouterRegistry") as PluginRouterRegistry;
        await ctx.effect(() => registry.register(ctx.pluginId, demoRoutes));
      },
    });

    host.setConfig("@agentx/plugin-demo", { greeting: "hello-v2" });
    host.register(demoPlugin);
    const startRes = await host.start();
    expect(startRes.failed).toEqual([]);

    // Call via typed Hono RPC client pointed at the dynamic dispatcher
    const client = hc<DemoRoutes>("http://localhost/api/plugins/demo", {
      fetch: (input: string | Request | URL, init?: RequestInit) =>
        Promise.resolve(host.httpApp.request(input, init)),
    });

    const pingRes = await client.ping.$get();
    expect(pingRes.status).toBe(200);
    const pingJson = await pingRes.json();
    expect(pingJson).toEqual({ pong: true, version: 2 });

    const rawEcho = await host.request("/api/plugins/demo/echo", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "agentx" }),
    });
    expect(await rawEcho.json()).toEqual({ echoed: "AGENTX" });

    // Unload plugin: route MUST immediately vanish via LIFO effect cleanup
    await host.engine.stopPlugin("@agentx/plugin-demo");
    const afterStop = await host.request("/api/plugins/demo/ping");
    expect(afterStop.status).toBe(404);

    await host.close();
  });

  test("enforces auth middleware for private plugin routes while allowing public webhooks", async () => {
    const routers = new PluginRouterRegistry();
    const app = new Hono();
    app.route(
      "/api/plugins",
      routers.createDispatcher(async (c, next) => {
        if (c.req.header("authorization") !== "Bearer secret") {
          return c.json({ error: "unauthorized" }, 401);
        }
        await next();
      }),
    );

    const priv = createPluginRouter().get("/data", (c) => c.json({ secret: 42 }));
    const pub = createPluginRouter().post("/hook", (c) => c.json({ accepted: true }));

    const d1 = routers.register("private-mod", priv);
    const d2 = routers.register("webhook-mod", pub, { isPublic: true });

    expect((await app.request("/api/plugins/private-mod/data")).status).toBe(401);
    expect(
      (
        await app.request("/api/plugins/private-mod/data", {
          headers: { authorization: "Bearer secret" },
        })
      ).status,
    ).toBe(200);
    expect((await app.request("/api/plugins/webhook-mod/hook", { method: "POST" })).status).toBe(
      200,
    );

    d1();
    d2();
    expect((await app.request("/api/plugins/webhook-mod/hook", { method: "POST" })).status).toBe(
      404,
    );
  });

  test("invokes plugin root route exactly once, preserves host middleware vars, and returns 503 while draining", async () => {
    const host = createTestHost();
    let rootHits = 0;

    // Mount a second Hono app with auth middleware that sets host context variables.
    const authedApp = new Hono<{ Variables: { userId: string } }>();
    authedApp.route(
      "/api/plugins",
      host.routers.createDispatcher(async (c, next) => {
        c.set("userId", "usr_123");
        await next();
      }),
    );

    const routes = createPluginRouter()
      .post("/", (c) => {
        rootHits++;
        const env = c.env as { hostVars?: { userId?: string } } | undefined;
        return c.json({ ok: true, hits: rootHits, userId: env?.hostVars?.userId });
      })
      .get("/status", (c) => c.json({ active: true }));

    let releaseDrain: (() => void) | undefined;
    host.register(
      definePlugin({
        manifest: {
          id: "@agentx/plugin-once",
          name: "Once",
          version: "1.0.0",
          inject: { required: ["httpRouterRegistry"], optional: [] },
          permissions: ["http:routes"],
        },
        async setup(ctx) {
          const registry = ctx.service("httpRouterRegistry") as PluginRouterRegistry;
          await ctx.effect(() => registry.register(ctx.pluginId, routes));
          ctx.onDrain(async () => {
            await new Promise<void>((resolve) => {
              releaseDrain = resolve;
            });
          });
        },
      }),
    );

    await host.start();

    // Root route WITHOUT trailing slash must hit handler exactly once and return 200.
    const resNoSlash = await authedApp.request("/api/plugins/once", { method: "POST" });
    expect(resNoSlash.status).toBe(200);
    expect(await resNoSlash.json()).toEqual({ ok: true, hits: 1, userId: "usr_123" });
    expect(rootHits).toBe(1);

    // Root route WITH trailing slash must also hit handler exactly once.
    const resWithSlash = await authedApp.request("/api/plugins/once/", { method: "POST" });
    expect(resWithSlash.status).toBe(200);
    expect(rootHits).toBe(2);

    // Enter DRAINING: new HTTP requests must immediately get 503.
    const stopP = host.engine.stopPlugin("@agentx/plugin-once");
    await Bun.sleep(15);
    const drainingRes = await authedApp.request("/api/plugins/once/status");
    expect(drainingRes.status).toBe(503);

    releaseDrain?.();
    await stopP;
    await host.close();
  });
});

describe("@agentx/plugin-sdk ProcessPool", () => {
  test("serializes turns, recycles idle process on signature change, and cleans process groups", async () => {
    const pool = new ProcessPool({
      idleTimeoutMs: 5_000,
      reaperIntervalMs: 0,
      gracefulKillTimeoutMs: 200,
    });

    try {
      const p1 = await pool.getOrCreate("sess:1", {
        cmd: ["/bin/sh", "-c", "sleep 30 & echo CHILD=$!; wait"],
        signature: "sig-v1",
      });

      // Read grandchild PID
      const reader = p1.proc.stdout.getReader();
      const chunk = await reader.read();
      const text = new TextDecoder().decode(chunk.value);
      reader.releaseLock();
      const childPid = Number(text.match(/CHILD=(\d+)/)?.[1]);
      expect(childPid).toBeGreaterThan(0);

      // Turn serialization: second acquire waits for first release
      const release1 = await p1.acquireTurn();
      expect(p1.tryClaimTurn()).toBeNull();

      let secondAcquired = false;
      const acquire2 = p1.acquireTurn().then((rel) => {
        secondAcquired = true;
        return rel;
      });
      await Bun.sleep(15);
      expect(secondAcquired).toBe(false);

      release1();
      const release2 = await acquire2;
      expect(secondAcquired).toBe(true);
      release2();

      // Config signature changed while idle -> should recycle process and kill entire old group
      const p2 = await pool.getOrCreate("sess:1", {
        cmd: ["/bin/sh", "-c", "sleep 30"],
        signature: "sig-v2",
      });
      expect(p2.pid).not.toBe(p1.pid);

      await Bun.sleep(80);
      let grandchildAlive = true;
      try {
        process.kill(childPid, 0);
      } catch {
        grandchildAlive = false;
      }
      expect(grandchildAlive).toBe(false);
    } finally {
      await pool.shutdown();
      expect(pool.size).toBe(0);
    }
  });

  test("reaps idle processes and drains busy processes gracefully", async () => {
    const pool = new ProcessPool({
      idleTimeoutMs: 30,
      reaperIntervalMs: 0,
      gracefulKillTimeoutMs: 200,
    });

    try {
      const proc = await pool.getOrCreate("sess:idle", {
        cmd: ["/bin/sh", "-c", "sleep 30"],
      });
      const release = await proc.acquireTurn();
      await Bun.sleep(45);
      // Still busy -> must NOT be reaped
      expect(await pool.reapIdle()).toBe(0);

      // Start graceful drain while busy
      let drainDone = false;
      const drainPromise = pool.drain().then(() => {
        drainDone = true;
      });
      await Bun.sleep(30);
      expect(drainDone).toBe(false);

      release();
      await drainPromise;
      expect(drainDone).toBe(true);

      await Bun.sleep(45);
      expect(await pool.reapIdle()).toBe(1);
      expect(pool.size).toBe(0);
    } finally {
      await pool.shutdown();
    }
  });

  test("serializes concurrent signature-change rebuilds without leaking duplicate processes", async () => {
    const pool = new ProcessPool({
      idleTimeoutMs: 5_000,
      reaperIntervalMs: 0,
      gracefulKillTimeoutMs: 150,
    });

    try {
      const p1 = await pool.getOrCreate("sess:race", {
        cmd: ["/bin/sh", "-c", "sleep 30"],
        signature: "v1",
      });

      const [r1, r2] = await Promise.all([
        pool.getOrCreate("sess:race", {
          cmd: ["/bin/sh", "-c", "sleep 30"],
          signature: "v2",
        }),
        pool.getOrCreate("sess:race", {
          cmd: ["/bin/sh", "-c", "sleep 30"],
          signature: "v2",
        }),
      ]);

      expect(r1.pid).not.toBe(p1.pid);
      expect(r1.pid).toBe(r2.pid);
      expect(pool.size).toBe(1);

      const survivingPid = r1.pid;
      await pool.shutdown();
      await Bun.sleep(50);

      let alive = true;
      try {
        process.kill(survivingPid, 0);
      } catch {
        alive = false;
      }
      expect(alive).toBe(false);
    } finally {
      await pool.shutdown();
    }
  });

  test("rejects queued turns when process closes and SIGKILLs descendants that ignore SIGTERM", async () => {
    const pool = new ProcessPool({
      idleTimeoutMs: 5_000,
      reaperIntervalMs: 0,
      gracefulKillTimeoutMs: 100,
    });

    try {
      // Parent exits cleanly on SIGTERM while grandchild explicitly installs trap '' TERM before signaling READY.
      const proc = await pool.getOrCreate("sess:stubborn", {
        cmd: [
          "/bin/sh",
          "-c",
          "sh -c 'trap \"\" TERM; echo READY=$$; while true; do sleep 1; done' & trap 'exit 0' TERM; while true; do sleep 1; done",
        ],
      });

      const reader = proc.proc.stdout.getReader();
      let out = "";
      while (!out.includes("READY=")) {
        const chunk = await reader.read();
        if (chunk.done) break;
        out += new TextDecoder().decode(chunk.value);
      }
      reader.releaseLock();
      const stubbornChildPid = Number(out.match(/READY=(\d+)/)?.[1]);
      expect(stubbornChildPid).toBeGreaterThan(0);

      // Acquire turn 1 and queue turn 2.
      const release1 = await proc.acquireTurn();
      const queuedTurn = proc.acquireTurn();

      // Shutting down must reject queued turn 2 and SIGKILL the SIGTERM-ignoring grandchild.
      const shutdownPromise = pool.shutdown();
      await expect(queuedTurn).rejects.toThrow(/closing|exited|alive/);
      release1();
      await shutdownPromise;

      let childAlive = true;
      try {
        process.kill(stubbornChildPid, 0);
      } catch {
        childAlive = false;
      }
      expect(childAlive).toBe(false);
    } finally {
      await pool.shutdown();
    }
  });

  test("supports timed background turn claims with adopt, abandon, and expiry cleanup", async () => {
    const pool = new ProcessPool({
      idleTimeoutMs: 5_000,
      reaperIntervalMs: 0,
      gracefulKillTimeoutMs: 100,
    });

    try {
      const proc = await pool.getOrCreate("sess:bg-claim", {
        cmd: ["/bin/sh", "-c", "sleep 30"],
      });

      // Claim & adopt
      expect(proc.claimBackgroundTurn(500)).toBe(true);
      expect(proc.isBusy).toBe(true);
      expect(proc.claimBackgroundTurn(500)).toBe(false);
      const release = proc.adoptBackgroundClaim();
      expect(release).not.toBeNull();
      // Adopting a second time returns null
      expect(proc.adoptBackgroundClaim()).toBeNull();
      release?.();
      expect(proc.isBusy).toBe(false);

      // Claim & abandon
      expect(proc.claimBackgroundTurn(500)).toBe(true);
      proc.abandonBackgroundClaim();
      expect(proc.isBusy).toBe(false);
      expect(proc.adoptBackgroundClaim()).toBeNull();

      // Unadopted claim expires cleanly and unblocks queued foreground acquireTurn
      let expired = false;
      expect(
        proc.claimBackgroundTurn(40, () => {
          expired = true;
        }),
      ).toBe(true);
      const fgRelease = await proc.acquireTurn();
      expect(expired).toBe(true);
      expect(proc.adoptBackgroundClaim()).toBeNull();
      fgRelease();
      expect(proc.isBusy).toBe(false);

      // P2 #2 (Batch 3c R1): natural process exit and active kill() must reset isBusy to false
      const exiting = await pool.getOrCreate("sess:bg-exit", {
        cmd: ["/bin/sh", "-c", "sleep 0.05"],
      });
      expect(exiting.claimBackgroundTurn(5_000)).toBe(true);
      expect(exiting.isBusy).toBe(true);
      expect(exiting.hasPendingBackgroundClaim).toBe(true);
      await exiting.proc.exited;
      await Bun.sleep(15);
      expect(exiting.isAlive).toBe(false);
      expect(exiting.isBusy).toBe(false);
      expect(exiting.hasPendingBackgroundClaim).toBe(false);
      expect(exiting.claimBackgroundTurn(500)).toBe(false);

      const killed = await pool.getOrCreate("sess:bg-kill", {
        cmd: ["/bin/sh", "-c", "sleep 30"],
      });
      expect(killed.claimBackgroundTurn(5_000)).toBe(true);
      expect(killed.isBusy).toBe(true);
      await killed.kill();
      expect(killed.isAlive).toBe(false);
      expect(killed.isBusy).toBe(false);
      expect(killed.hasPendingBackgroundClaim).toBe(false);
      expect(killed.claimBackgroundTurn(500)).toBe(false);
    } finally {
      await pool.shutdown();
    }
  });

  test("readBoundedTaskOutputFile enforces allowed roots, symlink/FIFO/traversal boundaries, and bounded whole-line tail truncation", async () => {
    const base = mkdtempSync(join(tmpdir(), "agentx-task-out-"));
    const allowedDir = join(base, "allowed");
    const siblingDir = join(base, "allowed-evil");
    const outsideDir = join(base, "outside");
    mkdirSync(join(allowedDir, "sess", "tasks"), { recursive: true });
    mkdirSync(siblingDir, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });

    try {
      expect(isSafeBackgroundTaskId("task_123")).toBe(true);
      expect(isSafeBackgroundTaskId("b1-a2_c3")).toBe(true);
      expect(isSafeBackgroundTaskId("../escape")).toBe(false);
      expect(isSafeBackgroundTaskId("a/b")).toBe(false);
      expect(isSafeBackgroundTaskId("a\\b")).toBe(false);
      expect(isSafeBackgroundTaskId("..")).toBe(false);
      expect(isSafeBackgroundTaskId("")).toBe(false);

      // 1. Normal small file
      const smallFile = join(allowedDir, "sess", "tasks", "t1.output");
      writeFileSync(smallFile, "line1\nline2\n");
      expect(await readBoundedTaskOutputFile(smallFile, { allowedRoots: [allowedDir] })).toEqual({
        output: "line1\nline2\n",
        truncated: false,
      });

      // 2. Large file (> maxBytes) truncates to whole-line tail without corrupting UTF-8
      const largeFile = join(allowedDir, "sess", "tasks", "large.output");
      const lines = Array.from(
        { length: 200 },
        (_, i) => `row-${String(i).padStart(3, "0")}-你好世界\n`,
      );
      writeFileSync(largeFile, lines.join(""));
      const tail = await readBoundedTaskOutputFile(largeFile, {
        allowedRoots: [allowedDir],
        maxBytes: 256,
      });
      expect(tail.truncated).toBe(true);
      expect(tail.output.startsWith("row-")).toBe(true);
      expect(tail.output.endsWith("row-199-你好世界\n")).toBe(true);
      expect(Buffer.byteLength(tail.output, "utf8")).toBeLessThanOrEqual(256);

      // 2b. Batch 3d R1 P2: exact-boundary complete line, giant Chinese single line, giant ASCII line + \n
      const exactBoundaryFile = join(allowedDir, "sess", "tasks", "exact-boundary.output");
      const exactLine = `${"x".repeat(65_535)}\n`;
      writeFileSync(exactBoundaryFile, `abc\n${exactLine}`);
      const exactRes = await readBoundedTaskOutputFile(exactBoundaryFile, {
        allowedRoots: [allowedDir],
      });
      expect(exactRes.truncated).toBe(true);
      expect(exactRes.output).toBe(exactLine);
      expect(Buffer.byteLength(exactRes.output, "utf8")).toBe(65_536);

      const cjkSingleLineFile = join(allowedDir, "sess", "tasks", "cjk-single.output");
      writeFileSync(cjkSingleLineFile, "汉".repeat(22_000));
      const cjkRes = await readBoundedTaskOutputFile(cjkSingleLineFile, {
        allowedRoots: [allowedDir],
      });
      expect(cjkRes.truncated).toBe(true);
      expect(cjkRes.output.includes("\uFFFD")).toBe(false);
      expect(cjkRes.output.startsWith("汉")).toBe(true);
      expect(Buffer.byteLength(cjkRes.output, "utf8")).toBeLessThanOrEqual(65_536);
      expect(Buffer.byteLength(cjkRes.output, "utf8")).toBe(65_535);

      const asciiGiantLineFile = join(allowedDir, "sess", "tasks", "ascii-giant.output");
      writeFileSync(asciiGiantLineFile, `${"a".repeat(70_000)}\n`);
      const asciiRes = await readBoundedTaskOutputFile(asciiGiantLineFile, {
        allowedRoots: [allowedDir],
      });
      expect(asciiRes.truncated).toBe(true);
      expect(asciiRes.output.endsWith("\n")).toBe(true);
      expect(Buffer.byteLength(asciiRes.output, "utf8")).toBe(65_536);

      // 2c. Batch 3d R2 P1 regressions: O(n) non-UTF-8 truncation & re-encoded byte ceiling on ALL branches!
      // (a) Exact 65536B file ending with an incomplete trailing 3-byte UTF-8 sequence (in-progress write)
      const incompleteTailFile = join(allowedDir, "sess", "tasks", "incomplete-tail.output");
      const incompleteTailBuf = Buffer.alloc(65_536, 0x61);
      incompleteTailBuf[65_535] = 0xe6; // lead byte of 3-byte UTF-8 char not yet flushed
      writeFileSync(incompleteTailFile, incompleteTailBuf);
      const incompleteRes = await readBoundedTaskOutputFile(incompleteTailFile, {
        allowedRoots: [allowedDir],
      });
      expect(Buffer.byteLength(incompleteRes.output, "utf8")).toBeLessThanOrEqual(65_536);
      expect(incompleteRes.output.includes("\uFFFD")).toBe(false);

      // (b) 60,000B Latin-1 file (offset === 0) whose UTF-8 replacement encoding expands past 64KiB
      const smallLatin1File = join(allowedDir, "sess", "tasks", "latin1-60k.output");
      const smallLatin1Buf = Buffer.alloc(60_000);
      for (let i = 0; i < smallLatin1Buf.length; i++) {
        smallLatin1Buf[i] = i % 5 === 0 ? 0xff : 0x61;
      }
      writeFileSync(smallLatin1File, smallLatin1Buf);
      const smallLatin1Res = await readBoundedTaskOutputFile(smallLatin1File, {
        allowedRoots: [allowedDir],
      });
      expect(smallLatin1Res.truncated).toBe(true);
      expect(Buffer.byteLength(smallLatin1Res.output, "utf8")).toBeLessThanOrEqual(65_536);

      // (c) 65,550B Latin-1 single-line file: MUST stay <= 64KiB AND finish in O(n) without blocking event loop!
      const bigLatin1File = join(allowedDir, "sess", "tasks", "latin1-65550.output");
      const bigLatin1Buf = Buffer.alloc(65_550);
      for (let i = 0; i < bigLatin1Buf.length; i++) {
        bigLatin1Buf[i] = i % 5 === 0 ? 0xff : 0x61;
      }
      writeFileSync(bigLatin1File, bigLatin1Buf);
      const tLatinStart = Date.now();
      const bigLatin1Res = await readBoundedTaskOutputFile(bigLatin1File, {
        allowedRoots: [allowedDir],
      });
      const latinElapsedMs = Date.now() - tLatinStart;
      expect(bigLatin1Res.truncated).toBe(true);
      expect(Buffer.byteLength(bigLatin1Res.output, "utf8")).toBeLessThanOrEqual(65_536);
      expect(latinElapsedMs).toBeLessThan(200);

      // 3. Missing in-bounds file returns empty output (e.g. CLI cleaned up temp file)
      const missingInBounds = join(allowedDir, "sess", "tasks", "gone.output");
      expect(
        await readBoundedTaskOutputFile(missingInBounds, { allowedRoots: [allowedDir] }),
      ).toEqual({ output: "", truncated: false });

      // 4. Security boundaries: outside file, prefix-confusion sibling, .. escape, symlink escape, non-existent outside, directory, FIFO
      const secretFile = join(outsideDir, "secret.txt");
      writeFileSync(secretFile, "TOP_SECRET_OUTSIDE");
      const siblingSecret = join(siblingDir, "secret.txt");
      writeFileSync(siblingSecret, "TOP_SECRET_SIBLING");
      const evilSymlink = join(allowedDir, "sess", "tasks", "evil.output");
      symlinkSync(secretFile, evilSymlink);

      await expect(
        readBoundedTaskOutputFile(secretFile, { allowedRoots: [allowedDir] }),
      ).rejects.toBeInstanceOf(BackgroundTaskOutputAccessError);
      await expect(
        readBoundedTaskOutputFile(siblingSecret, { allowedRoots: [allowedDir] }),
      ).rejects.toBeInstanceOf(BackgroundTaskOutputAccessError);
      await expect(
        readBoundedTaskOutputFile(join(allowedDir, "..", "outside", "secret.txt"), {
          allowedRoots: [allowedDir],
        }),
      ).rejects.toBeInstanceOf(BackgroundTaskOutputAccessError);
      await expect(
        readBoundedTaskOutputFile(evilSymlink, { allowedRoots: [allowedDir] }),
      ).rejects.toBeInstanceOf(BackgroundTaskOutputAccessError);
      await expect(
        readBoundedTaskOutputFile(join(outsideDir, "does-not-exist.txt"), {
          allowedRoots: [allowedDir],
        }),
      ).rejects.toBeInstanceOf(BackgroundTaskOutputAccessError);
      await expect(
        readBoundedTaskOutputFile("relative/path.output", { allowedRoots: [allowedDir] }),
      ).rejects.toBeInstanceOf(BackgroundTaskOutputAccessError);
      await expect(
        readBoundedTaskOutputFile(join(allowedDir, "sess"), { allowedRoots: [allowedDir] }),
      ).rejects.toBeInstanceOf(BackgroundTaskOutputAccessError);

      // Named pipe (FIFO) inside allowedDir MUST fail immediately without blocking event loop!
      const fifoPath = join(allowedDir, "sess", "tasks", "pipe.output");
      const mkfifo = Bun.spawnSync(["mkfifo", fifoPath]);
      if (mkfifo.exitCode === 0) {
        const t0 = Date.now();
        await expect(
          readBoundedTaskOutputFile(fifoPath, { allowedRoots: [allowedDir] }),
        ).rejects.toBeInstanceOf(BackgroundTaskOutputAccessError);
        expect(Date.now() - t0).toBeLessThan(500);
      }
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test("SqlitePluginDatabase enforces p_<prefix>_* migration namespace, idempotency, nested transactions, and closed guard", async () => {
    const host = createTestHost();
    try {
      const handle = host.db.forPlugin("roadmap");
      expect(handle.tablePrefix).toBe("p_roadmap_");

      // Disallowed DDL targets (kernel table, other plugin prefix, schema-qualified, PRAGMA, ATTACH)
      expect(() =>
        handle.migrate([
          { version: 1, name: "bad-core", upSql: "CREATE TABLE users (id TEXT PRIMARY KEY);" },
        ]),
      ).toThrow(/must start with "p_roadmap_"/);
      expect(() =>
        handle.migrate([
          {
            version: 1,
            name: "bad-other-plugin",
            upSql: "CREATE TABLE p_metrics_runs (id TEXT PRIMARY KEY);",
          },
        ]),
      ).toThrow(/must start with "p_roadmap_"/);
      expect(() =>
        handle.migrate([
          {
            version: 1,
            name: "bad-schema",
            upSql: "CREATE TABLE main.p_roadmap_x (id TEXT PRIMARY KEY);",
          },
        ]),
      ).toThrow(/schema-qualified/);
      expect(() =>
        handle.migrate([{ version: 1, name: "bad-pragma", upSql: "PRAGMA foreign_keys = OFF;" }]),
      ).toThrow(/Disallowed SQL control statement/);

      // Valid versioned migrations (run out of order in input array -> applied in version order & idempotent!)
      const migrations = [
        {
          version: 2,
          name: "add-idx",
          upSql: `
            -- Comment mentioning DROP TABLE users should be ignored
            CREATE INDEX p_roadmap_items_name_idx ON p_roadmap_items(name);
          `,
        },
        {
          version: 1,
          name: "init",
          upSql: `
            CREATE TABLE p_roadmap_items (
              id TEXT PRIMARY KEY,
              name TEXT NOT NULL DEFAULT 'drop table users'
            );
          `,
        },
      ];
      handle.migrate(migrations);
      // Idempotent re-run must succeed without re-applying
      handle.migrate(migrations);

      // Nested SAVEPOINT transaction: inner rollback preserves outer work
      handle.transaction(() => {
        handle.run("INSERT INTO p_roadmap_items (id, name) VALUES (?, ?)", "i1", "kept");
        expect(() =>
          handle.transaction(() => {
            handle.run("INSERT INTO p_roadmap_items (id, name) VALUES (?, ?)", "i2", "rolled-back");
            throw new Error("boom");
          }),
        ).toThrow("boom");
      });

      const rows = handle.all<{ id: string; name: string }>(
        "SELECT id, name FROM p_roadmap_items ORDER BY id",
      );
      expect(rows).toEqual([{ id: "i1", name: "kept" }]);

      // Failed migration rolls back atomically
      expect(() =>
        handle.migrate([
          ...migrations,
          {
            version: 3,
            name: "broken-v3",
            upSql: `
              CREATE TABLE p_roadmap_temp (id TEXT PRIMARY KEY);
              CREATE TABLE p_roadmap_temp (id TEXT PRIMARY KEY);
            `,
          },
        ]),
      ).toThrow();
      expect(
        handle.get("SELECT name FROM sqlite_master WHERE type='table' AND name='p_roadmap_temp'"),
      ).toBeNull();

      await host.close();
      expect(handle.isClosed).toBe(true);
      expect(() => handle.all("SELECT * FROM p_roadmap_items")).toThrow(/closed/);
    } finally {
      await host.close();
    }
  });

  test("M3 Batch 1 R1 DB P1 regressions: persistent prefix ownership, ALTER RENAME guard, migration tx rejection, and sync-only transaction", async () => {
    const { Database } = await import("bun:sqlite");
    const { SqlitePluginDatabase } = await import("../src/plugin-db.ts");
    const base = mkdtempSync(join(tmpdir(), "agentx-sdk-db-r1-"));
    const dbPath = join(base, "plugins.db");

    try {
      // 1. P1 #1: Persistent namespace ownership prevents @demo/notes vs demo-notes collision & survives restart
      const sqlite1 = new Database(dbPath, { create: true });
      sqlite1.exec("PRAGMA foreign_keys = ON;");
      const db1 = new SqlitePluginDatabase(sqlite1);

      const scoped = db1.forPlugin("@demo/notes");
      expect(scoped.tablePrefix).toBe("p_demo_notes_");
      scoped.migrate([
        {
          version: 1,
          name: "init",
          upSql:
            "CREATE TABLE IF NOT EXISTS p_demo_notes_entries (id TEXT PRIMARY KEY, value TEXT NOT NULL);",
        },
      ]);
      scoped.run("INSERT INTO p_demo_notes_entries (id, value) VALUES (?, ?)", "1", "@demo/notes");

      // Different plugin ID normalizing to same prefix MUST be rejected!
      expect(() => db1.forPlugin("demo-notes")).toThrow(/already owned/);
      // Custom tablePrefix colliding with another plugin MUST be rejected!
      expect(() => db1.forPlugin("other-plugin", { tablePrefix: "p_demo_notes_" })).toThrow(
        /already owned/,
      );
      // Same plugin trying to rebind to a different prefix MUST be rejected!
      expect(() => db1.forPlugin("@demo/notes", { tablePrefix: "p_other_" })).toThrow(
        /already bound/,
      );

      // ALTER TABLE ... RENAME TO outside namespace MUST be rejected!
      expect(() =>
        scoped.migrate([
          {
            version: 2,
            name: "escape-rename",
            upSql: "ALTER TABLE p_demo_notes_entries RENAME TO archived_notes;",
          },
        ]),
      ).toThrow(/must start with "p_demo_notes_"/);

      // Valid trigger with BEGIN ... END targeting own table MUST be allowed!
      scoped.migrate([
        {
          version: 2,
          name: "valid-trigger",
          upSql: `
            CREATE TABLE p_demo_notes_audit (entry_id TEXT NOT NULL);
            CREATE TRIGGER p_demo_notes_audit_trg AFTER INSERT ON p_demo_notes_entries
            BEGIN
              INSERT INTO p_demo_notes_audit (entry_id) VALUES (NEW.id);
            END;
          `,
        },
      ]);
      scoped.run("INSERT INTO p_demo_notes_entries (id, value) VALUES (?, ?)", "2", "audited");
      expect(scoped.all("SELECT entry_id FROM p_demo_notes_audit")).toEqual([{ entry_id: "2" }]);

      // 2. P1 #2: Transaction control statements (COMMIT / END / BEGIN / ROLLBACK / SAVEPOINT / RELEASE) in migrate() MUST fail BEFORE executing any DDL
      const sample = db1.forPlugin("sample");
      expect(() =>
        sample.migrate([
          {
            version: 1,
            name: "sneaky-commit",
            upSql: "CREATE TABLE p_sample_notes (id TEXT PRIMARY KEY); COMMIT;",
          },
        ]),
      ).toThrow(/transaction control/i);
      expect(
        sample.get("SELECT name FROM sqlite_master WHERE type='table' AND name='p_sample_notes'"),
      ).toBeNull();
      expect(
        sample.all("SELECT version FROM plugin_migrations WHERE plugin_id = 'sample'"),
      ).toEqual([]);

      expect(() =>
        sample.migrate([
          {
            version: 1,
            name: "commit-then-fail",
            upSql:
              "CREATE TABLE p_sample_docs (id TEXT PRIMARY KEY); END TRANSACTION; SELECT missing_col FROM p_sample_docs;",
          },
        ]),
      ).toThrow(/transaction control/i);
      expect(
        sample.get("SELECT name FROM sqlite_master WHERE type='table' AND name='p_sample_docs'"),
      ).toBeNull();
      expect(
        sample.all("SELECT version FROM plugin_migrations WHERE plugin_id = 'sample'"),
      ).toEqual([]);

      // 3. P1 #3: transaction() MUST reject async callbacks & thenables and leave ZERO rows committed!
      sample.migrate([
        {
          version: 1,
          name: "create-log",
          upSql: "CREATE TABLE p_sample_log (v TEXT NOT NULL);",
        },
      ]);
      const unsafeTx = sample.transaction as unknown as (fn: () => unknown) => unknown;
      expect(() =>
        unsafeTx(async () => {
          sample.run("INSERT INTO p_sample_log (v) VALUES (?)", "early");
          await Promise.resolve();
          sample.run("INSERT INTO p_sample_log (v) VALUES (?)", "late");
          throw new Error("rejected work");
        }),
      ).toThrow(/synchronous/i);
      await Bun.sleep(20);
      expect(sample.all("SELECT v FROM p_sample_log")).toEqual([]);

      // Compile-time check: async transaction callbacks must be rejected by TypeScript!
      const _typecheckAsyncRejected = () => {
        // @ts-expect-error SyncTransactionResult rejects Promise return types
        sample.transaction(async () => "nope");
      };
      void _typecheckAsyncRejected;

      // Wrapped non-async function returning a Promise MUST also rollback synchronous writes & reject!
      const txHolder: {
        tx: { run: (sql: string, ...params: string[]) => unknown; isActive: boolean } | null;
      } = { tx: null };
      expect(() =>
        unsafeTx(((tx: {
          run: (sql: string, ...params: string[]) => unknown;
          isActive: boolean;
        }) => {
          txHolder.tx = tx;
          tx.run("INSERT INTO p_sample_log (v) VALUES (?)", "wrapped-early");
          return Promise.reject(new Error("wrapped reject"));
        }) as unknown as () => unknown),
      ).toThrow(/synchronous/i);
      await Bun.sleep(20);
      expect(sample.all("SELECT v FROM p_sample_log")).toEqual([]);
      // Captured tx handle MUST be invalidated after transaction rollback/exit!
      expect(txHolder.tx).not.toBeNull();
      expect(txHolder.tx?.isActive).toBe(false);
      expect(() =>
        txHolder.tx?.run("INSERT INTO p_sample_log (v) VALUES (?)", "post-exit"),
      ).toThrow(/no longer active/i);
      expect(sample.all("SELECT v FROM p_sample_log")).toEqual([]);

      db1.markClosed();
      sqlite1.close();

      // Restart with fresh SQLite handle -> prefix ownership MUST still be enforced persistently!
      const sqlite2 = new Database(dbPath, { create: true });
      const db2 = new SqlitePluginDatabase(sqlite2);
      try {
        expect(() => db2.forPlugin("demo-notes")).toThrow(/already owned|overlaps/);
        const reopened = db2.forPlugin("@demo/notes");
        expect(reopened.all("SELECT id FROM p_demo_notes_entries ORDER BY id")).toEqual([
          { id: "1" },
          { id: "2" },
        ]);
      } finally {
        db2.markClosed();
        sqlite2.close();
      }
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test("M3 Batch 1 R2 DB P1 regressions: overlapping SQL prefix containment (both directions & persisted) and SQLite ON CONFLICT ROLLBACK outer tx invalidation", async () => {
    const { Database } = await import("bun:sqlite");
    const { SqlitePluginDatabase } = await import("../src/plugin-db.ts");
    const base = mkdtempSync(join(tmpdir(), "agentx-sdk-db-r2-"));

    try {
      // 1a. Prefix containment direction A -> B (team -> team-notes) across restart
      const dbPathAB = join(base, "ab.db");
      {
        const s = new Database(dbPathAB, { create: true });
        const db = new SqlitePluginDatabase(s);
        const team = db.forPlugin("team");
        expect(team.tablePrefix).toBe("p_team_");
        team.migrate([
          {
            version: 1,
            name: "init",
            upSql: "CREATE TABLE IF NOT EXISTS p_team_notes_entries (value TEXT NOT NULL);",
          },
        ]);
        team.run("INSERT INTO p_team_notes_entries (value) VALUES (?)", "team");
        // Non-overlapping sibling (teamwork -> p_teamwork_, other -> p_other_) MUST still succeed
        expect(db.forPlugin("teamwork").tablePrefix).toBe("p_teamwork_");
        expect(db.forPlugin("other").tablePrefix).toBe("p_other_");
        db.markClosed();
        s.close();
      }
      {
        const s = new Database(dbPathAB, { create: true });
        const db = new SqlitePluginDatabase(s);
        expect(() => db.forPlugin("team-notes")).toThrow(/overlaps/i);
        expect(() => db.forPlugin("custom-sub", { tablePrefix: "p_team_notes_" })).toThrow(
          /overlaps/i,
        );
        db.markClosed();
        s.close();
      }

      // 1b. Prefix containment direction B -> A (team-notes -> team) across restart
      const dbPathBA = join(base, "ba.db");
      {
        const s = new Database(dbPathBA, { create: true });
        const db = new SqlitePluginDatabase(s);
        const teamNotes = db.forPlugin("team-notes");
        expect(teamNotes.tablePrefix).toBe("p_team_notes_");
        teamNotes.migrate([
          {
            version: 1,
            name: "init",
            upSql: "CREATE TABLE IF NOT EXISTS p_team_notes_entries (value TEXT NOT NULL);",
          },
        ]);
        teamNotes.run("INSERT INTO p_team_notes_entries (value) VALUES (?)", "team-notes");
        db.markClosed();
        s.close();
      }
      {
        const s = new Database(dbPathBA, { create: true });
        const db = new SqlitePluginDatabase(s);
        expect(() => db.forPlugin("team")).toThrow(/overlaps/i);
        expect(() => db.forPlugin("custom-parent", { tablePrefix: "p_team_" })).toThrow(
          /overlaps/i,
        );
        db.markClosed();
        s.close();
      }

      // 1c. Pre-existing persisted overlap in plugin_sql_namespaces is detected on open
      const dbPathLegacy = join(base, "legacy-overlap.db");
      {
        const s = new Database(dbPathLegacy, { create: true });
        const db = new SqlitePluginDatabase(s);
        s.query(
          "INSERT INTO plugin_sql_namespaces (plugin_id, table_prefix, created_at) VALUES (?, ?, ?)",
        ).run("team", "p_team_", Date.now());
        s.query(
          "INSERT INTO plugin_sql_namespaces (plugin_id, table_prefix, created_at) VALUES (?, ?, ?)",
        ).run("team-notes", "p_team_notes_", Date.now());
        expect(() => db.forPlugin("team")).toThrow(/overlaps/i);
        expect(() => db.forPlugin("team-notes")).toThrow(/overlaps/i);
        db.markClosed();
        s.close();
      }

      // 2. P1 #2: SQLite ON CONFLICT ROLLBACK invalidates outer transaction immediately (zero autocommit leaks!)
      const sqliteTx = new Database(":memory:");
      const dbTx = new SqlitePluginDatabase(sqliteTx);
      const demo = dbTx.forPlugin("demo");
      demo.migrate([
        {
          version: 1,
          name: "events",
          upSql: `
            CREATE TABLE p_demo_events_rollback (value TEXT UNIQUE ON CONFLICT ROLLBACK);
            CREATE TABLE p_demo_events_abort (value TEXT UNIQUE ON CONFLICT ABORT);
          `,
        },
      ]);

      // Control: ON CONFLICT ABORT keeps outer transaction active & rolls back only inner savepoint
      expect(() =>
        demo.transaction((tx) => {
          tx.run("INSERT INTO p_demo_events_abort (value) VALUES (?)", "first");
          expect(() =>
            tx.transaction((inner) => {
              inner.run("INSERT INTO p_demo_events_abort (value) VALUES (?)", "first");
            }),
          ).toThrow();
          expect(tx.isActive).toBe(true);
          tx.run("INSERT INTO p_demo_events_abort (value) VALUES (?)", "after");
          throw new Error("outer failure");
        }),
      ).toThrow("outer failure");
      expect(demo.all("SELECT value FROM p_demo_events_abort")).toEqual([]);

      // Regression A: ON CONFLICT ROLLBACK invalidates outer tx AND blocks tx.run / demo.run autocommit writes!
      let outerActiveAfterInnerRollback = true;
      expect(() =>
        demo.transaction((tx) => {
          tx.run("INSERT INTO p_demo_events_rollback (value) VALUES (?)", "first");
          expect(() =>
            tx.transaction((inner) => {
              inner.run("INSERT INTO p_demo_events_rollback (value) VALUES (?)", "first");
            }),
          ).toThrow();
          outerActiveAfterInnerRollback = tx.isActive;
          // Attempting to write via tx OR via handle MUST throw instead of auto-committing!
          expect(() =>
            demo.run("INSERT INTO p_demo_events_rollback (value) VALUES (?)", "via-handle"),
          ).toThrow(/rolled back/i);
          tx.run("INSERT INTO p_demo_events_rollback (value) VALUES (?)", "after");
        }),
      ).toThrow(/rolled back/i);
      expect(outerActiveAfterInnerRollback).toBe(false);
      expect(demo.all("SELECT value FROM p_demo_events_rollback")).toEqual([]);

      // Regression B: Outer catches inner ON CONFLICT ROLLBACK and returns normally -> MUST still throw rolled-back error & leave zero rows!
      expect(() =>
        demo.transaction((tx) => {
          tx.run("INSERT INTO p_demo_events_rollback (value) VALUES (?)", "first");
          try {
            tx.transaction((inner) => {
              inner.run("INSERT INTO p_demo_events_rollback (value) VALUES (?)", "first");
            });
          } catch {
            // Swallow inner error and attempt normal return
          }
          expect(tx.isActive).toBe(false);
          return "should-not-succeed";
        }),
      ).toThrow(/rolled back/i);
      expect(demo.all("SELECT value FROM p_demo_events_rollback")).toEqual([]);

      // Subsequent independent transaction MUST work normally after savepointDepth unwinds!
      const committed = demo.transaction((tx) => {
        expect(tx.isActive).toBe(true);
        tx.run("INSERT INTO p_demo_events_rollback (value) VALUES (?)", "fresh-ok");
        return "done";
      });
      expect(committed).toBe("done");
      expect(demo.all("SELECT value FROM p_demo_events_rollback")).toEqual([{ value: "fresh-ok" }]);

      dbTx.markClosed();
      sqliteTx.close();
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});
