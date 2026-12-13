import { describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { PluginDefinition } from "@agentx/core";
import { createOutOfProcessPlugin, type PluginManifest } from "@agentx/plugin-sdk";
import { eq } from "drizzle-orm";
import { organizations, orgMembers, pluginConfigs, plugins, users } from "../src/db/schema.ts";
import { createKernel } from "../src/kernel.ts";
import { resolveSafeWebEntryPath } from "../src/services/plugin-manager.ts";

function makeManagedPlugin(
  id: string,
  opts: {
    provides?: string[];
    required?: string[];
    configJsonSchema?: Record<string, unknown>;
    entryWeb?: string;
    onSetup?: () => void | Promise<void>;
  } = {},
): PluginDefinition {
  return {
    manifest: {
      id,
      name: `Plugin ${id}`,
      version: "1.2.3",
      description: `Test plugin ${id}`,
      engineVersion: "^2.0.0",
      mode: "in-process",
      provides: opts.provides ?? [],
      inject: { required: opts.required ?? [], optional: [] },
      permissions: ["storage:kv"],
      ...(opts.entryWeb ? { entry: { web: opts.entryWeb } } : {}),
      ...(opts.configJsonSchema ? { configJsonSchema: opts.configJsonSchema } : {}),
    },
    async setup(ctx) {
      for (const svc of opts.provides ?? []) {
        ctx.provide(svc, {});
      }
      await opts.onSetup?.();
    },
  };
}

async function seedUsersAndOrgs(kernel: ReturnType<typeof createKernel>) {
  const ownerRes = await kernel.auth.setupAdmin({
    setupToken: kernel.auth.setupToken,
    username: "alice",
    displayName: "Alice Owner",
    password: "password123",
    orgName: "Primary Org",
  });

  const now = Date.now();
  const pwHash = await Bun.password.hash("password123", { algorithm: "bcrypt", cost: 4 });

  // Member in Primary Org
  kernel.db.db
    .insert(users)
    .values({
      id: "usr_member",
      username: "charlie",
      displayName: "Charlie Member",
      passwordHash: pwHash,
      passwordUpdatedAt: now,
      createdAt: now,
      updatedAt: now,
    })
    .run();
  kernel.db.db
    .insert(orgMembers)
    .values({
      orgId: ownerRes.org.id,
      userId: "usr_member",
      role: "member",
      createdAt: now,
    })
    .run();

  // Owner of Secondary Org (NOT instance admin)
  kernel.db.db
    .insert(users)
    .values({
      id: "usr_bob",
      username: "bob",
      displayName: "Bob OrgB Owner",
      passwordHash: pwHash,
      passwordUpdatedAt: now,
      createdAt: now + 10,
      updatedAt: now + 10,
    })
    .run();
  kernel.db.db
    .insert(organizations)
    .values({
      id: "org_secondary",
      name: "Secondary Org",
      createdAt: now + 10,
      updatedAt: now + 10,
    })
    .run();
  kernel.db.db
    .insert(orgMembers)
    .values({
      orgId: "org_secondary",
      userId: "usr_bob",
      role: "owner",
      createdAt: now + 10,
    })
    .run();

  const memberLogin = await kernel.auth.login("charlie", "password123");
  const bobLogin = await kernel.auth.login("bob", "password123");

  return {
    ownerToken: ownerRes.token,
    primaryOrgId: ownerRes.org.id,
    memberToken: memberLogin.token,
    bobToken: bobLogin.token,
    secondaryOrgId: "org_secondary",
  };
}

describe("PluginManagerService & /api/core/plugins management API (M3 Batch 8 TDD)", () => {
  test("persists enable/disable across restarts, enforces dependency/failure guards, and applies primary-org instance RBAC", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agentx-pm-life-"));
    const dbPath = join(dir, "agentx.db");

    let providerStarts = 0;
    let consumerStarts = 0;
    let flakyShouldFail = false;

    const registerAll = (kernel: ReturnType<typeof createKernel>) => {
      kernel.pluginManager.registerPlugin(
        makeManagedPlugin("alpha-provider", {
          provides: ["alphaSvc"],
          onSetup: () => {
            providerStarts++;
          },
        }),
        { source: "local" },
      );
      kernel.pluginManager.registerPlugin(
        makeManagedPlugin("beta-consumer", {
          required: ["alphaSvc"],
          onSetup: () => {
            consumerStarts++;
          },
        }),
        { source: "git" },
      );
      kernel.pluginManager.registerPlugin(
        makeManagedPlugin("flaky-plugin", {
          onSetup: () => {
            if (flakyShouldFail) throw new Error("boom during setup");
          },
        }),
        { source: "npm" },
      );
    };

    try {
      const k1 = createKernel({ dbPath });
      registerAll(k1);
      expect((await k1.start()).failed).toEqual([]);
      expect(providerStarts).toBe(1);
      expect(consumerStarts).toBe(1);

      const { ownerToken, memberToken, bobToken } = await seedUsersAndOrgs(k1);

      // Unauthenticated -> 401
      const unauth = await k1.httpApp.request("/api/core/plugins");
      expect(unauth.status).toBe(401);

      // Authenticated list includes source/mode/state/enabled
      const listRes = await k1.httpApp.request("/api/core/plugins", {
        headers: { authorization: `Bearer ${memberToken}` },
      });
      expect(listRes.status).toBe(200);
      const list = (await listRes.json()) as Array<{
        id: string;
        source: string;
        state: string;
        enabled: boolean;
      }>;
      expect(list.find((p) => p.id === "alpha-provider")).toMatchObject({
        source: "local",
        state: "active",
        enabled: true,
      });
      expect(list.find((p) => p.id === "beta-consumer")).toMatchObject({
        source: "git",
        state: "active",
        enabled: true,
      });

      // Member & secondary-org owner CANNOT enable/disable/reload
      for (const badToken of [memberToken, bobToken]) {
        for (const action of ["disable", "enable", "reload"]) {
          const res = await k1.httpApp.request(`/api/core/plugins/beta-consumer/${action}`, {
            method: "POST",
            headers: { authorization: `Bearer ${badToken}` },
          });
          expect(res.status).toBe(403);
        }
      }

      // Disabling provider while consumer is active -> 409 Conflict, stays enabled=true
      const blockedDisable = await k1.httpApp.request("/api/core/plugins/alpha-provider/disable", {
        method: "POST",
        headers: { authorization: `Bearer ${ownerToken}` },
      });
      expect(blockedDisable.status).toBe(409);
      const providerRow = k1.db.db
        .select()
        .from(plugins)
        .where(eq(plugins.id, "alpha-provider"))
        .get();
      expect(providerRow?.enabled).toBe(true);

      // Disable consumer cleanly -> 200, state=stopped, enabled=false
      const disableConsumer = await k1.httpApp.request("/api/core/plugins/beta-consumer/disable", {
        method: "POST",
        headers: { authorization: `Bearer ${ownerToken}` },
      });
      expect(disableConsumer.status).toBe(200);
      expect(await disableConsumer.json()).toMatchObject({
        id: "beta-consumer",
        state: "stopped",
        enabled: false,
      });

      // Disable flaky plugin, then make setup fail -> enable returns 422 and keeps enabled=false
      const disableFlaky = await k1.httpApp.request("/api/core/plugins/flaky-plugin/disable", {
        method: "POST",
        headers: { authorization: `Bearer ${ownerToken}` },
      });
      expect(disableFlaky.status).toBe(200);
      flakyShouldFail = true;
      const failedEnable = await k1.httpApp.request("/api/core/plugins/flaky-plugin/enable", {
        method: "POST",
        headers: { authorization: `Bearer ${ownerToken}` },
      });
      expect(failedEnable.status).toBe(422);
      const flakyRow = k1.db.db.select().from(plugins).where(eq(plugins.id, "flaky-plugin")).get();
      expect(flakyRow?.enabled).toBe(false);

      // Reload active provider -> 200, increments starts
      const reloadRes = await k1.httpApp.request("/api/core/plugins/alpha-provider/reload", {
        method: "POST",
        headers: { authorization: `Bearer ${ownerToken}` },
      });
      expect(reloadRes.status).toBe(200);
      expect(providerStarts).toBe(2);

      await k1.shutdown();

      // Restart Kernel on same DB: disabled plugins MUST remain skipped
      flakyShouldFail = false;
      const k2 = createKernel({ dbPath });
      registerAll(k2);
      const start2 = await k2.start();
      expect(start2.failed).toEqual([]);
      expect(start2.started).toEqual(["alpha-provider"]);
      expect(providerStarts).toBe(3);
      expect(consumerStarts).toBe(1);
      expect(k2.engine.getSnapshot("beta-consumer").state).toBe("registered");
      expect(k2.engine.getSnapshot("flaky-plugin").state).toBe("registered");

      // Re-enable beta-consumer after restart -> active & enabled=true
      const reEnable = await k2.httpApp.request("/api/core/plugins/beta-consumer/enable", {
        method: "POST",
        headers: { authorization: `Bearer ${ownerToken}` },
      });
      expect(reEnable.status).toBe(200);
      expect(await reEnable.json()).toMatchObject({
        id: "beta-consumer",
        state: "active",
        enabled: true,
      });
      expect(consumerStarts).toBe(2);
      await k2.shutdown();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("validates scoped plugin config against configJsonSchema, enforces org isolation, and preserves secretsJson", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agentx-pm-cfg-"));
    const kernel = createKernel({ dbPath: join(dir, "agentx.db") });

    const schema = {
      type: "object",
      additionalProperties: false,
      required: ["apiUrl"],
      properties: {
        apiUrl: { type: "string", minLength: 5 },
        retries: { type: "integer", minimum: 0, maximum: 5 },
        mode: { type: "string", enum: ["fast", "safe"] },
        enabledFeature: { type: "boolean" },
      },
    };
    kernel.pluginManager.registerPlugin(
      makeManagedPlugin("cfg-plugin", { configJsonSchema: schema }),
      { source: "local" },
    );

    try {
      await kernel.start();
      const { ownerToken, primaryOrgId, memberToken, bobToken, secondaryOrgId } =
        await seedUsersAndOrgs(kernel);

      // Pre-seed a secret on global scope to ensure PUT /config never clobbers or leaks secrets
      kernel.db.db
        .insert(pluginConfigs)
        .values({
          pluginId: "cfg-plugin",
          scopeType: "global",
          scopeId: "",
          configJson: "{}",
          secretsJson: JSON.stringify({ apiKey: "super-secret" }),
          updatedAt: Date.now(),
        })
        .run();

      // Invalid global config (missing required apiUrl) -> 400
      const badGlobal = await kernel.httpApp.request("/api/core/plugins/cfg-plugin/config", {
        method: "PUT",
        headers: {
          authorization: `Bearer ${ownerToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ scopeType: "global", config: { retries: 2 } }),
      });
      expect(badGlobal.status).toBe(400);

      // Invalid global config (unknown field / out-of-range) -> 400
      const badField = await kernel.httpApp.request("/api/core/plugins/cfg-plugin/config", {
        method: "PUT",
        headers: {
          authorization: `Bearer ${ownerToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          scopeType: "global",
          config: { apiUrl: "https://ok.test", retries: 99, extra: true },
        }),
      });
      expect(badField.status).toBe(400);

      // Valid global config -> 200 & secrets preserved
      const saveGlobal = await kernel.httpApp.request("/api/core/plugins/cfg-plugin/config", {
        method: "PUT",
        headers: {
          authorization: `Bearer ${ownerToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          scopeType: "global",
          config: { apiUrl: "https://global.test", retries: 2, mode: "safe" },
        }),
      });
      expect(saveGlobal.status).toBe(200);
      const savedGlobalBody = (await saveGlobal.json()) as {
        config: Record<string, unknown>;
        effectiveConfig: Record<string, unknown>;
      };
      expect(savedGlobalBody.config).toEqual({
        apiUrl: "https://global.test",
        retries: 2,
        mode: "safe",
      });
      expect(JSON.stringify(savedGlobalBody)).not.toContain("super-secret");
      const rawRow = kernel.db.db
        .select()
        .from(pluginConfigs)
        .where(eq(pluginConfigs.pluginId, "cfg-plugin"))
        .get();
      expect(rawRow?.secretsJson).toContain("super-secret");

      // Bob (owner of Org B) cannot read/write global or Org A config -> 403
      expect(
        (
          await kernel.httpApp.request("/api/core/plugins/cfg-plugin/config?scopeType=global", {
            headers: { authorization: `Bearer ${bobToken}` },
          })
        ).status,
      ).toBe(403);
      expect(
        (
          await kernel.httpApp.request(
            `/api/core/plugins/cfg-plugin/config?scopeType=org&scopeId=${primaryOrgId}`,
            { headers: { authorization: `Bearer ${bobToken}` } },
          )
        ).status,
      ).toBe(403);

      // Member in Org A can read Org A config, cannot write Org A config
      expect(
        (
          await kernel.httpApp.request(
            `/api/core/plugins/cfg-plugin/config?scopeType=org&scopeId=${primaryOrgId}`,
            { headers: { authorization: `Bearer ${memberToken}` } },
          )
        ).status,
      ).toBe(200);
      expect(
        (
          await kernel.httpApp.request("/api/core/plugins/cfg-plugin/config", {
            method: "PUT",
            headers: {
              authorization: `Bearer ${memberToken}`,
              "content-type": "application/json",
            },
            body: JSON.stringify({
              scopeType: "org",
              scopeId: primaryOrgId,
              config: { retries: 4 },
            }),
          })
        ).status,
      ).toBe(403);

      // Bob CAN write partial override on Org B (inherits apiUrl from global)
      const bobSave = await kernel.httpApp.request("/api/core/plugins/cfg-plugin/config", {
        method: "PUT",
        headers: {
          authorization: `Bearer ${bobToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          scopeType: "org",
          scopeId: secondaryOrgId,
          config: { retries: 4, mode: "fast", enabledFeature: true },
        }),
      });
      expect(bobSave.status).toBe(200);
      expect(await bobSave.json()).toMatchObject({
        scopeType: "org",
        scopeId: secondaryOrgId,
        config: { retries: 4, mode: "fast", enabledFeature: true },
        effectiveConfig: {
          apiUrl: "https://global.test",
          retries: 4,
          mode: "fast",
          enabledFeature: true,
        },
      });
    } finally {
      await kernel.shutdown();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("serves confined external plugin web/entry.js (including scoped IDs), blocks unauthenticated/disabled/escaped paths", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agentx-pm-web-"));
    const pluginDir = join(dir, "ext-widget");
    const scopedDir = join(dir, "scoped-widget");
    const escapeDir = join(dir, "escape-widget");
    const outsideFile = join(dir, "secret.js");
    mkdirSync(join(pluginDir, "web"), { recursive: true });
    mkdirSync(join(scopedDir, "web"), { recursive: true });
    mkdirSync(join(escapeDir, "web"), { recursive: true });

    writeFileSync(
      join(pluginDir, "web", "entry.js"),
      "export function setupWeb() { return () => {}; }\n",
    );
    writeFileSync(
      join(scopedDir, "web", "entry.js"),
      "export function setupWeb() { return () => {}; }\n",
    );
    writeFileSync(outsideFile, "export const stolen = true;\n");
    symlinkSync(outsideFile, join(escapeDir, "web", "entry.js"));

    // Direct containment helper rejects traversal, symlink escape, and non-js files
    writeFileSync(join(pluginDir, "web", "readme.txt"), "hello");
    expect(resolveSafeWebEntryPath(pluginDir, "../secret.js")).toBeUndefined();
    expect(resolveSafeWebEntryPath(escapeDir, "web/entry.js")).toBeUndefined();
    expect(resolveSafeWebEntryPath(pluginDir, "web/readme.txt")).toBeUndefined();
    expect(resolveSafeWebEntryPath(pluginDir, "web/entry.js")).toBeDefined();

    const kernel = createKernel({ dbPath: join(dir, "agentx.db") });
    kernel.pluginManager.registerPlugin(
      makeManagedPlugin("ext-widget", { entryWeb: "web/entry.js" }),
      { source: "local", pluginDir },
    );
    kernel.pluginManager.registerPlugin(
      makeManagedPlugin("@acme/scoped-widget", { entryWeb: "web/entry.js" }),
      { source: "npm", pluginDir: scopedDir },
    );
    kernel.pluginManager.registerPlugin(
      makeManagedPlugin("escape-widget", { entryWeb: "web/entry.js" }),
      { source: "local", pluginDir: escapeDir },
    );

    try {
      await kernel.start();
      const { ownerToken } = await seedUsersAndOrgs(kernel);

      // Unauthenticated -> 401
      const unauth = await kernel.httpApp.request("/api/plugins/ext-widget/web/entry.js");
      expect(unauth.status).toBe(401);

      // Active plugin -> 200 text/javascript + nosniff + no-store
      const okRes = await kernel.httpApp.request("/api/plugins/ext-widget/web/entry.js", {
        headers: { authorization: `Bearer ${ownerToken}` },
      });
      expect(okRes.status).toBe(200);
      expect(okRes.headers.get("content-type")).toContain("text/javascript");
      expect(okRes.headers.get("x-content-type-options")).toBe("nosniff");
      expect(okRes.headers.get("cache-control")).toBe("no-store");
      expect(await okRes.text()).toContain("setupWeb");

      // Scoped plugin ID works via encoded URL for web entry AND management/config endpoints
      const encodedScopedId = encodeURIComponent("@acme/scoped-widget");
      const scopedUrl = `/api/plugins/${encodedScopedId}/web/entry.js`;
      const scopedRes = await kernel.httpApp.request(scopedUrl, {
        headers: { authorization: `Bearer ${ownerToken}` },
      });
      expect(scopedRes.status).toBe(200);
      expect(await scopedRes.text()).toContain("setupWeb");

      const scopedCfg = await kernel.httpApp.request(
        `/api/core/plugins/${encodedScopedId}/config?scopeType=global`,
        { headers: { authorization: `Bearer ${ownerToken}` } },
      );
      expect(scopedCfg.status).toBe(200);
      expect(((await scopedCfg.json()) as { pluginId: string }).pluginId).toBe(
        "@acme/scoped-widget",
      );

      const scopedDisable = await kernel.httpApp.request(
        `/api/core/plugins/${encodedScopedId}/disable`,
        { method: "POST", headers: { authorization: `Bearer ${ownerToken}` } },
      );
      expect(scopedDisable.status).toBe(200);
      expect(((await scopedDisable.json()) as { state: string }).state).toBe("stopped");

      const scopedEnable = await kernel.httpApp.request(
        `/api/core/plugins/${encodedScopedId}/enable`,
        { method: "POST", headers: { authorization: `Bearer ${ownerToken}` } },
      );
      expect(scopedEnable.status).toBe(200);
      const enabledBody = (await scopedEnable.json()) as {
        state: string;
        activationEpoch: number;
      };
      expect(enabledBody.state).toBe("active");
      expect(enabledBody.activationEpoch).toBeGreaterThanOrEqual(2);

      // Same-version reload bumps activationEpoch so external web loader re-imports fresh bundle
      const scopedReload = await kernel.httpApp.request(
        `/api/core/plugins/${encodedScopedId}/reload`,
        { method: "POST", headers: { authorization: `Bearer ${ownerToken}` } },
      );
      expect(scopedReload.status).toBe(200);
      const reloadedBody = (await scopedReload.json()) as {
        state: string;
        activationEpoch: number;
      };
      expect(reloadedBody.state).toBe("active");
      expect(reloadedBody.activationEpoch).toBe(enabledBody.activationEpoch + 1);

      // Symlink-escaped plugin -> hasWebEntry=false and 404
      expect(kernel.pluginManager.getPlugin("escape-widget")?.hasWebEntry).toBe(false);
      const escapeRes = await kernel.httpApp.request("/api/plugins/escape-widget/web/entry.js", {
        headers: { authorization: `Bearer ${ownerToken}` },
      });
      expect(escapeRes.status).toBe(404);

      // Disabling ext-widget immediately revokes web entry -> 404
      const disableRes = await kernel.httpApp.request("/api/core/plugins/ext-widget/disable", {
        method: "POST",
        headers: { authorization: `Bearer ${ownerToken}` },
      });
      expect(disableRes.status).toBe(200);
      const afterDisable = await kernel.httpApp.request("/api/plugins/ext-widget/web/entry.js", {
        headers: { authorization: `Bearer ${ownerToken}` },
      });
      expect(afterDisable.status).toBe(404);
    } finally {
      await kernel.shutdown();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("R1 P1 #5 & P2 #2: disable cancels in-flight enable/reload setup immediately without deadlock, and syncWithDatabase preserves persisted source/mode/manifest", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agentx-pm-r1-"));
    const dbPath = join(dir, "agentx.db");

    try {
      // 1. P1 #5: HTTP enable -> disable and reload -> disable cancel ctx.signal promptly
      for (const mode of ["enable", "reload"] as const) {
        const kernel = createKernel({ dbPath: ":memory:" });
        let waitInSetup = false;
        const signalBox: { current: AbortSignal | null } = { current: null };
        let entered = Promise.withResolvers<void>();
        let release = Promise.withResolvers<void>();

        kernel.pluginManager.registerPlugin({
          manifest: {
            id: "probe",
            name: "Probe",
            version: "1.0.0",
            engineVersion: "^2.0.0",
            mode: "in-process",
            provides: [],
            inject: { required: [], optional: [] },
            permissions: [],
          },
          async setup(ctx) {
            if (!waitInSetup) return;
            signalBox.current = ctx.signal;
            entered.resolve();
            await Promise.race([
              release.promise,
              new Promise<void>((r) =>
                ctx.signal.addEventListener("abort", () => r(), { once: true }),
              ),
            ]);
          },
        });

        try {
          await kernel.start();
          const { ownerToken } = await seedUsersAndOrgs(kernel);
          const post = (action: string) =>
            kernel.httpApp.request(`/api/core/plugins/probe/${action}`, {
              method: "POST",
              headers: { authorization: `Bearer ${ownerToken}` },
            });

          if (mode === "enable") {
            expect((await post("disable")).status).toBe(200);
          }
          waitInSetup = true;
          entered = Promise.withResolvers<void>();
          release = Promise.withResolvers<void>();

          const startReq = post(mode);
          await entered.promise;

          const stopReq = post("disable");
          let settledBeforeRelease = false;
          const both = Promise.all([startReq, stopReq]).then((responses) => {
            settledBeforeRelease = true;
            return responses.map((r) => r.status);
          });

          await Bun.sleep(250);
          expect(settledBeforeRelease).toBe(true);
          expect(signalBox.current?.aborted).toBe(true);
          expect(kernel.engine.getSnapshot("probe").state).toBe("stopped");
          expect(kernel.pluginManager.getPlugin("probe")?.enabled).toBe(false);

          release.resolve();
          const statuses = await both;
          expect(statuses[1]).toBe(200);
          expect(kernel.engine.getSnapshot("probe").state).toBe("stopped");
          expect(kernel.pluginManager.getPlugin("probe")?.enabled).toBe(false);
        } finally {
          release.resolve();
          await kernel.shutdown();
        }
      }

      // 2. P2 #2: syncWithDatabase() without registration meta preserves existing SQLite source/mode/manifestJson
      const k1 = createKernel({ dbPath });
      try {
        k1.pluginManager.registerPlugin(
          {
            manifest: {
              id: "ext-oop",
              name: "External OOP",
              version: "1.2.3",
              description: "Preserved external manifest",
              engineVersion: "^2.0.0",
              mode: "out-of-process",
              process: { command: "python3", args: ["main.py"] },
              provides: [],
              inject: { required: [], optional: [] },
              permissions: ["mcp:register"],
            },
            setup() {},
          },
          { source: "local" },
        );
        await k1.start();
      } finally {
        await k1.shutdown();
      }

      const k2 = createKernel({ dbPath });
      try {
        // Bare engine.register() without meta (like legacy ephemeral callers)
        k2.engine.register({
          manifest: {
            id: "ext-oop",
            name: "External OOP",
            version: "1.2.3",
            engineVersion: "^2.0.0",
            mode: "in-process",
            provides: [],
            inject: { required: [], optional: [] },
            permissions: [],
          },
          setup() {},
        });
        k2.pluginManager.syncWithDatabase();
        const row = k2.db.sqlite
          .query("SELECT source, mode, manifest_json FROM plugins WHERE id = 'ext-oop'")
          .get() as { source: string; mode: string; manifest_json: string } | null;
        expect(row?.source).toBe("local");
        expect(row?.mode).toBe("out-of-process");
        expect(row?.manifest_json).toContain("Preserved external manifest");
      } finally {
        await k2.shutdown();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("R2 P1 #4 & P2 #3: concurrent disable persists enabled=false even when subsequent enable/reload fails, and server restarts emit distinct instanceId", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agentx-pm-r2-"));

    try {
      for (const mode of ["serial", "concurrent-enable", "concurrent-reload"] as const) {
        const dbPath = join(dir, `${mode}.db`);
        let calls = 0;
        const enterDispose = Promise.withResolvers<void>();
        const releaseDispose = Promise.withResolvers<void>();

        const plugin = {
          manifest: {
            id: "probe",
            name: "Probe",
            version: "1.0.0",
            engineVersion: "^2.0.0",
            mode: "in-process" as const,
            provides: [],
            inject: { required: [], optional: [] },
            permissions: [],
          },
          async setup(ctx: { effect: (fn: () => () => Promise<void>) => Promise<void> | void }) {
            if (++calls === 2) throw new Error("failed to start");
            await ctx.effect(() => async () => {
              enterDispose.resolve();
              await releaseDispose.promise;
            });
          },
        };

        const k1 = createKernel({ dbPath });
        k1.pluginManager.registerPlugin(plugin);
        let firstInstanceId = "";
        try {
          await k1.start();
          firstInstanceId = k1.pluginManager.getPlugin("probe")?.instanceId ?? "";
          expect(firstInstanceId.length).toBeGreaterThan(0);

          const { ownerToken } = await seedUsersAndOrgs(k1);
          const post = async (action: string) => {
            const res = await k1.httpApp.request(`/api/core/plugins/probe/${action}`, {
              method: "POST",
              headers: { authorization: `Bearer ${ownerToken}` },
            });
            const body = (await res.json()) as { enabled?: boolean; state?: string };
            return { status: res.status, body };
          };

          const stopReq = post("disable");
          await enterDispose.promise;
          if (mode === "serial") {
            releaseDispose.resolve();
            expect((await stopReq).status).toBe(200);
          }

          const startReq = post(mode === "concurrent-reload" ? "reload" : "enable");
          await Bun.sleep(25);
          releaseDispose.resolve();

          const [stopRes, startRes] = await Promise.all([stopReq, startReq]);
          expect(stopRes.status).toBe(200);
          expect(stopRes.body.enabled).toBe(false);
          expect(startRes.status).toBe(422);
          expect(k1.pluginManager.getPlugin("probe")?.enabled).toBe(false);
        } finally {
          releaseDispose.resolve();
          await k1.shutdown();
        }

        // Restart Kernel on same DB: probe MUST stay disabled (registered) and never run 3rd setup()
        const k2 = createKernel({ dbPath });
        k2.pluginManager.registerPlugin(plugin);
        try {
          await k2.start();
          expect(k2.engine.getSnapshot("probe").state).toBe("registered");
          expect(calls).toBe(2);
          const secondInstanceId = k2.pluginManager.getPlugin("probe")?.instanceId ?? "";
          expect(secondInstanceId.length).toBeGreaterThan(0);
          expect(secondInstanceId).not.toBe(firstInstanceId);
        } finally {
          await k2.shutdown();
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("R3 P1 #1: disabled plugin shadowing host mcp service never leaves out-of-process Python plugin or py_echo alive after kernel.shutdown()", async () => {
    const pyDir = resolve(import.meta.dir, "../../../plugins/example-python-hello");
    const pyManifest = JSON.parse(
      readFileSync(join(pyDir, "plugin.json"), "utf8"),
    ) as PluginManifest;
    const kernel = createKernel({ dbPath: ":memory:" });
    let pyPid = 0;

    const oop = createOutOfProcessPlugin(pyManifest, { pluginDir: pyDir });
    const wrappedPy: PluginDefinition = {
      manifest: { ...oop.manifest, provides: ["svc"] },
      async setup(ctx) {
        await oop.setup(ctx);
        ctx.provide("svc", { ok: true });
      },
    };
    const disabledShadow: PluginDefinition = {
      manifest: {
        id: "disabled-shadow",
        name: "Disabled Shadow",
        version: "1.0.0",
        engineVersion: "^2.0.0",
        mode: "in-process",
        provides: ["mcp"],
        inject: { required: ["child"], optional: [] },
        permissions: [],
      },
      setup() {},
    };
    const consumer: PluginDefinition = {
      manifest: {
        id: "consumer",
        name: "Consumer",
        version: "1.0.0",
        engineVersion: "^2.0.0",
        mode: "in-process",
        provides: ["child"],
        inject: { required: ["svc"], optional: [] },
        permissions: [],
      },
      setup(ctx) {
        ctx.provide("child", { ok: true });
      },
    };

    kernel.pluginManager.registerPlugin(disabledShadow);
    kernel.pluginManager.registerPlugin(wrappedPy);
    kernel.pluginManager.registerPlugin(consumer);
    kernel.pluginManager.syncWithDatabase();
    await kernel.pluginManager.disablePlugin("disabled-shadow");

    try {
      const start = await kernel.start();
      expect(start.failed).toEqual([]);
      const healthRes = await kernel.httpApp.request("/api/plugins/example-python-hello/health");
      expect(healthRes.status).toBe(200);
      const health = (await healthRes.json()) as { pid: number };
      pyPid = health.pid;
      expect(pyPid).toBeGreaterThan(0);
      expect(kernel.mcp.get("py_echo")).toBeDefined();

      await kernel.shutdown();

      expect(kernel.engine.getSnapshot("consumer").state).toBe("stopped");
      expect(kernel.engine.getSnapshot("example-python-hello").state).toBe("stopped");
      expect(kernel.mcp.get("py_echo")).toBeUndefined();
      expect(existsSync(`/proc/${pyPid}`)).toBe(false);
    } finally {
      for (const p of kernel.engine.listPlugins()) {
        await kernel.engine.stopPlugin(p.id, { force: true }).catch(() => {});
      }
      await kernel.shutdown().catch(() => {});
    }
  });

  test("R3 P1 #2 & P2 #3: concurrent rejected disable preserves persisted enabled=true on restart, unopposed disable still disables, and management commit emits post-commit sync event", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agentx-pm-r3-"));
    try {
      for (const mode of ["serial", "during-enable", "during-reload", "unopposed"] as const) {
        const dbPath = join(dir, `${mode}.db`);
        const k1 = createKernel({ dbPath });
        const enter = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        const mgmtEvents: Array<{ pluginId: string; state: string; enabled: boolean }> = [];

        const provider: PluginDefinition = {
          manifest: {
            id: "provider",
            name: "Provider",
            version: "1.0.0",
            engineVersion: "^2.0.0",
            mode: "in-process",
            provides: ["svc"],
            inject: { required: [], optional: [] },
            permissions: [],
          },
          setup(ctx) {
            ctx.provide("svc", { ok: true });
          },
        };
        const consumer: PluginDefinition = {
          manifest: {
            id: "consumer",
            name: "Consumer",
            version: "1.0.0",
            engineVersion: "^2.0.0",
            mode: "in-process",
            provides: [],
            inject: { required: ["svc"], optional: [] },
            permissions: [],
          },
          setup(ctx) {
            ctx.service("svc");
          },
        };

        k1.pluginManager.registerPlugin(provider);
        k1.pluginManager.registerPlugin(consumer);
        k1.pluginManager.syncWithDatabase();
        await k1.pluginManager.disablePlugin("provider");
        await k1.pluginManager.disablePlugin("consumer");

        try {
          await k1.start();
          const { ownerToken } = await seedUsersAndOrgs(k1);
          k1.engine.events.subscribe("plugin.state_changed", "slow-active", async (payload) => {
            const e = payload as { pluginId?: string; state?: string };
            if (e.pluginId === "provider" && e.state === "active") {
              enter.resolve();
              await release.promise;
            }
          });
          k1.engine.events.subscribe("plugin.management_updated", "obs", (payload) => {
            const e = payload as { pluginId: string; state: string; enabled: boolean };
            // Verify DB already reflects committed enabled flag when event fires
            const live = k1.pluginManager.getPlugin(e.pluginId);
            expect(live?.enabled).toBe(e.enabled);
            mgmtEvents.push(e);
          });

          const post = async (id: string, action: string) => {
            const res = await k1.httpApp.request(`/api/core/plugins/${id}/${action}`, {
              method: "POST",
              headers: { authorization: `Bearer ${ownerToken}` },
            });
            const body = (await res.json()) as { enabled?: boolean; state?: string };
            return { status: res.status, body };
          };

          const act = post("provider", mode === "during-reload" ? "reload" : "enable");
          await enter.promise;
          if (mode === "serial") {
            release.resolve();
            expect((await act).status).toBe(200);
          }

          const dep = mode === "unopposed" ? null : await post("consumer", "enable");
          if (dep) {
            expect(dep.status).toBe(200);
            expect(dep.body.enabled).toBe(true);
          }

          const stop = post("provider", "disable");
          await Bun.sleep(30);
          release.resolve();

          const [actRes, stopRes] = await Promise.all([act, stop]);
          expect(actRes.status).toBe(200);
          const info = k1.pluginManager.getPlugin("provider");

          if (mode === "unopposed") {
            expect(stopRes.status).toBe(200);
            expect(stopRes.body.enabled).toBe(false);
            expect(info?.enabled).toBe(false);
            expect(info?.state).toBe("stopped");
            expect(mgmtEvents.at(-1)).toEqual({
              pluginId: "provider",
              state: "stopped",
              enabled: false,
            });
          } else {
            expect(actRes.body.enabled).toBe(true);
            expect(actRes.body.state).toBe("active");
            expect(stopRes.status).toBe(409);
            expect(info?.enabled).toBe(true);
            expect(info?.state).toBe("active");
            expect(info?.activationEpoch).toBe(1);
            expect(
              mgmtEvents.some(
                (ev) => ev.pluginId === "provider" && ev.state === "active" && ev.enabled === true,
              ),
            ).toBe(true);
          }
        } finally {
          release.resolve();
          await k1.shutdown();
        }

        // Restart Kernel on same DB and confirm persisted enabled state matches
        const k2 = createKernel({ dbPath });
        k2.pluginManager.registerPlugin(provider);
        k2.pluginManager.registerPlugin(consumer);
        try {
          await k2.start();
          if (mode === "unopposed") {
            expect(k2.engine.getSnapshot("provider").state).toBe("registered");
            expect(k2.engine.getSnapshot("consumer").state).toBe("registered");
          } else {
            expect(k2.engine.getSnapshot("provider").state).toBe("active");
            expect(k2.engine.getSnapshot("consumer").state).toBe("active");
          }
        } finally {
          await k2.shutdown();
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("R4 P1 #1: successful enable/reload commits persisted enabled=true before a queued subsequent reload starts and fails", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agentx-pm-r4-"));
    try {
      for (const mode of ["serial", "concurrent-enable", "concurrent-reload"] as const) {
        const dbPath = join(dir, `${mode}.db`);
        let calls = 0;
        const enter = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        const plugin: PluginDefinition = {
          manifest: {
            id: "probe",
            name: "Probe",
            version: "1.0.0",
            engineVersion: "^2.0.0",
            mode: "in-process",
            provides: [],
            inject: { required: [], optional: [] },
            permissions: [],
          },
          async setup() {
            if (++calls === 2) throw new Error("failed on second start");
            if (calls === 1) {
              enter.resolve();
              await release.promise;
            }
          },
        };

        const k1 = createKernel({ dbPath });
        k1.pluginManager.registerPlugin(plugin);
        k1.pluginManager.syncWithDatabase();
        await k1.pluginManager.disablePlugin("probe");
        try {
          await k1.start();
          const { ownerToken } = await seedUsersAndOrgs(k1);
          const post = async (action: string) => {
            const res = await k1.httpApp.request(`/api/core/plugins/probe/${action}`, {
              method: "POST",
              headers: { authorization: `Bearer ${ownerToken}` },
            });
            const body = (await res.json()) as { enabled?: boolean; state?: string };
            return { status: res.status, body };
          };

          const first = post(mode === "concurrent-reload" ? "reload" : "enable");
          await enter.promise;
          if (mode === "serial") {
            release.resolve();
            const serialFirst = await first;
            expect(serialFirst.status).toBe(200);
            expect(serialFirst.body.enabled).toBe(true);
          }

          const second = post("reload");
          await Bun.sleep(25);
          release.resolve();

          const [firstRes, secondRes] = await Promise.all([first, second]);
          expect(firstRes.status).toBe(200);
          expect(firstRes.body.enabled).toBe(true);
          expect(firstRes.body.state).toBe("active");
          expect(secondRes.status).toBe(422);
          expect(k1.pluginManager.getPlugin("probe")?.enabled).toBe(true);
        } finally {
          release.resolve();
          await k1.shutdown();
        }

        // Restart Kernel on same DB: probe MUST stay enabled and activate (calls === 3)
        const k2 = createKernel({ dbPath });
        k2.pluginManager.registerPlugin(plugin);
        try {
          await k2.start();
          expect(k2.engine.getSnapshot("probe").state).toBe("active");
          expect(calls).toBe(3);
        } finally {
          await k2.shutdown();
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
