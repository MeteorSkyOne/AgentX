import { describe, expect, test } from "bun:test";
import type {
  AuthServiceContract,
  PluginStorageContract,
  SystemRuntimeServiceContract,
} from "@agentx/plugin-sdk";
import { createTestHost } from "@agentx/plugin-sdk/testing";
import type {
  Organization,
  PluginConfigScope,
  PluginConfigScopeType,
  User,
} from "@agentx/protocol";
import { Hono } from "hono";
import { SYSTEM_OPS_PLUGIN_ID, systemOpsManifest } from "../manifest.ts";
import {
  type SelfUpdateOverview,
  SelfUpdateSettingsSchema,
  type ServerSettings,
  ToolUpdateSettingsSchema,
  type ToolUpdatesOverview,
} from "../schema.ts";
import { createSystemOpsPlugin, type ExecCommandResult } from "../src/server/index.ts";

function createMemoryStorage(): PluginStorageContract {
  const kv = new Map<string, Map<string, unknown>>();
  const configs = new Map<string, Record<string, unknown>>();

  return {
    setKv(pluginId, scopeKey, key, value) {
      const bagKey = `${pluginId}:${scopeKey}`;
      let bag = kv.get(bagKey);
      if (!bag) {
        bag = new Map();
        kv.set(bagKey, bag);
      }
      bag.set(key, structuredClone(value));
    },
    getKv<T = unknown>(pluginId: string, scopeKey: string, key: string): T | undefined {
      return kv.get(`${pluginId}:${scopeKey}`)?.get(key) as T | undefined;
    },
    deleteKv(pluginId, scopeKey, key) {
      kv.get(`${pluginId}:${scopeKey}`)?.delete(key);
    },
    listKv<T = unknown>(pluginId: string, scopeKey: string, prefix = "") {
      const bag = kv.get(`${pluginId}:${scopeKey}`);
      if (!bag) return [];
      const out: Array<{ key: string; value: T }> = [];
      for (const [k, v] of bag.entries()) {
        if (!prefix || k.startsWith(prefix)) {
          out.push({ key: k, value: v as T });
        }
      }
      return out;
    },
    setConfig(
      pluginId: string,
      scopeType: PluginConfigScopeType,
      scopeId: string,
      config: Record<string, unknown>,
    ) {
      configs.set(`${pluginId}:${scopeType}:${scopeId}`, structuredClone(config));
    },
    getMergedConfig(pluginId: string, scope?: PluginConfigScope) {
      const globalCfg = configs.get(`${pluginId}:global:`) ?? {};
      const orgCfg = scope?.orgId ? (configs.get(`${pluginId}:org:${scope.orgId}`) ?? {}) : {};
      return { ...globalCfg, ...orgCfg };
    },
  };
}

function createSandbox(options?: {
  version?: string;
  restartSupported?: boolean;
  execCommand?: (
    cmd: string,
    args: string[],
    opts: { signal?: AbortSignal; timeoutMs?: number },
  ) => Promise<ExecCommandResult>;
  fetchImpl?: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
  selfUpdateInstaller?: (opts: {
    targetVersion: string;
    channel: "release" | "dev";
    signal: AbortSignal;
  }) => Promise<{ updated: boolean; version?: string; message?: string }>;
  now?: () => number;
}) {
  const host = createTestHost();
  const baseNow = 1_700_000_000_000;

  const instanceAdmin: User = {
    id: "usr_root",
    username: "root",
    displayName: "Root Admin",
    createdAt: baseNow,
    updatedAt: baseNow,
  };
  const orgMember: User = {
    id: "usr_member",
    username: "member",
    displayName: "Org Member",
    createdAt: baseNow,
    updatedAt: baseNow,
  };
  const secondaryOrgAdmin: User = {
    id: "usr_sec_admin",
    username: "secadmin",
    displayName: "Secondary Org Admin",
    createdAt: baseNow,
    updatedAt: baseNow,
  };

  const orgsByUser = new Map<string, Organization[]>([
    [
      instanceAdmin.id,
      [
        {
          id: "org_primary",
          name: "Primary",
          role: "owner",
          createdAt: baseNow,
          updatedAt: baseNow,
        },
        {
          id: "org_secondary",
          name: "Secondary",
          role: "admin",
          createdAt: baseNow + 1,
          updatedAt: baseNow + 1,
        },
      ],
    ],
    [
      orgMember.id,
      [
        {
          id: "org_primary",
          name: "Primary",
          role: "member",
          createdAt: baseNow,
          updatedAt: baseNow,
        },
      ],
    ],
    [
      secondaryOrgAdmin.id,
      [
        {
          id: "org_secondary",
          name: "Secondary",
          role: "owner",
          createdAt: baseNow + 1,
          updatedAt: baseNow + 1,
        },
      ],
    ],
  ]);

  const userByToken = new Map<string, User>([
    ["tok_root", instanceAdmin],
    ["tok_member", orgMember],
    ["tok_sec_admin", secondaryOrgAdmin],
  ]);

  const auth: AuthServiceContract = {
    isOrgMember: (userId, orgId) => (orgsByUser.get(userId) ?? []).some((o) => o.id === orgId),
    isOrgAdmin: (userId, orgId) =>
      (orgsByUser.get(userId) ?? []).some(
        (o) => o.id === orgId && (o.role === "owner" || o.role === "admin"),
      ),
    isInstanceAdmin: (userId) => userId === instanceAdmin.id,
    listOrganizationsForUser: (userId) => orgsByUser.get(userId) ?? [],
  };

  let restartCalls = 0;
  const systemRuntime: SystemRuntimeServiceContract = {
    version: options?.version ?? "2.0.0",
    buildVersion: "2.0.0-test",
    dataDir: "/tmp/agentx-sysops-test",
    attachmentsDir: "/tmp/agentx-sysops-test/attachments",
    runtimeCommands: {
      claude: "claude",
      codex: "codex",
      pi: "pi",
      agy: "agy",
    },
    maxConcurrentRuns: 4,
    async requestRestart() {
      restartCalls += 1;
      return options?.restartSupported ?? false;
    },
  };

  const storage = createMemoryStorage();
  host.engine.provideHostService("auth", auth);
  host.engine.provideHostService("storage", storage);
  host.engine.provideHostService("systemRuntime", systemRuntime);

  const authedApp = new Hono<{ Variables: { user?: User } }>();
  authedApp.use("/api/plugins/*", async (c, next) => {
    const raw = c.req.header("authorization")?.replace(/^Bearer\s+/i, "") ?? "";
    const user = userByToken.get(raw);
    if (user) c.set("user", user);
    await next();
  });
  authedApp.route("/api/plugins", host.routers.createDispatcher());

  const plugin = createSystemOpsPlugin({
    execCommand: options?.execCommand,
    fetchImpl: options?.fetchImpl,
    selfUpdateInstaller: options?.selfUpdateInstaller,
    now: options?.now ?? (() => baseNow),
  });
  host.register(plugin);

  const req = (path: string, token?: string, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    if (token) headers.set("Authorization", `Bearer ${token}`);
    if (init?.body && !headers.has("Content-Type")) {
      headers.set("Content-Type", "application/json");
    }
    return Promise.resolve(authedApp.request(path, { ...init, headers }));
  };

  return { host, req, storage, getRestartCalls: () => restartCalls };
}

