import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { existsSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assembleAgentX, runCli } from "../src/cli.ts";

describe("@agentx/cli (TDD)", () => {
  test("assembles kernel with all builtin plugins (fake, claude, example-notes) end-to-end", async () => {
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
      expect(runtimes.map((r) => r.kind).sort()).toEqual(["claude", "fake"]);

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
});
