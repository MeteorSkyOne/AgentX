import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { existsSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createKernel } from "@agentx/kernel";
import { registerExampleNotesWebPlugin } from "@agentx/plugin-example-notes/web";
import { createApiClient, useSlotStore } from "@agentx/web-core";
import { assembleAgentX, runCli } from "../src/cli.ts";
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
    } finally {
      await kernel.shutdown();
    }
  });

  test("runCli handles --version and migrate-v1 --dry-run / real import", async () => {
    const out: string[] = [];
    const codeVer = await runCli(["--version"], { writeOut: (s) => out.push(s) });
    expect(codeVer).toBe(0);
    expect(out.join("")).toContain("2.0.0");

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
        contentType: "text/html; charset=utf-8",
        base64: Buffer.from("<!doctype html><div id='root'>AgentX v2</div>").toString("base64"),
      },
      "/assets/app.js": {
        contentType: "application/javascript; charset=utf-8",
        base64: Buffer.from("console.log('ok');").toString("base64"),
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
});