describe("@agentx/plugin-system-ops (TDD)", () => {
  test("manifest and schemas validate expected defaults and reject invalid values", () => {
    expect(systemOpsManifest.id).toBe(SYSTEM_OPS_PLUGIN_ID);
    expect(systemOpsManifest.permissions).toContain("system:admin");
    expect(systemOpsManifest.contributes?.uiSlots).toContain("settings.sections");

    expect(ToolUpdateSettingsSchema.parse({})).toEqual({
      autoEnabled: false,
      timeOfDay: "04:00",
      timezone: "UTC",
      claudeEnabled: true,
      codexEnabled: true,
      piEnabled: true,
      agyEnabled: true,
    });
    expect(() => ToolUpdateSettingsSchema.parse({ timeOfDay: "25:99" })).toThrow();
    expect(() => ToolUpdateSettingsSchema.parse({ timezone: "Invalid/Zone_XYZ" })).toThrow();

    expect(SelfUpdateSettingsSchema.parse({}).channel).toBe("release");
    expect(() =>
      SelfUpdateSettingsSchema.parse({ proxyUrl: "http://user:pass@127.0.0.1:7890" }),
    ).toThrow();
    expect(() => SelfUpdateSettingsSchema.parse({ proxyUrl: "ftp://127.0.0.1:21" })).toThrow();
  });

  test("enforces 401/404/403/200 RBAC across all routes including secondary-org admins", async () => {
    const { host, req } = createSandbox();
    try {
      const startRes = await host.start();
      expect(startRes.failed).toEqual([]);

      const endpoints: Array<[string, string]> = [
        ["GET", "/api/plugins/system-ops/orgs/org_primary/server-settings"],
        ["PUT", "/api/plugins/system-ops/orgs/org_primary/server-settings"],
        ["POST", "/api/plugins/system-ops/orgs/org_primary/server-settings/restart"],
        ["GET", "/api/plugins/system-ops/orgs/org_primary/tool-updates"],
        ["PUT", "/api/plugins/system-ops/orgs/org_primary/tool-updates/settings"],
        ["POST", "/api/plugins/system-ops/orgs/org_primary/tool-updates/check"],
        ["POST", "/api/plugins/system-ops/orgs/org_primary/tool-updates/update"],
        ["GET", "/api/plugins/system-ops/orgs/org_primary/self-update"],
        ["PUT", "/api/plugins/system-ops/orgs/org_primary/self-update/settings"],
        ["POST", "/api/plugins/system-ops/orgs/org_primary/self-update/check"],
        ["POST", "/api/plugins/system-ops/orgs/org_primary/self-update/update"],
      ];

      for (const [method, path] of endpoints) {
        expect((await req(path, undefined, { method })).status).toBe(401);
        expect((await req(path, "tok_sec_admin", { method })).status).toBe(404);
        expect((await req(path, "tok_member", { method })).status).toBe(403);
      }

      // Secondary org owner is a member of org_secondary, but NOT instance admin -> 403!
      expect(
        (await req("/api/plugins/system-ops/orgs/org_secondary/server-settings", "tok_sec_admin"))
          .status,
      ).toBe(403);
      expect(
        (await req("/api/plugins/system-ops/orgs/org_secondary/tool-updates", "tok_sec_admin"))
          .status,
      ).toBe(403);
      expect(
        (await req("/api/plugins/system-ops/orgs/org_secondary/self-update", "tok_sec_admin"))
          .status,
      ).toBe(403);

      // Instance admin gets 200
      expect(
        (await req("/api/plugins/system-ops/orgs/org_primary/server-settings", "tok_root")).status,
      ).toBe(200);
    } finally {
      await host.close();
    }
  });

  test("server-settings validates port conflicts, PEM payloads, stores secrets safely, and handles restart 200/501", async () => {
    const { host, req, storage, getRestartCalls } = createSandbox({ restartSupported: true });
    try {
      await host.start();

      // Initial defaults
      const initialRes = await req(
        "/api/plugins/system-ops/orgs/org_primary/server-settings",
        "tok_root",
      );
      expect(initialRes.status).toBe(200);
      const initial = (await initialRes.json()) as ServerSettings;
      expect(initial.listenIp).toBe("127.0.0.1");
      expect(initial.listenPort).toBe(3000);
      expect(initial.effectiveHttpAddr).toBe("127.0.0.1:3000");
      expect(initial.restartRequired).toBe(false);
      expect(initial.maxConcurrentRuns).toBe(4);

      // Port conflict -> 400
      const conflictRes = await req(
        "/api/plugins/system-ops/orgs/org_primary/server-settings",
        "tok_root",
        {
          method: "PUT",
          body: JSON.stringify({
            listenIp: "0.0.0.0",
            listenPort: 8443,
            tls: { enabled: true, listenPort: 8443, certFile: "/a.pem", keyFile: "/b.pem" },
          }),
        },
      );
      expect(conflictRes.status).toBe(400);

      // TLS enabled without cert/key -> 400
      const missingCertRes = await req(
        "/api/plugins/system-ops/orgs/org_primary/server-settings",
        "tok_root",
        {
          method: "PUT",
          body: JSON.stringify({
            listenIp: "0.0.0.0",
            listenPort: 8080,
            tls: { enabled: true, listenPort: 8443, certFile: "", keyFile: "" },
          }),
        },
      );
      expect(missingCertRes.status).toBe(400);

      // Invalid PEM -> 400
      const badPemRes = await req(
        "/api/plugins/system-ops/orgs/org_primary/server-settings",
        "tok_root",
        {
          method: "PUT",
          body: JSON.stringify({
            listenIp: "0.0.0.0",
            listenPort: 8080,
            tls: {
              enabled: true,
              listenPort: 8443,
              certFile: "",
              keyFile: "",
              certPem: "not-a-pem",
              keyPem: "-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----",
            },
          }),
        },
      );
      expect(badPemRes.status).toBe(400);

      // Valid PEM save -> never echoes raw keyPem/certPem back!
      const secretKey = "-----BEGIN PRIVATE KEY-----\nSUPER_SECRET_KEY\n-----END PRIVATE KEY-----";
      const publicCert = "-----BEGIN CERTIFICATE-----\nCERT_DATA\n-----END CERTIFICATE-----";
      const saveRes = await req(
        "/api/plugins/system-ops/orgs/org_primary/server-settings",
        "tok_root",
        {
          method: "PUT",
          body: JSON.stringify({
            listenIp: "0.0.0.0",
            listenPort: 8080,
            maxConcurrentRuns: 8,
            runtimeCommands: { claude: "/opt/bin/claude", codex: "codex-custom" },
            tls: {
              enabled: true,
              listenPort: 8443,
              certFile: "",
              keyFile: "",
              certPem: publicCert,
              keyPem: secretKey,
            },
          }),
        },
      );
      expect(saveRes.status).toBe(200);
      const rawText = await saveRes.text();
      expect(rawText).not.toContain("SUPER_SECRET_KEY");
      expect(rawText).not.toContain("CERT_DATA");

      const saved = JSON.parse(rawText) as ServerSettings;
      expect(saved.listenIp).toBe("0.0.0.0");
      expect(saved.listenPort).toBe(8080);
      expect(saved.effectiveHttpAddr).toBe("0.0.0.0:8080");
      expect(saved.effectiveHttpsAddr).toBe("0.0.0.0:8443");
      expect(saved.restartRequired).toBe(true);
      expect(saved.maxConcurrentRuns).toBe(8);
      expect(saved.runtimeCommands.claude).toBe("/opt/bin/claude");
      expect(saved.tls.certConfigured).toBe(true);
      expect(saved.tls.keyConfigured).toBe(true);

      expect(
        storage.getKv<string>(SYSTEM_OPS_PLUGIN_ID, "instance:secrets", "tlsKeyPem"),
      ).toContain("SUPER_SECRET_KEY");

      // Restart returns 200 { restarting: true }
      const restartRes = await req(
        "/api/plugins/system-ops/orgs/org_primary/server-settings/restart",
        "tok_root",
        { method: "POST" },
      );
      expect(restartRes.status).toBe(200);
      expect(await restartRes.json()).toEqual({ restarting: true });
      expect(getRestartCalls()).toBe(1);
    } finally {
      await host.close();
    }

    // Unsupported restart returns 501
    const headless = createSandbox({ restartSupported: false });
    try {
      await headless.host.start();
      const res501 = await headless.req(
        "/api/plugins/system-ops/orgs/org_primary/server-settings/restart",
        "tok_root",
        { method: "POST" },
      );
      expect(res501.status).toBe(501);
    } finally {
      await headless.host.close();
    }
  });

  test("tool-updates checks local vs remote versions, skips update when up-to-date/ahead/unreachable, and updates all runtimes only when newer", async () => {
    const { compareSemver, isNewerVersion } = await import("../src/server/tool-versions.ts");
    expect(compareSemver("2.1.10", "2.1.9")).toBeGreaterThan(0);
    expect(compareSemver("2.0.0", "2.0.0-rc.1")).toBeGreaterThan(0);
    expect(isNewerVersion("2.1.4", "2.1.5")).toBe(true);
    expect(isNewerVersion("2.1.5", "2.1.5")).toBe(false);
    expect(isNewerVersion("2.2.0", "2.1.5")).toBe(false);

    const spawned: Array<{ cmd: string; args: string[] }> = [];
    const localVersions: Record<string, string> = {
      claude: "2.1.4",
      codex: "0.9.1",
      agy: "1.5.31",
    };
    const remoteVersions: Record<string, string | null> = {
      claude: "2.1.5",
      codex: "0.9.1",
      pi: "0.5.0",
      agy: "1.5.30", // older than local 1.5.31!
    };

    const { host, req } = createSandbox({
      execCommand: async (cmd, args) => {
        spawned.push({ cmd, args });
        if (cmd === "pi") {
          return { exitCode: -1, stdout: "", stderr: "", notFound: true, error: "ENOENT" };
        }
        if (args[0] === "--version") {
          return {
            exitCode: 0,
            stdout: `${cmd} ${localVersions[cmd] ?? "0.0.0"}\n`,
            stderr: "",
            notFound: false,
          };
        }
        if (args[0] === "update") {
          const next = remoteVersions[cmd];
          if (next) localVersions[cmd] = next;
          return {
            exitCode: 0,
            stdout: `Successfully updated ${cmd} to ${localVersions[cmd]}\n`,
            stderr: "",
            notFound: false,
          };
        }
        return { exitCode: 1, stdout: "", stderr: "unexpected", notFound: false };
      },
      fetchImpl: async (input) => {
        const url = String(input);
        if (url.includes("claude-code")) {
          if (!remoteVersions.claude) return new Response("err", { status: 503 });
          return Response.json({ version: remoteVersions.claude });
        }
        if (url.includes("codex")) {
          if (!remoteVersions.codex) return new Response("err", { status: 503 });
          return Response.json({ version: remoteVersions.codex });
        }
        if (url.includes("pi-coding-agent")) {
          return Response.json({ version: remoteVersions.pi });
        }
        if (url.includes("manifests/")) {
          if (!remoteVersions.agy) return new Response("err", { status: 503 });
          return Response.json({ version: remoteVersions.agy });
        }
        return new Response("not found", { status: 404 });
      },
    });

    try {
      await host.start();

      // Settings update
      const putRes = await req(
        "/api/plugins/system-ops/orgs/org_primary/tool-updates/settings",
        "tok_root",
        {
          method: "PUT",
          body: JSON.stringify({
            autoEnabled: true,
            timeOfDay: "03:30",
            timezone: "Asia/Shanghai",
            claudeEnabled: true,
            codexEnabled: true,
            piEnabled: false,
            agyEnabled: true,
          }),
        },
      );
      expect(putRes.status).toBe(200);
      const afterPut = (await putRes.json()) as ToolUpdatesOverview;
      expect(afterPut.settings.autoEnabled).toBe(true);
      expect(afterPut.settings.timeOfDay).toBe("03:30");

      // Check all tools: claude has update (2.1.4 -> 2.1.5), codex up_to_date (0.9.1), agy ahead (1.5.31 > 1.5.30), pi unavailable
      const checkRes = await req(
        "/api/plugins/system-ops/orgs/org_primary/tool-updates/check",
        "tok_root",
        { method: "POST", body: JSON.stringify({ tool: "all" }) },
      );
      expect(checkRes.status).toBe(200);
      const checked = (await checkRes.json()) as ToolUpdatesOverview;
      const claude = checked.tools.find((t) => t.tool === "claude");
      const codex = checked.tools.find((t) => t.tool === "codex");
      const agy = checked.tools.find((t) => t.tool === "agy");
      const pi = checked.tools.find((t) => t.tool === "pi");
      expect(claude?.currentVersion).toBe("2.1.4");
      expect(claude?.latestVersion).toBe("2.1.5");
      expect(claude?.updateAvailable).toBe(true);
      expect(claude?.state).toBe("update_available");
      expect(codex?.updateAvailable).toBe(false);
      expect(codex?.state).toBe("up_to_date");
      expect(agy?.updateAvailable).toBe(false);
      expect(agy?.state).toBe("up_to_date");
      expect(pi?.state).toBe("unavailable");
      expect(pi?.lastError).toBeTruthy();

      // Run update for "all": ONLY claude spawns `update`; codex (equal) and agy (local ahead) MUST NOT run `update`!
      spawned.length = 0;
      const updateRes = await req(
        "/api/plugins/system-ops/orgs/org_primary/tool-updates/update",
        "tok_root",
        { method: "POST", body: JSON.stringify({ tool: "all" }) },
      );
      expect(updateRes.status).toBe(200);
      expect(spawned.filter((s) => s.args[0] === "update")).toEqual([
        { cmd: "claude", args: ["update"] },
      ]);
      const updated = (await updateRes.json()) as ToolUpdatesOverview;
      expect(updated.tools.find((t) => t.tool === "claude")?.state).toBe("updated");
      expect(updated.tools.find((t) => t.tool === "claude")?.currentVersion).toBe("2.1.5");
      expect(updated.tools.find((t) => t.tool === "claude")?.lastUpdatedAt).toBeTruthy();
      expect(updated.tools.find((t) => t.tool === "claude")?.runtimeResetPending).toBe(true);
      expect(updated.tools.find((t) => t.tool === "codex")?.state).toBe("up_to_date");
      expect(updated.tools.find((t) => t.tool === "codex")?.runtimeResetPending).toBe(false);
      expect(updated.tools.find((t) => t.tool === "agy")?.state).toBe("up_to_date");
      expect(updated.tools.find((t) => t.tool === "agy")?.runtimeResetPending).toBe(false);

      // Running update a second time MUST NOT spawn `claude update` again now that local === 2.1.5!
      spawned.length = 0;
      const secondRes = await req(
        "/api/plugins/system-ops/orgs/org_primary/tool-updates/update",
        "tok_root",
        { method: "POST", body: JSON.stringify({ tool: "claude" }) },
      );
      expect(secondRes.status).toBe(200);
      expect(spawned.filter((s) => s.args[0] === "update")).toEqual([]);
      const second = (await secondRes.json()) as ToolUpdatesOverview;
      expect(second.tools.find((t) => t.tool === "claude")?.state).toBe("up_to_date");
      expect(second.tools.find((t) => t.tool === "claude")?.runtimeResetPending).toBe(false);

      // When codex has a newer remote version, codex update runs and updates cleanly
      remoteVersions.codex = "0.10.0";
      spawned.length = 0;
      const codexUpdateRes = await req(
        "/api/plugins/system-ops/orgs/org_primary/tool-updates/update",
        "tok_root",
        { method: "POST", body: JSON.stringify({ tool: "codex" }) },
      );
      expect(codexUpdateRes.status).toBe(200);
      expect(spawned.filter((s) => s.args[0] === "update")).toEqual([
        { cmd: "codex", args: ["update"] },
      ]);
      const codexUpdated = (await codexUpdateRes.json()) as ToolUpdatesOverview;
      expect(codexUpdated.tools.find((t) => t.tool === "codex")?.state).toBe("updated");
      expect(codexUpdated.tools.find((t) => t.tool === "codex")?.currentVersion).toBe("0.10.0");
      expect(codexUpdated.tools.find((t) => t.tool === "codex")?.runtimeResetPending).toBe(true);

      // When registry is unreachable, update MUST refuse to blindly run `<cmd> update`!
      remoteVersions.claude = null;
      spawned.length = 0;
      const offlineRes = await req(
        "/api/plugins/system-ops/orgs/org_primary/tool-updates/update",
        "tok_root",
        { method: "POST", body: JSON.stringify({ tool: "claude" }) },
      );
      expect(offlineRes.status).toBe(200);
      expect(spawned.filter((s) => s.args[0] === "update")).toEqual([]);
      const offline = (await offlineRes.json()) as ToolUpdatesOverview;
      expect(offline.tools.find((t) => t.tool === "claude")?.state).toBe("error");
      expect(offline.tools.find((t) => t.tool === "claude")?.runtimeResetPending).toBe(false);
    } finally {
      await host.close();
    }
  });

  test("default Bun.spawn runner handles missing binary without hanging and aborts cleanly on plugin stop (LIFO)", async () => {
    const { host, req } = createSandbox();
    try {
      await host.start();

      // Point claude command to a nonexistent binary so real Bun.spawn runs
      await req("/api/plugins/system-ops/orgs/org_primary/server-settings", "tok_root", {
        method: "PUT",
        body: JSON.stringify({
          listenIp: "127.0.0.1",
          listenPort: 3000,
          runtimeCommands: {
            claude: "__nonexistent_agentx_binary_check__",
            codex: "__nonexistent_agentx_binary_check__",
            pi: "__nonexistent_agentx_binary_check__",
            agy: "__nonexistent_agentx_binary_check__",
          },
          tls: { enabled: false, listenPort: 8443, certFile: "", keyFile: "" },
        }),
      });

      const checkRes = await req(
        "/api/plugins/system-ops/orgs/org_primary/tool-updates/check",
        "tok_root",
        { method: "POST", body: JSON.stringify({ tool: "claude" }) },
      );
      expect(checkRes.status).toBe(200);
      const overview = (await checkRes.json()) as ToolUpdatesOverview;
      expect(overview.tools.find((t) => t.tool === "claude")?.state).toBe("unavailable");

      // Stop plugin -> LIFO cleanup removes HTTP routes
      await host.engine.stopPlugin(SYSTEM_OPS_PLUGIN_ID);
      expect(
        (await req("/api/plugins/system-ops/orgs/org_primary/server-settings", "tok_root")).status,
      ).toBe(404);
    } finally {
      await host.close();
    }
  });

  test("dev binaries follow the moving tag until the admin saves a channel", async () => {
    let latest = "2.0.1-dev.10+gba9876543210";
    const urls: string[] = [];
    const { host, req } = createSandbox({
      version: "2.0.1-dev.9+g0123456789ab",
      fetchImpl: async (input) => {
        urls.push(String(input));
        return Response.json(
          String(input).endsWith("/latest")
            ? { tag_name: "v2.0.1" }
            : { tag_name: "dev", name: latest, prerelease: true },
        );
      },
    });
    const path = "/api/plugins/system-ops/orgs/org_primary/self-update";
    const check = async () =>
      (await (
        await req(`${path}/check`, "tok_root", { method: "POST" })
      ).json()) as SelfUpdateOverview;
    try {
      await host.start();
      const available = await check();
      expect(available.settings).toMatchObject({ channel: "dev", autoEnabled: false });
      expect(available.status).toMatchObject({ latestVersion: latest, updateAvailable: true });
      expect(urls[0]).toEndWith("/releases/tags/dev");
      latest = "2.0.1-dev.8+g1234567890ab";
      expect((await check()).status.updateAvailable).toBe(false);
      const saved = await req(`${path}/settings`, "tok_root", {
        method: "PUT",
        body: JSON.stringify({ channel: "release" }),
      });
      expect(saved.status).toBe(200);
      const stable = await check();
      expect(stable.status).toMatchObject({
        channel: "release",
        latestVersion: "v2.0.1",
        updateAvailable: true,
      });
      expect(urls.at(-1)).toEndWith("/releases/latest");
    } finally {
      await host.close();
    }
  });

  test("self-update saves proxy settings and reports unsupported installs", async () => {
    const { host, req } = createSandbox({
      fetchImpl: async () => Response.json({ tag_name: "dev", name: "v2.1.0", prerelease: true }),
    });

    try {
      await host.start();

      const putRes = await req(
        "/api/plugins/system-ops/orgs/org_primary/self-update/settings",
        "tok_root",
        {
          method: "PUT",
          body: JSON.stringify({
            proxyUrl: "http://127.0.0.1:7890",
            proxyCaFile: "/etc/ssl/custom-ca.pem",
            autoEnabled: true,
            timeOfDay: "05:15",
            timezone: "UTC",
            channel: "dev",
          }),
        },
      );
      expect(putRes.status).toBe(200);
      const saved = (await putRes.json()) as SelfUpdateOverview;
      expect(saved.settings.channel).toBe("dev");
      expect(saved.settings.proxyUrl).toBe("http://127.0.0.1:7890");

      const checkRes = await req(
        "/api/plugins/system-ops/orgs/org_primary/self-update/check",
        "tok_root",
        { method: "POST" },
      );
      expect(checkRes.status).toBe(200);
      const checked = (await checkRes.json()) as SelfUpdateOverview;
      expect(checked.status.currentVersion).toBe("2.0.0");
      expect(checked.status.latestVersion).toBe("v2.1.0");
      expect(checked.status.updateAvailable).toBe(true);
      expect(checked.status.state).toBe("update_available");

      // Without selfUpdateInstaller, runSelfUpdate reports "unsupported" and restartRequired=false
      const unsupportedRes = await req(
        "/api/plugins/system-ops/orgs/org_primary/self-update/update",
        "tok_root",
        { method: "POST" },
      );
      expect(unsupportedRes.status).toBe(200);
      const unsupported = (await unsupportedRes.json()) as SelfUpdateOverview;
      expect(unsupported.status.state).toBe("unsupported");
      expect(unsupported.status.restartRequired).toBe(false);
    } finally {
      await host.close();
    }

    // With selfUpdateInstaller, concurrent runSelfUpdate calls coalesce via in-flight lock and set updated + restartRequired=true
    // Also test dev-channel release + up_to_date runSelfUpdate
    let installerCalls = 0;
    let returnSameVersion = false;
    const withInstaller = createSandbox({
      fetchImpl: async () =>
        new Response(
          JSON.stringify(
            returnSameVersion
              ? { tag_name: "dev", name: "v2.0.0", prerelease: true }
              : { tag_name: "v2.1.0" },
          ),
          {
            status: 200,
            headers: { "Content-Type": "application/json" },
          },
        ),
      selfUpdateInstaller: async () => {
        installerCalls += 1;
        await Bun.sleep(25);
        return { updated: true, version: "v2.1.0" };
      },
    });
    try {
      await withInstaller.host.start();
      const [r1, r2] = await Promise.all([
        withInstaller.req(
          "/api/plugins/system-ops/orgs/org_primary/self-update/update",
          "tok_root",
          {
            method: "POST",
          },
        ),
        withInstaller.req(
          "/api/plugins/system-ops/orgs/org_primary/self-update/update",
          "tok_root",
          {
            method: "POST",
          },
        ),
      ]);
      expect(r1.status).toBe(200);
      expect(r2.status).toBe(200);
      expect(installerCalls).toBe(1);
      const updated = (await r1.json()) as SelfUpdateOverview;
      expect(updated.status.state).toBe("updated");
      expect(updated.status.lastUpdatedAt).toBeTruthy();
      expect(updated.status.restartRequired).toBe(true);

      // Switch to dev channel at current version -> runSelfUpdate reports up_to_date without calling installer
      returnSameVersion = true;
      await withInstaller.req(
        "/api/plugins/system-ops/orgs/org_primary/self-update/settings",
        "tok_root",
        {
          method: "PUT",
          body: JSON.stringify({ channel: "dev", timeOfDay: "04:00", timezone: "UTC" }),
        },
      );
      await withInstaller.req(
        "/api/plugins/system-ops/orgs/org_primary/self-update/check",
        "tok_root",
        { method: "POST" },
      );
      const alreadyRes = await withInstaller.req(
        "/api/plugins/system-ops/orgs/org_primary/self-update/update",
        "tok_root",
        { method: "POST" },
      );
      expect(alreadyRes.status).toBe(200);
      const already = (await alreadyRes.json()) as SelfUpdateOverview;
      expect(already.status.state).toBe("up_to_date");
      expect(already.status.restartRequired).toBe(false);
      expect(installerCalls).toBe(1);
    } finally {
      await withInstaller.host.close();
    }
  });

  test("covers defaultExecCommand stdout/abort, malformed JSON 400, and update error paths", async () => {
    const { defaultExecCommand } = await import("../src/server/index.ts");

    // Successful real command via Bun.spawn
    const ok = await defaultExecCommand("sh", ["-c", "echo 'cli 3.4.5'"], {});
    expect(ok.exitCode).toBe(0);
    expect(ok.stdout).toContain("3.4.5");

    // Pre-aborted signal returns Aborted immediately
    const preAborted = new AbortController();
    preAborted.abort();
    const abortedRes = await defaultExecCommand("sh", ["-c", "echo hi"], {
      signal: preAborted.signal,
    });
    expect(abortedRes.exitCode).toBe(-1);
    expect(abortedRes.error).toBe("Aborted");

    // Active abort terminates slow command promptly
    const activeAbort = new AbortController();
    setTimeout(() => activeAbort.abort(), 30);
    const killed = await defaultExecCommand("sh", ["-c", "exec sleep 5"], {
      signal: activeAbort.signal,
    });
    expect(killed.exitCode).not.toBe(0);

    // Also test defaultExecCommand with default now() / fetchImpl / execCommand in createSystemOpsPlugin
    // plus concurrent runToolUpdates coalescing and "Already up to date" status
    let claudeUpdateCalls = 0;
    const defaultNowHost = createTestHost();
    const defaultNowAuth: AuthServiceContract = {
      isOrgMember: () => true,
      isInstanceAdmin: () => true,
      listOrganizationsForUser: () => [
        { id: "org_p", name: "P", role: "owner", createdAt: 1, updatedAt: 1 },
      ],
    };
    defaultNowHost.engine.provideHostService("auth", defaultNowAuth);
    defaultNowHost.engine.provideHostService("storage", createMemoryStorage());
    defaultNowHost.engine.provideHostService("systemRuntime", {
      version: "2.0.0",
      buildVersion: "2.0.0",
      dataDir: "/tmp/t",
      attachmentsDir: "/tmp/t/a",
      runtimeCommands: { claude: "claude", codex: "codex", pi: "pi", agy: "agy" },
      maxConcurrentRuns: 4,
      async requestRestart() {
        return false;
      },
    });
    const defaultApp = new Hono<{ Variables: { user?: User } }>();
    defaultApp.use("/api/plugins/*", async (c, next) => {
      c.set("user", {
        id: "u1",
        username: "u1",
        displayName: "U1",
        createdAt: 1,
        updatedAt: 1,
      });
      await next();
    });
    defaultApp.route("/api/plugins", defaultNowHost.routers.createDispatcher());
    defaultNowHost.register(
      createSystemOpsPlugin({
        execCommand: async (_cmd, args) => {
          if (args[0] === "update") {
            claudeUpdateCalls += 1;
            await Bun.sleep(25);
            return {
              exitCode: 0,
              stdout: "Update finished without changing binary (1.2.3)",
              stderr: "",
              notFound: false,
            };
          }
          return { exitCode: 0, stdout: "1.2.3", stderr: "", notFound: false };
        },
        fetchImpl: async (input) => {
          const url = String(input);
          if (url.includes("claude-code")) return Response.json({ version: "1.2.4" });
          return Response.json({ tag_name: "v2.0.0" });
        },
      }),
    );
    await defaultNowHost.start();
    const resCheck = await defaultApp.request(
      "/api/plugins/system-ops/orgs/org_p/tool-updates/check",
      { method: "POST", body: JSON.stringify({ tool: "claude" }) },
    );
    expect(resCheck.status).toBe(200);
    const [tu1, tu2] = await Promise.all([
      defaultApp.request("/api/plugins/system-ops/orgs/org_p/tool-updates/update", {
        method: "POST",
        body: JSON.stringify({ tool: "claude" }),
      }),
      defaultApp.request("/api/plugins/system-ops/orgs/org_p/tool-updates/update", {
        method: "POST",
        body: JSON.stringify({ tool: "claude" }),
      }),
    ]);
    expect(tu1.status).toBe(200);
    expect(tu2.status).toBe(200);
    expect(claudeUpdateCalls).toBe(1);
    const tuBody = (await tu1.json()) as ToolUpdatesOverview;
    expect(tuBody.tools.find((t) => t.tool === "claude")?.state).toBe("update_available");
    expect(tuBody.tools.find((t) => t.tool === "claude")?.message).toContain("still 1.2.3");
    expect(tuBody.tools.find((t) => t.tool === "claude")?.runtimeResetPending).toBe(false);
    await defaultNowHost.close();

    // Self-update HTTP error & network throw paths + tool-update non-zero exit + malformed JSON
    let failMode: "http500" | "throw" | "same" = "http500";
    const { host, req } = createSandbox({
      execCommand: async () => ({
        exitCode: 1,
        stdout: "",
        stderr: "boom error",
        notFound: false,
      }),
      fetchImpl: async () => {
        if (failMode === "throw") throw new Error("offline network");
        if (failMode === "http500") return new Response("bad", { status: 500 });
        return Response.json({ tag_name: "v2.0.0", draft: false });
      },
    });

    try {
      await host.start();

      // Malformed JSON and empty body -> 400
      expect(
        (
          await req("/api/plugins/system-ops/orgs/org_primary/server-settings", "tok_root", {
            method: "PUT",
            body: "{not-json",
          })
        ).status,
      ).toBe(400);
      expect(
        (
          await req("/api/plugins/system-ops/orgs/org_primary/server-settings", "tok_root", {
            method: "PUT",
            body: "   ",
          })
        ).status,
      ).toBe(400);

      // Invalid tool target / settings -> 400
      expect(
        (
          await req("/api/plugins/system-ops/orgs/org_primary/tool-updates/check", "tok_root", {
            method: "POST",
            body: JSON.stringify({ tool: "invalid_tool" }),
          })
        ).status,
      ).toBe(400);
      expect(
        (
          await req("/api/plugins/system-ops/orgs/org_primary/tool-updates/settings", "tok_root", {
            method: "PUT",
            body: JSON.stringify({ timeOfDay: "99:99" }),
          })
        ).status,
      ).toBe(400);
      expect(
        (
          await req("/api/plugins/system-ops/orgs/org_primary/self-update/settings", "tok_root", {
            method: "PUT",
            body: JSON.stringify({ proxyUrl: "bad-url" }),
          })
        ).status,
      ).toBe(400);

      // Non-zero exit on tool check and update -> state: "error"
      const badCheck = (await (
        await req("/api/plugins/system-ops/orgs/org_primary/tool-updates/check", "tok_root", {
          method: "POST",
          body: JSON.stringify({ tool: "claude" }),
        })
      ).json()) as ToolUpdatesOverview;
      expect(badCheck.tools.find((t) => t.tool === "claude")?.state).toBe("error");

      const badUpdate = (await (
        await req("/api/plugins/system-ops/orgs/org_primary/tool-updates/update", "tok_root", {
          method: "POST",
          body: JSON.stringify({ tool: "claude" }),
        })
      ).json()) as ToolUpdatesOverview;
      expect(badUpdate.tools.find((t) => t.tool === "claude")?.state).toBe("error");

      // Self-update HTTP 500 + network error + up_to_date
      const httpErr = (await (
        await req("/api/plugins/system-ops/orgs/org_primary/self-update/check", "tok_root", {
          method: "POST",
        })
      ).json()) as SelfUpdateOverview;
      expect(httpErr.status.state).toBe("error");
      expect(httpErr.status.lastError).toContain("500");

      // runSelfUpdate stops cleanly if check failed
      const abortedSelfUpdate = (await (
        await req("/api/plugins/system-ops/orgs/org_primary/self-update/update", "tok_root", {
          method: "POST",
        })
      ).json()) as SelfUpdateOverview;
      expect(abortedSelfUpdate.status.state).toBe("error");

      failMode = "throw";
      const netErr = (await (
        await req("/api/plugins/system-ops/orgs/org_primary/self-update/check", "tok_root", {
          method: "POST",
        })
      ).json()) as SelfUpdateOverview;
      expect(netErr.status.lastError).toContain("offline network");

      failMode = "same";
      const upToDate = (await (
        await req("/api/plugins/system-ops/orgs/org_primary/self-update/check", "tok_root", {
          method: "POST",
        })
      ).json()) as SelfUpdateOverview;
      expect(upToDate.status.state).toBe("up_to_date");
      expect(upToDate.status.updateAvailable).toBe(false);
    } finally {
      await host.close();
    }
  });

  test("D-41 regressions: startupBind restartRequired/addrOverride, activeRunCount+resetIdle+npm fallback, dev channel tag_name==='dev', proxy wiring, and GitHub SHA-256 self-update installer", async () => {
    const { createHash } = await import("node:crypto");
    const { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = await import(
      "node:fs"
    );
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { createGitHubSelfUpdateInstaller, nextDailyRunMs } = await import(
      "../src/server/index.ts"
    );

    expect(systemOpsManifest.inject?.optional).toEqual(["orchestrator", "runtimes"]);

    // 1. startupBind comparison + addrOverride reporting
    const bindHost = createTestHost();
    const rootAuth: AuthServiceContract = {
      isOrgMember: () => true,
      isInstanceAdmin: () => true,
      listOrganizationsForUser: () => [
        { id: "org_p", name: "P", role: "owner", createdAt: 1, updatedAt: 1 },
      ],
    };
    bindHost.engine.provideHostService("auth", rootAuth);
    bindHost.engine.provideHostService("storage", createMemoryStorage());
    bindHost.engine.provideHostService("systemRuntime", {
      version: "2.0.0",
      buildVersion: "2.0.0",
      dataDir: "/tmp/t",
      attachmentsDir: "/tmp/t/a",
      runtimeCommands: { claude: "claude", codex: "codex", pi: "pi", agy: "agy" },
      maxConcurrentRuns: 4,
      startupBind: {
        listenIp: "127.0.0.1",
        listenPort: 4000,
        tlsEnabled: false,
        addrOverride: "0.0.0.0:9090",
      },
      async requestRestart() {
        return false;
      },
    });
    let activeRuns = 2;
    const resetCalls: string[] = [];
    bindHost.engine.provideHostService("orchestrator", {
      sendMessage: async () => {
        throw new Error("unused");
      },
      waitForIdle: async () => true,
      getActiveRunCount: () => activeRuns,
    });
    bindHost.engine.provideHostService("runtimes", {
      register: () => () => {},
      get: () => undefined,
      list: () => [],
      resetIdle: async (kind) => {
        resetCalls.push(kind);
      },
    });

    const bindApp = new Hono<{ Variables: { user?: User } }>();
    bindApp.use("/api/plugins/*", async (c, next) => {
      c.set("user", { id: "u1", username: "u1", displayName: "U1", createdAt: 1, updatedAt: 1 });
      await next();
    });
    bindApp.route("/api/plugins", bindHost.routers.createDispatcher());

    let localClaude = "2.0.0";
    let fetchSeenInit: Record<string, unknown> | undefined;
    bindHost.register(
      createSystemOpsPlugin({
        execCommand: async (cmd, args) => {
          if (cmd === "npm" && args[0] === "view") {
            return { exitCode: 0, stdout: "2.1.0\n", stderr: "", notFound: false };
          }
          if (args[0] === "--version") {
            return { exitCode: 0, stdout: `${cmd} ${localClaude}\n`, stderr: "", notFound: false };
          }
          if (args[0] === "update") {
            localClaude = "2.1.0";
            return { exitCode: 0, stdout: "ok", stderr: "", notFound: false };
          }
          return { exitCode: 1, stdout: "", stderr: "", notFound: false };
        },
        fetchImpl: async (input, init) => {
          const url = String(input);
          fetchSeenInit = init as Record<string, unknown> | undefined;
          if (url.endsWith("/releases/tags/dev")) {
            return Response.json({
              tag_name: "dev",
              name: "v2.5.0",
              draft: false,
              prerelease: true,
              target_commitish: "abcdef1234567890",
            });
          }
          return new Response("registry down", { status: 503 });
        },
      }),
    );

    const tmp = mkdtempSync(join(tmpdir(), "agentx-sysops-d41-"));
    try {
      await bindHost.start();

      // addrOverride reported, restartRequired=false initially
      const initSettings = (await (
        await bindApp.request("/api/plugins/system-ops/orgs/org_p/server-settings")
      ).json()) as ServerSettings & { addrOverrideActive?: boolean; addrOverrideValue?: string };
      expect(initSettings.listenPort).toBe(4000);
      expect(initSettings.addrOverrideActive).toBe(true);
      expect(initSettings.addrOverrideValue).toBe("0.0.0.0:9090");
      expect(initSettings.effectiveHttpAddr).toBe("0.0.0.0:9090");
      expect(initSettings.restartRequired).toBe(false);

      // Change listenPort -> restartRequired=true; revert back to 4000 -> restartRequired=false!
      const changed = (await (
        await bindApp.request("/api/plugins/system-ops/orgs/org_p/server-settings", {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            listenIp: "127.0.0.1",
            listenPort: 4111,
            tls: { enabled: false, listenPort: 8443, certFile: "", keyFile: "" },
          }),
        })
      ).json()) as ServerSettings;
      expect(changed.restartRequired).toBe(true);

      const reverted = (await (
        await bindApp.request("/api/plugins/system-ops/orgs/org_p/server-settings", {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            listenIp: "127.0.0.1",
            listenPort: 4000,
            tls: { enabled: false, listenPort: 8443, certFile: "", keyFile: "" },
          }),
        })
      ).json()) as ServerSettings;
      expect(reverted.restartRequired).toBe(false);

      // 2. npm view fallback when registry HTTP returns 503 + activeRunCount > 0 keeps runtimeResetPending=true
      const updActive = (await (
        await bindApp.request("/api/plugins/system-ops/orgs/org_p/tool-updates/update", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ tool: "claude" }),
        })
      ).json()) as ToolUpdatesOverview;
      const claudeActive = updActive.tools.find((t) => t.tool === "claude");
      expect(claudeActive?.state).toBe("updated");
      expect(claudeActive?.activeRunCount).toBe(2);
      expect(claudeActive?.runtimeResetPending).toBe(true);
      expect(resetCalls).toEqual([]);

      // When activeRunCount === 0, resetIdle("claude") IS invoked and runtimeResetPending=false
      activeRuns = 0;
      localClaude = "2.0.0";
      const updIdle = (await (
        await bindApp.request("/api/plugins/system-ops/orgs/org_p/tool-updates/update", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ tool: "claude" }),
        })
      ).json()) as ToolUpdatesOverview;
      const claudeIdle = updIdle.tools.find((t) => t.tool === "claude");
      expect(claudeIdle?.state).toBe("updated");
      expect(claudeIdle?.runtimeResetPending).toBe(false);
      expect(resetCalls).toEqual(["claude"]);

      // 3. Self-update uses the dev release title and wires proxyUrl + proxyCaFile
      const caPath = join(tmp, "proxy-ca.pem");
      writeFileSync(caPath, "-----BEGIN CERTIFICATE-----\nPROXYCA\n-----END CERTIFICATE-----\n");
      await bindApp.request("/api/plugins/system-ops/orgs/org_p/self-update/settings", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          channel: "dev",
          proxyUrl: "http://127.0.0.1:8888",
          proxyCaFile: caPath,
          autoEnabled: true,
          timeOfDay: "04:00",
          timezone: "UTC",
        }),
      });
      const devCheck = (await (
        await bindApp.request("/api/plugins/system-ops/orgs/org_p/self-update/check", {
          method: "POST",
        })
      ).json()) as SelfUpdateOverview;
      expect(devCheck.status.latestVersion).toBe("v2.5.0");
      expect(devCheck.status.updateAvailable).toBe(true);
      expect((fetchSeenInit as { proxy?: string } | undefined)?.proxy).toBe(
        "http://127.0.0.1:8888",
      );
      expect(
        ((fetchSeenInit as { tls?: { ca?: string } } | undefined)?.tls?.ca ?? "").includes(
          "PROXYCA",
        ),
      ).toBe(true);

      // 4. Cron nextDailyRunMs calculation
      const baseMs = Date.UTC(2026, 5, 1, 3, 30, 0);
      expect(nextDailyRunMs("04:00", "UTC", baseMs)).toBe(Date.UTC(2026, 5, 1, 4, 0, 0));
      expect(nextDailyRunMs("03:00", "UTC", baseMs)).toBe(Date.UTC(2026, 5, 2, 3, 0, 0));

      // 5. GitHub release self-update installer: SHA-256 verification + archive extract + atomic binary replace
      const srcDir = join(tmp, "src");
      const binDir = join(tmp, "bin");
      mkdirSync(srcDir, { recursive: true });
      mkdirSync(binDir, { recursive: true });
      const newBin = join(srcDir, "agentx");
      writeFileSync(newBin, "#!/bin/sh\necho new-agentx-2.1.0\n");
      chmodSync(newBin, 0o755);

      const archiveName = "agentx-linux-amd64.tar.gz";
      const archivePath = join(tmp, archiveName);
      Bun.spawnSync(["tar", "-czf", archivePath, "-C", srcDir, "agentx"]);
      const archiveBytes = readFileSync(archivePath);
      const sha256 = createHash("sha256").update(archiveBytes).digest("hex");

      const currentExe = join(binDir, "agentx");
      writeFileSync(currentExe, "#!/bin/sh\necho old-agentx-2.0.0\n");
      chmodSync(currentExe, 0o755);

      let badChecksumMode = true;
      let updatedHookCalls = 0;
      const installer = createGitHubSelfUpdateInstaller({
        platform: "linux",
        arch: "x64",
        executablePath: () => currentExe,
        onUpdated: () => {
          updatedHookCalls += 1;
        },
        fetchImpl: async (input) => {
          const u = String(input);
          if (u.includes("/releases/tags/")) {
            return Response.json({
              tag_name: "v2.1.0",
              assets: [
                { name: archiveName, browser_download_url: "https://dl.example/archive.tar.gz" },
                { name: "SHA256SUMS", browser_download_url: "https://dl.example/SHA256SUMS" },
              ],
            });
          }
          if (u.includes("archive.tar.gz")) {
            return new Response(archiveBytes, { status: 200 });
          }
          if (u.includes("SHA256SUMS")) {
            const sum = badChecksumMode ? "0".repeat(64) : sha256;
            return new Response(`${sum}  ${archiveName}\n`, { status: 200 });
          }
          return new Response("not found", { status: 404 });
        },
      });

      // Checksum mismatch MUST fail without replacing currentExe
      await expect(
        installer({
          targetVersion: "v2.1.0",
          channel: "release",
          signal: new AbortController().signal,
        }),
      ).rejects.toThrow(/checksum mismatch/i);
      expect(readFileSync(currentExe, "utf8")).toContain("old-agentx-2.0.0");
      expect(updatedHookCalls).toBe(0);

      // Valid checksum extracts & atomically replaces binary and calls onUpdated
      badChecksumMode = false;
      const installRes = await installer({
        targetVersion: "v2.1.0",
        channel: "release",
        signal: new AbortController().signal,
      });
      expect(installRes.updated).toBe(true);
      expect(readFileSync(currentExe, "utf8")).toContain("new-agentx-2.1.0");
      expect(updatedHookCalls).toBe(1);
    } finally {
      await bindHost.close();
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("SelfUpdateManager.run() always re-checks latest release and converts installer errors to error status", async () => {
    let remoteTag = "v2.0.0";
    let shouldFailInstall = false;
    const installedTargets: string[] = [];

    const sb = createSandbox({
      fetchImpl: async () =>
        new Response(JSON.stringify({ tag_name: remoteTag }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      selfUpdateInstaller: async (opts) => {
        if (shouldFailInstall) {
          throw new Error("SHA-256 checksum mismatch");
        }
        installedTargets.push(opts.targetVersion);
        return { updated: true, version: opts.targetVersion };
      },
    });

    try {
      await sb.host.start();

      // First check caches latestVersion = v2.0.0 (up_to_date)
      const firstCheck = await sb.req(
        "/api/plugins/system-ops/orgs/org_primary/self-update/check",
        "tok_root",
        { method: "POST" },
      );
      expect(firstCheck.status).toBe(200);
      expect(((await firstCheck.json()) as SelfUpdateOverview).status.state).toBe("up_to_date");

      // Remote publishes v2.2.0; runSelfUpdate without calling check() first MUST re-check & install
      remoteTag = "v2.2.0";
      const autoInstallRes = await sb.req(
        "/api/plugins/system-ops/orgs/org_primary/self-update/update",
        "tok_root",
        { method: "POST" },
      );
      expect(autoInstallRes.status).toBe(200);
      const autoInstallBody = (await autoInstallRes.json()) as SelfUpdateOverview;
      expect(autoInstallBody.status.state).toBe("updated");
      expect(autoInstallBody.status.restartRequired).toBe(true);
      expect(installedTargets).toEqual(["v2.2.0"]);

      // Installer failure sets state="error", restartRequired=false, lastError without throwing HTTP 500
      remoteTag = "v2.3.0";
      shouldFailInstall = true;
      const errRes = await sb.req(
        "/api/plugins/system-ops/orgs/org_primary/self-update/update",
        "tok_root",
        { method: "POST" },
      );
      expect(errRes.status).toBe(200);
      const errBody = (await errRes.json()) as SelfUpdateOverview;
      expect(errBody.status.state).toBe("error");
      expect(errBody.status.restartRequired).toBe(false);
      expect(errBody.status.lastError).toContain("SHA-256 checksum mismatch");
    } finally {
      await sb.host.close();
    }
  });
});
