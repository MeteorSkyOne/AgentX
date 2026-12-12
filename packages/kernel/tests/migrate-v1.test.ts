import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { existsSync, linkSync, readdirSync, readFileSync, symlinkSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { openKernelDatabase } from "../src/db/database.ts";
import { migrateV1Core, migrateV1DatabaseFile } from "../src/migrate-v1.ts";
import { AuthService } from "../src/services/auth.ts";
import { ChatService } from "../src/services/chat.ts";

function createV1FixtureDb(filePath: string): void {
  const db = new Database(filePath, { create: true });
  db.exec(`
    CREATE TABLE users (
      id TEXT PRIMARY KEY, username TEXT, display_name TEXT NOT NULL,
      password_hash TEXT, password_updated_at TEXT, created_at TEXT NOT NULL
    );
    CREATE TABLE api_sessions (token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL, created_at TEXT NOT NULL, expires_at TEXT NOT NULL);
    CREATE TABLE user_preferences (user_id TEXT PRIMARY KEY, show_ttft INTEGER NOT NULL DEFAULT 0, show_tps INTEGER NOT NULL DEFAULT 0, hide_avatars INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE TABLE organizations (id TEXT PRIMARY KEY, name TEXT NOT NULL, created_at TEXT NOT NULL);
    CREATE TABLE memberships (org_id TEXT NOT NULL, user_id TEXT NOT NULL, role TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY (org_id, user_id));
    CREATE TABLE workspaces (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, type TEXT NOT NULL, name TEXT NOT NULL, path TEXT NOT NULL, created_by TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE TABLE projects (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, name TEXT NOT NULL, workspace_id TEXT NOT NULL, created_by TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE TABLE channels (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, project_id TEXT NOT NULL, type TEXT NOT NULL, name TEXT NOT NULL, team_max_batches INTEGER NOT NULL DEFAULT 3, team_max_runs INTEGER NOT NULL DEFAULT 8, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, archived_at TEXT);
    CREATE TABLE threads (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, project_id TEXT NOT NULL, channel_id TEXT NOT NULL, title TEXT NOT NULL, created_by TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, archived_at TEXT);
    CREATE TABLE bot_users (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, display_name TEXT NOT NULL, created_at TEXT NOT NULL);
    CREATE TABLE agents (
      id TEXT PRIMARY KEY, org_id TEXT NOT NULL, bot_user_id TEXT NOT NULL, kind TEXT NOT NULL,
      name TEXT NOT NULL, handle TEXT NOT NULL, description TEXT NOT NULL DEFAULT '',
      system_prompt TEXT NOT NULL DEFAULT '', system_prompt_mode TEXT NOT NULL DEFAULT 'append',
      model TEXT NOT NULL DEFAULT '', effort TEXT NOT NULL DEFAULT '',
      config_workspace_id TEXT NOT NULL, default_workspace_id TEXT,
      enabled INTEGER NOT NULL DEFAULT 1, fast_mode INTEGER NOT NULL DEFAULT 0, yolo_mode INTEGER NOT NULL DEFAULT 0,
      env_json TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE TABLE channel_agents (channel_id TEXT NOT NULL, agent_id TEXT NOT NULL, run_workspace_id TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE TABLE thread_agents (thread_id TEXT NOT NULL, agent_id TEXT NOT NULL, created_at TEXT NOT NULL);
    CREATE TABLE conversation_bindings (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, conversation_type TEXT NOT NULL, conversation_id TEXT NOT NULL, agent_id TEXT NOT NULL, workspace_id TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE TABLE messages (
      id TEXT PRIMARY KEY, org_id TEXT NOT NULL, conversation_type TEXT NOT NULL, conversation_id TEXT NOT NULL,
      sender_type TEXT NOT NULL, sender_id TEXT NOT NULL, kind TEXT NOT NULL, body TEXT NOT NULL,
      metadata_json TEXT NOT NULL DEFAULT '{}', reply_to_message_id TEXT, created_at TEXT NOT NULL
    );
    CREATE TABLE agent_sessions (id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, conversation_type TEXT NOT NULL, conversation_id TEXT NOT NULL, provider_session_id TEXT NOT NULL, status TEXT NOT NULL, updated_at TEXT NOT NULL);

    INSERT INTO users VALUES ('usr_1', 'sky', 'MeteorSky', '$2a$10$hash', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
    INSERT INTO api_sessions VALUES ('old_tok_hash', 'usr_1', '2026-01-01T00:00:00Z', '2027-01-01T00:00:00Z');
    INSERT INTO user_preferences VALUES ('usr_1', 1, 1, 0, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
    INSERT INTO organizations VALUES ('org_1', 'Home', '2026-01-01T00:00:00Z');
    INSERT INTO memberships VALUES ('org_1', 'usr_1', 'owner', '2026-01-01T00:00:00Z');
    INSERT INTO workspaces VALUES ('wks_1', 'org_1', 'local', 'AgentX', '/repo', 'usr_1', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
    INSERT INTO projects VALUES ('prj_1', 'org_1', 'AgentX', 'wks_1', 'usr_1', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
    INSERT INTO channels VALUES ('chn_1', 'org_1', 'prj_1', 'thread', 'design', 4, 10, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', NULL);
    INSERT INTO threads VALUES ('thr_1', 'org_1', 'prj_1', 'chn_1', 'Rewrite', 'usr_1', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', NULL);
    INSERT INTO bot_users VALUES ('bot_1', 'org_1', 'Claude Bot', '2026-01-01T00:00:00Z');
    INSERT INTO bot_users VALUES ('bot_orphan', 'org_1', 'Deleted Legacy Bot', '2026-01-01T00:00:00Z');
    INSERT INTO agents VALUES ('agt_1', 'org_1', 'bot_1', 'claude-persistent', 'Claude', 'claude', 'desc', 'be helpful', 'append', 'sonnet', 'high', 'wks_1', NULL, 1, 1, 0, '{"A":"1"}', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
    INSERT INTO channel_agents VALUES ('chn_1', 'agt_1', NULL, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
    INSERT INTO messages VALUES ('msg_1', 'org_1', 'thread', 'thr_1', 'user', 'usr_1', 'text', 'hi', '{}', NULL, '2026-01-01T00:01:00Z');
    INSERT INTO messages VALUES ('msg_2', 'org_1', 'thread', 'thr_1', 'bot', 'bot_1', 'text', 'hello from claude', '{}', 'msg_1', '2026-01-01T00:02:00Z');
    INSERT INTO messages VALUES ('msg_3', 'org_1', 'thread', 'thr_1', 'bot', 'bot_orphan', 'text', 'old reply', '{}', NULL, '2026-01-01T00:03:00Z');
    INSERT INTO agent_sessions VALUES ('as_1', 'agt_1', 'thread', 'thr_1', 'prov_1', 'active', '2026-01-01T00:02:00Z');
  `);
  db.close();
}

describe("migrateV1Core (RFC-002 TDD)", () => {
  test("dry-run writes nothing, full import maps bot_users -> agent.id, normalizes runtime kinds, and skips sessions", () => {
    const v1Path = join(tmpdir(), `agentx-v1-fixture-${Date.now()}.db`);
    createV1FixtureDb(v1Path);
    const target = openKernelDatabase(":memory:");

    try {
      // Dry-run must not mutate target DB
      const dryReport = migrateV1Core(v1Path, target, { dryRun: true });
      expect(dryReport.dryRun).toBe(true);
      expect(dryReport.counts.messages).toBe(3);
      expect(dryReport.counts.agents).toBe(1);
      expect(target.sqlite.query("SELECT COUNT(*) as c FROM users").get()).toEqual({ c: 0 });

      // Real import
      const report = migrateV1Core(v1Path, target, { dryRun: false });
      expect(report.counts.users).toBe(1);
      expect(report.counts.channels).toBe(1);
      expect(report.counts.messages).toBe(3);
      expect(report.skipped.apiSessions).toBe(1);
      expect(report.skipped.agentSessions).toBe(1);
      expect(report.warnings.some((w) => w.includes("bot_orphan"))).toBe(true);

      const chat = new ChatService(target);
      const channels = chat.listChannels("prj_1");
      expect(channels[0]?.type).toBe("forum");
      expect(channels[0]?.settings).toEqual({ teamMaxBatches: 4, teamMaxRuns: 10 });

      const agents = chat.listAgents("org_1");
      expect(agents[0]?.kind).toBe("claude");
      expect(agents[0]?.flags.fastMode).toBe(true);

      // Thread inherits channel agent from channel_agents
      expect(chat.resolveConversationAgents("thread", "thr_1").map((a) => a.id)).toEqual(["agt_1"]);

      // Bot message resolved to agent.id; orphan bot downgraded to system with legacy_bot_name
      const msgs = chat.listMessages("thread", "thr_1");
      expect(msgs[1]?.senderType).toBe("agent");
      expect(msgs[1]?.senderId).toBe("agt_1");
      expect(msgs[1]?.replyToId).toBe("msg_1");
      expect(msgs[2]?.senderType).toBe("system");
      expect(msgs[2]?.metadata.legacy_bot_name).toBe("Deleted Legacy Bot");
    } finally {
      target.close();
      unlinkSync(v1Path);
    }
  });

  test("P1 #10: refuses same-file/symlink/hardlink overwrite, rejects existing target without force, and catches FK errors in --dry-run", () => {
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const v1Path = join(tmpdir(), `agentx-v1-safe-${suffix}.db`);
    const symlinkPath = join(tmpdir(), `agentx-v1-sym-${suffix}.db`);
    const hardlinkPath = join(tmpdir(), `agentx-v1-hard-${suffix}.db`);
    const existingTarget = join(tmpdir(), `agentx-v2-exists-${suffix}.db`);
    const brokenFkPath = join(tmpdir(), `agentx-v1-broken-${suffix}.db`);
    createV1FixtureDb(v1Path);
    symlinkSync(v1Path, symlinkPath);
    linkSync(v1Path, hardlinkPath);

    const beforeBytes = readFileSync(v1Path);

    try {
      // Same path, symlink, and hardlink must all be rejected BEFORE modifying source DB
      expect(() => migrateV1DatabaseFile({ v1Path, toPath: v1Path })).toThrow(/same file/i);
      expect(() => migrateV1DatabaseFile({ v1Path, toPath: symlinkPath })).toThrow(/same file/i);
      expect(() => migrateV1DatabaseFile({ v1Path, toPath: hardlinkPath })).toThrow(/same file/i);

      // Source DB bytes and table list must be 100% untouched
      expect(Buffer.compare(readFileSync(v1Path), beforeBytes)).toBe(0);
      const checkSrc = new Database(v1Path, { readonly: true });
      const tables = (
        checkSrc.query("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{
          name: string;
        }>
      ).map((r) => r.name);
      checkSrc.close();
      expect(tables).not.toContain("org_members");
      expect(tables).not.toContain("conversation_members");
      expect(tables).not.toContain("plugins");

      // Existing target refused by default
      const pre = openKernelDatabase(existingTarget);
      pre.close();
      expect(() => migrateV1DatabaseFile({ v1Path, toPath: existingTarget })).toThrow(
        /already exists/i,
      );

      // P0 #3: Source DB whose path collides with target's -wal or -shm auxiliary file MUST be rejected and NEVER deleted!
      const walBaseTarget = join(tmpdir(), `agentx-v2-walbase-${suffix}.db`);
      const v1NamedAsWal = `${walBaseTarget}-wal`;
      createV1FixtureDb(v1NamedAsWal);
      try {
        expect(() =>
          migrateV1DatabaseFile({ v1Path: v1NamedAsWal, toPath: walBaseTarget }),
        ).toThrow(/conflict|same file|auxiliary/i);
        expect(existsSync(v1NamedAsWal)).toBe(true);
      } finally {
        for (const p of [v1NamedAsWal, walBaseTarget, `${walBaseTarget}-shm`]) {
          if (existsSync(p)) unlinkSync(p);
        }
      }

      // P1 #5 (R3): Concurrent creation of target DB during migration MUST fail atomically (EEXIST) without overwriting target!
      const raceTarget = join(tmpdir(), `agentx-v2-race-${suffix}.db`);
      try {
        expect(() =>
          migrateV1DatabaseFile({
            v1Path,
            toPath: raceTarget,
            onBeforePublish: () => {
              const concurrent = new Database(raceTarget, { create: true });
              concurrent.exec(
                "CREATE TABLE important (k TEXT PRIMARY KEY); INSERT INTO important VALUES ('keep');",
              );
              concurrent.close();
            },
          }),
        ).toThrow(/already exists|EEXIST/i);

        const checkRace = new Database(raceTarget, { readonly: true });
        const row = checkRace.query("SELECT k FROM important").get() as { k: string } | null;
        checkRace.close();
        expect(row).toEqual({ k: "keep" });
      } finally {
        for (const p of [raceTarget, `${raceTarget}-wal`, `${raceTarget}-shm`]) {
          if (existsSync(p)) unlinkSync(p);
        }
      }

      // --dry-run must execute writes against :memory: and catch FK constraint violations
      createV1FixtureDb(brokenFkPath);
      const badDb = new Database(brokenFkPath);
      badDb.exec(
        "INSERT INTO projects VALUES ('prj_bad', 'org_1', 'Broken', 'wks_missing', 'usr_1', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')",
      );
      badDb.close();

      const memTarget = openKernelDatabase(":memory:");
      try {
        expect(() => migrateV1Core(brokenFkPath, memTarget, { dryRun: true })).toThrow();
      } finally {
        memTarget.close();
      }
    } finally {
      for (const p of [v1Path, symlinkPath, hardlinkPath, existingTarget, brokenFkPath]) {
        if (existsSync(p)) unlinkSync(p);
      }
    }
  });

  test("P1 #11: imports real v1 20-migration DB including password login, conversation_bindings fallback, message attachments, and deferred warnings", async () => {
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const v1Path = join(tmpdir(), `agentx-v1-real-${suffix}.db`);
    const v2Path = join(tmpdir(), `agentx-v2-real-${suffix}.db`);

    const migrationsDir = resolve(process.cwd(), "legacy/internal/store/sqlite/migrations");
    const sqlFiles = readdirSync(migrationsDir)
      .filter((f) => f.endsWith(".sql"))
      .sort();
    expect(sqlFiles.length).toBeGreaterThanOrEqual(20);

    const v1 = new Database(v1Path, { create: true });
    v1.exec("PRAGMA foreign_keys = ON;");
    for (const file of sqlFiles) {
      const raw = readFileSync(join(migrationsDir, file), "utf8");
      const upSql = raw.split("-- +goose Down")[0] ?? raw;
      v1.exec(upSql);
    }

    const passwordHash = await Bun.password.hash("real-v1-pass", { algorithm: "bcrypt", cost: 4 });
    v1.query(
      "INSERT INTO users (id, username, display_name, password_hash, password_updated_at, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    ).run(
      "usr_real",
      "realuser",
      "Real User",
      passwordHash,
      "2026-01-01T00:00:00Z",
      "2026-01-01T00:00:00Z",
    );
    v1.exec(`
      INSERT INTO organizations (id, name, created_at) VALUES ('org_r', 'Real Org', '2026-01-01T00:00:00Z');
      INSERT INTO memberships (org_id, user_id, role, created_at) VALUES ('org_r', 'usr_real', 'owner', '2026-01-01T00:00:00Z');
      INSERT INTO workspaces (id, org_id, type, name, path, created_by, created_at, updated_at)
        VALUES ('wks_r', 'org_r', 'local', 'Main', '/tmp/real-repo', 'usr_real', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
      INSERT INTO workspaces (id, org_id, type, name, path, created_by, created_at, updated_at)
        VALUES ('wks_bound', 'org_r', 'local', 'Bound', '/tmp/bound-repo', 'usr_real', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
      INSERT INTO projects (id, org_id, name, workspace_id, created_by, created_at, updated_at)
        VALUES ('prj_r', 'org_r', 'RealPrj', 'wks_r', 'usr_real', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
      INSERT INTO channels (id, org_id, project_id, type, name, created_at, updated_at)
        VALUES ('chn_r', 'org_r', 'prj_r', 'thread', 'forum', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
      INSERT INTO threads (id, org_id, project_id, channel_id, title, created_by, created_at, updated_at)
        VALUES ('thr_r', 'org_r', 'prj_r', 'chn_r', 'Legacy Thread', 'usr_real', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
      INSERT INTO threads (id, org_id, project_id, channel_id, title, created_by, created_at, updated_at)
        VALUES ('thr_explicit', 'org_r', 'prj_r', 'chn_r', 'Explicit Thread', 'usr_real', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
      INSERT INTO bot_users (id, org_id, display_name, created_at)
        VALUES ('bot_r', 'org_r', 'Legacy Claude', '2026-01-01T00:00:00Z');
      INSERT INTO bot_users (id, org_id, display_name, created_at)
        VALUES ('bot_other', 'org_r', 'Other Bot', '2026-01-01T00:00:00Z');
      INSERT INTO agents (id, org_id, bot_user_id, kind, name, handle, model, config_workspace_id, default_workspace_id, created_at, updated_at)
        VALUES ('agt_r', 'org_r', 'bot_r', 'claude-persistent', 'Claude', 'claude', 'claude-sonnet-4-6', 'wks_r', 'wks_r', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
      INSERT INTO agents (id, org_id, bot_user_id, kind, name, handle, model, config_workspace_id, default_workspace_id, created_at, updated_at)
        VALUES ('agt_other', 'org_r', 'bot_other', 'fake', 'Other', 'other', '', 'wks_r', 'wks_r', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
      INSERT INTO channel_agents (channel_id, agent_id, run_workspace_id, created_at, updated_at)
        VALUES ('chn_r', 'agt_r', 'wks_bound', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
      INSERT INTO thread_agents (thread_id, agent_id, created_at)
        VALUES ('thr_explicit', 'agt_r', '2026-01-01T00:00:00Z');
      INSERT INTO conversation_bindings (id, org_id, conversation_type, conversation_id, agent_id, workspace_id, created_at, updated_at)
        VALUES ('cb_1', 'org_r', 'thread', 'thr_r', 'agt_r', 'wks_bound', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
      INSERT INTO conversation_bindings (id, org_id, conversation_type, conversation_id, agent_id, workspace_id, created_at, updated_at)
        VALUES ('cb_conflict', 'org_r', 'thread', 'thr_explicit', 'agt_other', 'wks_r', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
      INSERT INTO messages (id, org_id, conversation_type, conversation_id, sender_type, sender_id, kind, body, metadata_json, created_at)
        VALUES ('msg_r1', 'org_r', 'thread', 'thr_r', 'user', 'usr_real', 'text', 'See attached', '{}', '2026-01-01T00:05:00Z');
      INSERT INTO message_attachments (id, message_id, org_id, conversation_type, conversation_id, filename, content_type, kind, size_bytes, storage_path, created_at)
        VALUES ('att_r1', 'msg_r1', 'org_r', 'thread', 'thr_r', 'design.png', 'image/png', 'image', 1024, 'attachments/design.png', '2026-01-01T00:05:00Z');
      INSERT INTO scheduled_tasks (id, org_id, project_id, name, kind, schedule, timezone, created_by, created_at, updated_at)
        VALUES ('st_1', 'org_r', 'prj_r', 'Nightly', 'prompt', '0 0 * * *', 'UTC', 'usr_real', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
    `);
    v1.close();

    try {
      const report = migrateV1DatabaseFile({ v1Path, toPath: v2Path });
      // chn_r(agt_r) + thr_explicit(agt_r) + thr_r(agt_r from fallback); cb_conflict on thr_explicit MUST be skipped!
      expect(report.counts.conversationMembers).toBe(3);
      expect(report.counts.attachments).toBe(1);
      expect(report.warnings.some((w) => w.includes("scheduled_tasks"))).toBe(true);

      const target = openKernelDatabase(v2Path);
      try {
        const auth = new AuthService(target);
        const login = await auth.login("realuser", "real-v1-pass");
        expect(login.user.id).toBe("usr_real");

        const chat = new ChatService(target);
        const members = chat.resolveConversationMembers("thread", "thr_r");
        expect(members).toHaveLength(1);
        expect(members[0]?.agent.id).toBe("agt_r");
        expect(members[0]?.runWorkspaceId).toBe("wks_bound");

        // P0 #2 & P2 #11: thr_explicit keeps ONLY agt_r (not agt_other from cb_conflict) AND inherits wks_bound from chn_r!
        const explicitMembers = chat.resolveConversationMembers("thread", "thr_explicit");
        expect(explicitMembers.map((m) => m.agent.id)).toEqual(["agt_r"]);
        expect(explicitMembers[0]?.runWorkspaceId).toBe("wks_bound");

        const msgs = chat.listMessages("thread", "thr_r");
        expect(msgs).toHaveLength(1);
        expect(msgs[0]?.attachments).toHaveLength(1);
        expect(msgs[0]?.attachments[0]?.filename).toBe("design.png");
      } finally {
        target.close();
      }
    } finally {
      for (const p of [v1Path, v2Path, `${v2Path}-wal`, `${v2Path}-shm`]) {
        if (existsSync(p)) unlinkSync(p);
      }
    }
  });
});
