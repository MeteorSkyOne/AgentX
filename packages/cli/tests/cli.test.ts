import { Database } from "bun:sqlite";
import { describe, expect, spyOn, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createKernel } from "@agentx/kernel";
import { registerExampleNotesWebPlugin } from "@agentx/plugin-example-notes/web";
import { createApiClient, useSlotStore } from "@agentx/web-core";
import { version as packageVersion } from "../package.json";
import {
  assembleAgentX,
  RESTART_EXIT_CODE,
  resolveAgentXBuildVersion,
  runCli,
} from "../src/cli.ts";
import { loadSystemOpsBootConfig } from "../src/cli-settings.ts";
import { runDevCommand } from "../src/dev-cmd.ts";
import { createStaticWebHandler } from "../src/web-assets.ts";

describe("@agentx/cli (TDD)", () => {
  test("assembles kernel with all builtin plugins (fake, claude, codex, pi, agy, example-notes) end-to-end", async () => {
    const kernel = await assembleAgentX({ dbPath: ":memory:", setupToken: "cli-tok" });
    try {
      const startRes = await kernel.start();
      expect(startRes.failed).toEqual([]);

      const setup = await kernel.auth.setupAdmin({
        setupToken: "cli-tok",
        username: "admin",
        displayName: "Admin",
        password: "password123",
      });

      const rtRes = await kernel.httpApp.request("/api/core/runtimes", {
        headers: { authorization: `Bearer ${setup.token}` },
      });
      const runtimes = (await rtRes.json()) as Array<{ kind: string }>;
      expect(runtimes.map((r) => r.kind).sort()).toEqual(["agy", "claude", "codex", "fake", "pi"]);

      // Verify builtin example-notes plugin is live over dynamic plugin router
      const notesRes = await kernel.httpApp.request("/api/plugins/example-notes/notes", {
        headers: { authorization: `Bearer ${setup.token}` },
      });
      expect(notesRes.status).toBe(200);
      expect(await notesRes.json()).toEqual({ notes: [] });

      // Verify builtin system-ops plugin is live with Kernel systemRuntime + instance admin auth
      const sysOpsRes = await kernel.httpApp.request(
        `/api/plugins/system-ops/orgs/${setup.org.id}/server-settings`,
        { headers: { authorization: `Bearer ${setup.token}` } },
      );
      expect(sysOpsRes.status).toBe(200);
      const sysOpsBody = (await sysOpsRes.json()) as {
        organizationId: string;
        listenPort: number;
      };
      expect(sysOpsBody.organizationId).toBe(setup.org.id);
      expect(sysOpsBody.listenPort).toBe(3000);

      const healthRes = await kernel.httpApp.request("/healthz");
      const healthBody = (await healthRes.json()) as { version: string; buildVersion: string };
      expect(healthBody.version).toBe(packageVersion);
      expect(healthBody.buildVersion).toBe(resolveAgentXBuildVersion());
    } finally {
      await kernel.shutdown();
    }
  });

  test("only authorized update requests opt out of the socket idle timer", async () => {
    const kernel = await assembleAgentX({ dbPath: ":memory:", setupToken: "update-test" });
    try {
      await kernel.start();
      const { token, org } = await kernel.auth.setupAdmin({
        username: "admin",
        displayName: "Admin",
        password: "test-password",
        setupToken: "update-test",
      });
      const server = kernel.listen(0);
      const url = `http://127.0.0.1:${server.port}/api/plugins/system-ops/orgs/${org.id}/self-update`;
      const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
      const timeout = spyOn(server, "timeout");
      try {
        expect((await fetch(`${url}/update`, { method: "POST" })).status).toBe(401);
        const settings = await fetch(`${url}/settings`, {
          method: "PUT",
          headers,
          body: JSON.stringify({ proxyCaFile: join(tmpdir(), crypto.randomUUID(), "missing.pem") }),
        });
        expect(settings.status).toBe(200);
        expect(timeout).not.toHaveBeenCalled();
        for (const action of ["check", "update"]) {
          const res = await fetch(`${url}/${action}`, { method: "POST", headers });
          expect((await res.json()).status.lastError).toContain("Proxy CA file not found");
          expect(timeout).toHaveBeenLastCalledWith(expect.any(Request), 0);
          timeout.mockClear();
        }
      } finally {
        timeout.mockRestore();
      }
    } finally {
      await kernel.shutdown();
    }
  });

  test("applies saved system-ops runtime/TLS config on boot and exits with RESTART_EXIT_CODE on restart", async () => {
    const dir = join(tmpdir(), `cli-sysops-boot-${Date.now()}`);
    mkdirSync(dir, { recursive: true });
    const dbPath = join(dir, "agentx.db");
    const certPath = join(dir, "cert.pem");
    const keyPath = join(dir, "key.pem");
    writeFileSync(certPath, "-----BEGIN CERTIFICATE-----\nCERT\n-----END CERTIFICATE-----\n");
    writeFileSync(keyPath, "-----BEGIN PRIVATE KEY-----\nKEY\n-----END PRIVATE KEY-----\n");

    try {
      // Seed DB with saved system-ops serverSettings
      const seeded = await assembleAgentX({ dbPath, dataDir: dir, setupToken: "seed-tok" });
      await seeded.start();
      const setup = await seeded.auth.setupAdmin({
        setupToken: "seed-tok",
        username: "admin",
        displayName: "Admin",
        password: "password123",
      });
      const putRes = await seeded.httpApp.request(
        `/api/plugins/system-ops/orgs/${setup.org.id}/server-settings`,
        {
          method: "PUT",
          headers: {
            authorization: `Bearer ${setup.token}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            listenIp: "127.0.0.1",
            listenPort: 3123,
            maxConcurrentRuns: 7,
            runtimeCommands: { claude: "/opt/claude" },
            tls: { enabled: true, listenPort: 8443, certFile: certPath, keyFile: keyPath },
          }),
        },
      );
      expect(putRes.status).toBe(200);
      await seeded.shutdown();

      // Re-assemble and verify boot config loaded
      const bootCfg = loadSystemOpsBootConfig(dbPath);
      expect(bootCfg.listenPort).toBe(3123);
      expect(bootCfg.maxConcurrentRuns).toBe(7);
      expect(bootCfg.runtimeCommands?.claude).toBe("/opt/claude");
      expect(bootCfg.tls?.cert).toContain("BEGIN CERTIFICATE");
      expect(bootCfg.tls?.key).toContain("BEGIN PRIVATE KEY");

      // Disable TLS for plain HTTP start test, then trigger restart via API
      const rebooted = await assembleAgentX({
        dbPath,
        dataDir: dir,
        onRestartRequested: () => true,
      });
      await rebooted.start();
      expect(rebooted.systemRuntime.maxConcurrentRuns).toBe(7);
      expect(rebooted.systemRuntime.runtimeCommands.claude).toBe("/opt/claude");
      const login = await rebooted.auth.login("admin", "password123");
      await rebooted.httpApp.request(
        `/api/plugins/system-ops/orgs/${setup.org.id}/server-settings`,
        {
          method: "PUT",
          headers: {
            authorization: `Bearer ${login.token}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            listenIp: "127.0.0.1",
            listenPort: 3000,
            maxConcurrentRuns: 7,
            runtimeCommands: { claude: "/opt/claude" },
            tls: { enabled: false, listenPort: 8443, certFile: "", keyFile: "" },
          }),
        },
      );
      await rebooted.shutdown();

      const out: string[] = [];
      const ac = new AbortController();
      const cliPromise = runCli(
        ["start", "--data-dir", dir, "--db", dbPath, "--host", "127.0.0.1", "--port", "0"],
        { writeOut: (s) => out.push(s), signal: ac.signal },
      );

      const deadline = Date.now() + 5_000;
      let listeningUrl = "";
      while (Date.now() < deadline) {
        const line = out.find((l) => l.includes("listening on http://"));
        if (line) {
          listeningUrl = line.trim().split("listening on ")[1] ?? "";
          break;
        }
        await Bun.sleep(20);
      }
      expect(listeningUrl).toStartWith("http://");

      const restartRes = await fetch(
        `${listeningUrl}/api/plugins/system-ops/orgs/${setup.org.id}/server-settings/restart`,
        {
          method: "POST",
          headers: { authorization: `Bearer ${login.token}` },
        },
      );
      expect(restartRes.status).toBe(200);
      expect(await restartRes.json()).toEqual({ restarting: true });
      expect(await cliPromise).toBe(RESTART_EXIT_CODE);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("runCli handles --version and migrate-v1 --dry-run / real import", async () => {
    const out: string[] = [];
    const codeVer = await runCli(["--version"], { writeOut: (s) => out.push(s) });
    expect(codeVer).toBe(0);
    expect(out.join("")).toBe(`agentx ${packageVersion}\n`);

    const v1Path = join(tmpdir(), `cli-v1-${Date.now()}.db`);
    const v2Path = join(tmpdir(), `cli-v2-${Date.now()}.db`);
    const src = new Database(v1Path, { create: true });
    src.exec(`
      CREATE TABLE users (id TEXT PRIMARY KEY, username TEXT, display_name TEXT NOT NULL, password_hash TEXT, password_updated_at TEXT, created_at TEXT NOT NULL);
      CREATE TABLE organizations (id TEXT PRIMARY KEY, name TEXT NOT NULL, created_at TEXT NOT NULL);
      CREATE TABLE projects (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, name TEXT NOT NULL, workspace_id TEXT NOT NULL, created_by TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE channels (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, project_id TEXT NOT NULL, type TEXT NOT NULL, name TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, archived_at TEXT);
      CREATE TABLE agents (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, bot_user_id TEXT NOT NULL, kind TEXT NOT NULL, name TEXT NOT NULL, handle TEXT NOT NULL, config_workspace_id TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE messages (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, conversation_type TEXT NOT NULL, conversation_id TEXT NOT NULL, sender_type TEXT NOT NULL, sender_id TEXT NOT NULL, kind TEXT NOT NULL, body TEXT NOT NULL, created_at TEXT NOT NULL);
      INSERT INTO users VALUES ('usr_1', 'sky', 'Sky', 'h', NULL, '2026-01-01T00:00:00Z');
    `);
    src.close();

    try {
      const dryOut: string[] = [];
      const dryCode = await runCli(["migrate-v1", v1Path, "--to", v2Path, "--dry-run"], {
        writeOut: (s) => dryOut.push(s),
      });
      expect(dryCode).toBe(0);
      expect(existsSync(v2Path)).toBe(false);
      expect(dryOut.join("")).toContain('"users": 1');

      // Refusing same file must return non-zero exit code without touching source
      const errOut: string[] = [];
      const sameCode = await runCli(["migrate-v1", v1Path, "--to", v1Path], {
        writeErr: (s) => errOut.push(s),
      });
      expect(sameCode).toBe(1);
      expect(errOut.join("")).toContain("same file");

      const realCode = await runCli(["migrate-v1", v1Path, "--to", v2Path], {
        writeOut: () => {},
      });
      expect(realCode).toBe(0);
      expect(existsSync(v2Path)).toBe(true);
    } finally {
      for (const p of [v1Path, v2Path, `${v2Path}-wal`, `${v2Path}-shm`]) {
        try {
          unlinkSync(p);
        } catch {
          // ignore
        }
      }
    }
  });

  test("P1 #13 & P2 #14: serves embedded SPA assets, runs typed Hono RPC client end-to-end, and registers Notes web plugin via UI Slot", async () => {
    const embedded = {
      "/index.html": {
        gzip: false,
        bytes: Buffer.from("<!doctype html><div id='root'>AgentX v2</div>"),
      },
      "/assets/app.js": {
        gzip: false,
        bytes: Buffer.from("console.log('ok');"),
      },
    };

    const kernel = createKernel({
      dbPath: ":memory:",
      setupToken: "rpc-tok",
      staticHandler: createStaticWebHandler({ assets: embedded }),
    });

    try {
      const rootRes = await kernel.httpApp.request("/");
      expect(rootRes.status).toBe(200);
      expect(rootRes.headers.get("content-type")).toContain("text/html");
      expect(await rootRes.text()).toContain("AgentX v2");

      const jsRes = await kernel.httpApp.request("/assets/app.js");
      expect(jsRes.status).toBe(200);
      expect(jsRes.headers.get("content-type")).toContain("application/javascript");

      // SPA fallback for client routes, but 404 for unknown /api/* routes
      expect((await kernel.httpApp.request("/projects/123")).status).toBe(200);
      expect((await kernel.httpApp.request("/api/does-not-exist")).status).toBe(404);

      // Typed Hono RPC client from @agentx/web-core
      let currentToken: string | null = null;
      const client = createApiClient(() => currentToken, "http://localhost", ((
        input: string | Request | URL,
        init?: RequestInit,
      ) => Promise.resolve(kernel.httpApp.request(input, init))) as typeof fetch);

      expect(await client.authStatus()).toEqual({ needsSetup: true });
      const setup = await client.setupAdmin({
        setupToken: "rpc-tok",
        username: "rpcadmin",
        displayName: "RPC Admin",
        password: "password123",
      });
      currentToken = setup.token;

      const orgs = await client.orgs();
      expect(orgs).toHaveLength(1);
      const ws = await client.createWorkspace(setup.org.id, { name: "W", path: "/tmp" });
      const prj = await client.createProject(setup.org.id, { name: "P", workspaceId: ws.id });
      const ch = await client.createChannel(prj.id, { name: "forum", type: "forum" });
      const thr = await client.createThread(ch.id, "First post");
      expect(thr.title).toBe("First post");

      // Autonomous Notes plugin registers itself into web-core generic UI Slot registry
      useSlotStore.getState().clear();
      const dispose = registerExampleNotesWebPlugin({
        registerSlot: (slotId, entry) => useSlotStore.getState().register(slotId, entry),
      });
      expect(
        useSlotStore
          .getState()
          .getSlot("nav.projectViews")
          .map((s) => s.id),
      ).toEqual(["example-notes"]);
      await dispose();
      expect(useSlotStore.getState().getSlot("nav.projectViews")).toEqual([]);
    } finally {
      await kernel.shutdown();
    }
  });

  test("D-35 regressions: AGENTX_ADMIN_TOKEN, runtimeCommands override, simultaneous HTTP+HTTPS + startupBind, readonly mcp, auth reset-admin, dev mode", async () => {
    // 1. AGENTX_ADMIN_TOKEN forwarding
    const prevAdminTok = process.env.AGENTX_ADMIN_TOKEN;
    process.env.AGENTX_ADMIN_TOKEN = "env-setup-token-123";
    try {
      const kernel = await assembleAgentX({ dbPath: ":memory:" });
      try {
        expect(kernel.auth.setupToken).toBe("env-setup-token-123");
      } finally {
        await kernel.shutdown();
      }
    } finally {
      if (prevAdminTok === undefined) delete process.env.AGENTX_ADMIN_TOKEN;
      else process.env.AGENTX_ADMIN_TOKEN = prevAdminTok;
    }

    // 2. runtimeCommands passed to runtime plugins via builtins.ts
    const dir = mkdtempSync(join(tmpdir(), "cli-d35-"));
    try {
      const fakeCodex = join(dir, "custom-codex");
      const codexMarker = join(dir, "codex-invoked.txt");
      writeFileSync(
        fakeCodex,
        `#!/bin/sh
echo "invoked" > ${JSON.stringify(codexMarker)}
echo "custom-codex-marker" >&2
exit 1
`,
      );
      chmodSync(fakeCodex, 0o755);
      const rtKernel = await assembleAgentX({
        dbPath: ":memory:",
        setupToken: "rt-tok",
        runtimeCommands: { codex: fakeCodex },
      });
      try {
        await rtKernel.start();
        const setup = await rtKernel.auth.setupAdmin({
          setupToken: "rt-tok",
          username: "admin",
          displayName: "Admin",
          password: "password123",
        });
        const ws = rtKernel.chat.createWorkspace({
          orgId: setup.org.id,
          name: "W",
          path: dir,
          createdBy: setup.user.id,
        });
        const agent = rtKernel.chat.createAgent({
          orgId: setup.org.id,
          kind: "codex",
          name: "Codex",
          handle: "codex",
          configWorkspaceId: ws.id,
          model: "o3",
        });
        const codexProvider = rtKernel.runtimes.get("codex");
        expect(codexProvider).toBeDefined();
        await codexProvider?.getLimits?.({
          agent,
          workspace: ws,
          force: true,
        });
        expect(existsSync(codexMarker)).toBe(true);
      } finally {
        await rtKernel.shutdown();
      }

      // 3. Simultaneous HTTP + HTTPS listeners + startupBind + AGENTX_HOST/AGENTX_PORT addrOverride
      const dbPath = join(dir, "tls-agentx.db");
      const certPath = join(dir, "cert.pem");
      const keyPath = join(dir, "key.pem");
      const gen = Bun.spawnSync([
        "openssl",
        "req",
        "-x509",
        "-newkey",
        "rsa:2048",
        "-keyout",
        keyPath,
        "-out",
        certPath,
        "-days",
        "1",
        "-nodes",
        "-subj",
        "/CN=127.0.0.1",
      ]);
      expect(gen.exitCode).toBe(0);

      const seeded = await assembleAgentX({ dbPath, dataDir: dir, setupToken: "tls-tok" });
      await seeded.start();
      const setup = await seeded.auth.setupAdmin({
        setupToken: "tls-tok",
        username: "admin",
        displayName: "Admin",
        password: "password123",
      });
      const probeTls = Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        fetch: () => new Response("ok"),
      });
      const freeTlsPort = probeTls.port;
      probeTls.stop(true);

      const putTlsRes = await seeded.httpApp.request(
        `/api/plugins/system-ops/orgs/${setup.org.id}/server-settings`,
        {
          method: "PUT",
          headers: {
            authorization: `Bearer ${setup.token}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            listenIp: "127.0.0.1",
            listenPort: 3000,
            maxConcurrentRuns: 4,
            runtimeCommands: { claude: "claude", codex: "codex", pi: "pi", agy: "agy" },
            tls: { enabled: true, listenPort: freeTlsPort, certFile: certPath, keyFile: keyPath },
          }),
        },
      );
      expect(putTlsRes.status).toBe(200);
      await seeded.shutdown();
      const bootCheck = loadSystemOpsBootConfig(dbPath);
      expect(bootCheck.tls?.cert).toContain("BEGIN CERTIFICATE");
      expect(bootCheck.tls?.key).toContain("BEGIN PRIVATE KEY");

      const out: string[] = [];
      const errOut: string[] = [];
      const ac = new AbortController();
      const prevHost = process.env.AGENTX_HOST;
      const prevPort = process.env.AGENTX_PORT;
      process.env.AGENTX_HOST = "127.0.0.1";
      process.env.AGENTX_PORT = "0";
      let startPromise: Promise<number>;
      try {
        startPromise = runCli(["start", "--data-dir", dir, "--db", dbPath], {
          writeOut: (s) => out.push(s),
          writeErr: (s) => errOut.push(s),
          signal: ac.signal,
        });
      } finally {
        if (prevHost === undefined) delete process.env.AGENTX_HOST;
        else process.env.AGENTX_HOST = prevHost;
        if (prevPort === undefined) delete process.env.AGENTX_PORT;
        else process.env.AGENTX_PORT = prevPort;
      }

      const deadline = Date.now() + 5_000;
      let httpUrl = "";
      let httpsUrl = "";
      while (Date.now() < deadline) {
        const joined = out.join("");
        const httpMatch = joined.match(/listening on (http:\/\/[^\s]+)/);
        const httpsMatch = joined.match(/listening on (https:\/\/[^\s]+)/);
        if (httpMatch?.[1]) httpUrl = httpMatch[1];
        if (httpsMatch?.[1]) httpsUrl = httpsMatch[1];
        if (httpUrl && httpsUrl) break;
        await Bun.sleep(20);
      }
      if (!httpUrl || !httpsUrl) {
        throw new Error(`Missing listener URLs. out=${out.join("")} err=${errOut.join("")}`);
      }
      expect(httpUrl).toStartWith("http://127.0.0.1:");
      expect(httpsUrl).toStartWith("https://127.0.0.1:");

      const healthHttp = await fetch(`${httpUrl}/healthz`);
      expect(healthHttp.status).toBe(200);
      const healthHttps = await fetch(`${httpsUrl}/healthz`, {
        tls: { rejectUnauthorized: false },
      } as RequestInit);
      expect(healthHttps.status).toBe(200);

      const settingsRes = await fetch(
        `${httpUrl}/api/plugins/system-ops/orgs/${setup.org.id}/server-settings`,
        { headers: { authorization: `Bearer ${setup.token}` } },
      );
      expect(settingsRes.status).toBe(200);
      const settingsBody = (await settingsRes.json()) as {
        restartRequired: boolean;
        addrOverrideActive: boolean;
        addrOverrideValue?: string;
      };
      expect(settingsBody.restartRequired).toBe(false);
      expect(settingsBody.addrOverrideActive).toBe(true);
      expect(settingsBody.addrOverrideValue).toBe("127.0.0.1:0");

      ac.abort();
      expect(await startPromise).toBe(0);

      // 4. `agentx auth reset-admin`
      const badUsageOut: string[] = [];
      const badUsageErr: string[] = [];
      expect(
        await runCli(["auth", "reset-admin", "--username", "admin"], {
          writeOut: (s) => badUsageOut.push(s),
          writeErr: (s) => badUsageErr.push(s),
        }),
      ).toBe(2);
      expect(badUsageErr.join("")).toContain("--password-stdin");

      const resetOut: string[] = [];
      const resetErr: string[] = [];
      const encoder = new TextEncoder();
      const pwStream = new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(encoder.encode("new-secure-password\r\n"));
          c.close();
        },
      });
      const resetCode = await runCli(
        ["auth", "reset-admin", "--db", dbPath, "--username", "newadmin", "--password-stdin"],
        {
          input: pwStream,
          writeOut: (s) => resetOut.push(s),
          writeErr: (s) => resetErr.push(s),
        },
      );
      expect(resetErr.join("")).toBe("");
      expect(resetCode).toBe(0);
      expect(resetOut.join("")).toBe("admin credentials reset for newadmin\n");

      const verifyKernel = createKernel({ dbPath, dataDir: dir });
      try {
        await expect(verifyKernel.auth.login("admin", "password123")).rejects.toThrow();
        const oldSessionRes = await verifyKernel.httpApp.request("/api/core/orgs", {
          headers: { authorization: `Bearer ${setup.token}` },
        });
        expect(oldSessionRes.status).toBe(401);
        const newLogin = await verifyKernel.auth.login("newadmin", "new-secure-password");
        expect(newLogin.user.username).toBe("newadmin");
      } finally {
        await verifyKernel.shutdown();
      }

      // 5. `agentx mcp` opens DB strictly readonly and skips mkdirSync
      const roDir = join(dir, "readonly-db-dir");
      mkdirSync(roDir, { recursive: true });
      const roDbPath = join(roDir, "ro.db");
      const roKernel = createKernel({ dbPath: roDbPath });
      await roKernel.shutdown();
      chmodSync(roDbPath, 0o444);
      try {
        const mcpOut: string[] = [];
        const mcpErr: string[] = [];
        const mcpInput = new ReadableStream<Uint8Array>({
          start(c) {
            c.enqueue(
              encoder.encode(
                `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" })}\n`,
              ),
            );
            c.close();
          },
        });
        const mcpCode = await runCli(["mcp", "--db", roDbPath, "--data-dir", dir], {
          input: mcpInput,
          writeOut: (s) => mcpOut.push(s),
          writeErr: (s) => mcpErr.push(s),
        });
        expect(mcpCode).toBe(0);
        const parsed = JSON.parse(mcpOut.join("").trim()) as {
          result?: { tools?: Array<{ name: string }> };
        };
        expect(parsed.result?.tools?.map((t) => t.name)).toContain("get_post");
      } finally {
        chmodSync(roDbPath, 0o644);
      }

      // Also verify `agentx mcp` skips mkdirSync when parent directory is 0555 and DB does not exist
      chmodSync(roDir, 0o555);
      try {
        const noMkdirOut: string[] = [];
        const noMkdirInput = new ReadableStream<Uint8Array>({
          start(c) {
            c.enqueue(
              encoder.encode(
                `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" })}\n`,
              ),
            );
            c.close();
          },
        });
        const noMkdirCode = await runCli(
          ["mcp", "--db", join(roDir, "nested", "missing.db"), "--data-dir", dir],
          {
            input: noMkdirInput,
            writeOut: (s) => noMkdirOut.push(s),
          },
        );
        expect(noMkdirCode).toBe(0);
        expect(existsSync(join(roDir, "nested"))).toBe(false);
      } finally {
        chmodSync(roDir, 0o755);
      }

      // 6. `agentx dev` help & watch-dir reload
      const devHelpOut: string[] = [];
      expect(await runCli(["dev", "--help"], { writeOut: (s) => devHelpOut.push(s) })).toBe(0);
      expect(devHelpOut.join("")).toContain("agentx dev");

      const watchDir = join(dir, "watch-src");
      mkdirSync(watchDir, { recursive: true });
      const devAc = new AbortController();
      const devOut: string[] = [];
      let runs = 0;
      const devPromise = runDevCommand(
        ["--watch-dir", watchDir, "--port", "0"],
        { writeOut: (s) => devOut.push(s), signal: devAc.signal },
        async (_args, _wo, _we, runSig) => {
          runs += 1;
          if (runs === 1) {
            setTimeout(() => {
              writeFileSync(join(watchDir, "changed.ts"), "export const x = 1;\n");
            }, 30);
          } else {
            setTimeout(() => devAc.abort(), 30);
          }
          await new Promise<void>((resolve) => {
            if (runSig?.aborted) resolve();
            else runSig?.addEventListener("abort", () => resolve(), { once: true });
          });
          return 0;
        },
      );
      expect(await devPromise).toBe(0);
      expect(runs).toBeGreaterThanOrEqual(2);
      expect(devOut.join("")).toContain("restarting");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 15_000);
});
