import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { V1PluginMigrator } from "@agentx/plugin-sdk";
import { openKernelDatabase } from "../src/db/database.ts";
import { migrateV1Core, migrateV1DatabaseFile } from "../src/migrate-v1.ts";
import { AuthService } from "../src/services/auth.ts";
import { ChatService } from "../src/services/chat.ts";
import {
  lookupMessageProcessItem,
  redactMessageProcessDetails,
} from "../src/services/orchestrator-metadata.ts";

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
  test("preserves v1 team grouping, goal budget, nested process timing and lazy details", () => {
    const path = join(tmpdir(), `agentx-meta-${crypto.randomUUID()}.db`);
    createV1FixtureDb(path);
    const source = new Database(path);
    const raw = {
      team: {
        session_id: "s1",
        root_message_id: "m1",
        leader_agent_id: "a1",
        source_message_id: "m2",
        turn: 1,
        phase: "member",
      },
      goal: { tokens_used: 0, token_budget: 20, time_used_seconds: 30, last_reason: "keep going" },
      process: [
        {
          type: "tool_call",
          tool_name: "Read",
          tool_call_id: "call",
          parent_tool_call_id: "parent",
          created_at: "2026-01-01T00:01:01.123456789Z",
          input: { tool_name: "untouched" },
        },
      ],
      metrics: { run_id: "r1", duration_ms: 9, durationMs: 10, ttft_ms: null, total_tokens: 12 },
      context_usage: { total_tokens: 10, context_window_tokens: 50 },
    };
    source.run("UPDATE messages SET metadata_json = ? WHERE id = 'msg_2'", [JSON.stringify(raw)]);
    source.close();
    const target = openKernelDatabase(":memory:");
    try {
      migrateV1Core(path, target);
      const chat = new ChatService(target);
      for (const oldImport of [false, true]) {
        if (oldImport)
          target.sqlite.run("UPDATE messages SET metadata_json = ? WHERE id = 'msg_2'", [
            JSON.stringify(raw),
          ]);
        const msg = chat.getMessage("msg_2");
        expect(msg?.metadata).toMatchObject({
          runId: "r1",
          metrics: { durationMs: 10, totalTokens: 12, ttft_ms: null },
          contextUsage: { totalTokens: 10, contextWindowTokens: 50 },
          team: {
            sessionId: "s1",
            rootMessageId: "m1",
            leaderAgentId: "a1",
            sourceMessageId: "m2",
          },
          goal: { tokensUsed: 0, tokenBudget: 20, timeUsedSeconds: 30, lastReason: "keep going" },
          process: [
            {
              toolName: "Read",
              toolCallId: "call",
              parentToolCallId: "parent",
              createdAt: Date.parse("2026-01-01T00:01:01.123Z"),
              tool_name: "Read",
            },
          ],
        });
        if (!msg) throw new Error("Missing imported message");
        expect(lookupMessageProcessItem(msg, 0)?.item.input).toEqual({ tool_name: "untouched" });
        expect(redactMessageProcessDetails(msg).metadata.process).toEqual([
          {
            type: "tool_call",
            toolName: "Read",
            toolCallId: "call",
            parentToolCallId: "parent",
            processIndex: 0,
            hasDetails: true,
            createdAt: Date.parse("2026-01-01T00:01:01.123Z"),
          },
        ]);
      }
    } finally {
      target.close();
      unlinkSync(path);
    }
  });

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

  test("M3 Batch 9: plugin migrators share atomic transaction, suppress deferred warnings, and warn on unknown runtimes", () => {
    const dir = mkdtempSync(join(tmpdir(), "agentx-v1-plugin-tx-"));
    const v1Path = join(dir, "v1.db");
    createV1FixtureDb(v1Path);
    const db = new Database(v1Path);
    db.exec(`
      CREATE TABLE roadmap_stages (id TEXT PRIMARY KEY, name TEXT NOT NULL, created_at TEXT NOT NULL);
      INSERT INTO roadmap_stages VALUES ('stg_1', 'M1', '2026-01-01T00:00:00Z');
      INSERT INTO bot_users VALUES ('bot_custom', 'org_1', 'Custom Bot', '2026-01-01T00:00:00Z');
      INSERT INTO agents VALUES ('agt_custom', 'org_1', 'bot_custom', 'custom-rt', 'Custom', 'custom', '', '', 'append', '', '', 'wks_1', NULL, 1, 0, 0, '{}', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
    `);
    db.close();

    const goodMigrator: V1PluginMigrator = {
      pluginId: "demo-roadmap",
      sourceTables: ["roadmap_stages"],
      migrate(ctx) {
        const sql = ctx.pluginDb.forPlugin("demo-roadmap");
        sql.migrate([
          {
            version: 1,
            name: "init",
            upSql:
              "CREATE TABLE IF NOT EXISTS p_demo_roadmap_stages (id TEXT PRIMARY KEY, name TEXT NOT NULL, created_at INTEGER NOT NULL);",
          },
        ]);
        const rows = ctx.readTable("roadmap_stages");
        for (const r of rows) {
          sql.run(
            "INSERT INTO p_demo_roadmap_stages (id, name, created_at) VALUES (?, ?, ?)",
            String(r.id),
            String(r.name),
            ctx.parseTimestamp(r.created_at, `stage:${String(r.id)}`),
          );
        }
        return { stages: rows.length };
      },
    };

    const failingMigrator: V1PluginMigrator = {
      pluginId: "boom",
      sourceTables: [],
      migrate() {
        throw new Error("simulated plugin migration failure");
      },
    };

    const targetRollback = openKernelDatabase(":memory:");
    const targetSuccess = openKernelDatabase(":memory:");
    try {
      // Failing plugin migrator MUST roll back ALL core and earlier plugin rows atomically
      expect(() =>
        migrateV1Core(v1Path, targetRollback, {
          pluginMigrators: [goodMigrator, failingMigrator],
        }),
      ).toThrow("simulated plugin migration failure");
      expect(targetRollback.sqlite.query("SELECT COUNT(*) as c FROM users").get()).toEqual({
        c: 0,
      });

      // Dry-run catches failing plugin migrator too
      expect(() =>
        migrateV1Core(v1Path, targetRollback, {
          dryRun: true,
          pluginMigrators: [goodMigrator, failingMigrator],
        }),
      ).toThrow("simulated plugin migration failure");

      // coreOnly skips plugin migrators and warns about deferred table
      const coreReport = migrateV1Core(v1Path, targetRollback, {
        dryRun: true,
        coreOnly: true,
        pluginMigrators: [goodMigrator],
      });
      expect(coreReport.coreOnly).toBe(true);
      expect(coreReport.pluginCounts).toEqual({});
      expect(
        coreReport.warnings.some((w) => w.includes('Deferred v1 table "roadmap_stages"')),
      ).toBe(true);
      expect(coreReport.warnings.some((w) => w.includes('unknown runtime kind "custom-rt"'))).toBe(
        true,
      );

      // Full migration runs plugin migrator, suppresses deferred warning, and persists namespace + rows
      const fullReport = migrateV1Core(v1Path, targetSuccess, {
        pluginMigrators: [goodMigrator],
      });
      expect(fullReport.coreOnly).toBe(false);
      expect(fullReport.pluginCounts).toEqual({ "demo-roadmap": { stages: 1 } });
      expect(fullReport.warnings.some((w) => w.includes("Deferred v1 table"))).toBe(false);
      expect(
        targetSuccess.sqlite.query("SELECT id, name FROM p_demo_roadmap_stages").all(),
      ).toEqual([{ id: "stg_1", name: "M1" }]);
      expect(
        targetSuccess.sqlite
          .query(
            "SELECT plugin_id, version FROM plugin_migrations WHERE plugin_id = 'demo-roadmap'",
          )
          .all(),
      ).toEqual([{ plugin_id: "demo-roadmap", version: 1 }]);
    } finally {
      targetRollback.close();
      targetSuccess.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("M3 Batch 9: copies confined attachments, blocks traversal/symlink escapes, supports dry-run, and cleans up on EEXIST", () => {
    const dir = mkdtempSync(join(tmpdir(), "agentx-v1-att-"));
    const v1Path = join(dir, "v1.db");
    const srcAttDir = join(dir, "v1-attachments");
    const outsideFile = join(dir, "secret.txt");
    writeFileSync(outsideFile, "TOP_SECRET", "utf8");

    mkdirSync(join(srcAttDir, "org_1/thread/thr_1/msg_1"), { recursive: true });
    const fileA = join(srcAttDir, "org_1/thread/thr_1/msg_1/a.txt");
    const fileB = join(srcAttDir, "org_1/thread/thr_1/msg_1/b.txt");
    const fileC = join(srcAttDir, "org_1/thread/thr_1/msg_1/c.txt");
    const symlinkEscape = join(srcAttDir, "org_1/thread/thr_1/msg_1/escape.txt");
    writeFileSync(fileA, "hello-a", "utf8");
    writeFileSync(fileB, "hello-b", "utf8");
    writeFileSync(fileC, "hello-c", "utf8");
    symlinkSync(outsideFile, symlinkEscape);

    createV1FixtureDb(v1Path);
    const db = new Database(v1Path);
    db.exec(`
      CREATE TABLE message_attachments (
        id TEXT PRIMARY KEY, message_id TEXT NOT NULL, org_id TEXT NOT NULL,
        conversation_type TEXT NOT NULL, conversation_id TEXT NOT NULL,
        filename TEXT NOT NULL, content_type TEXT NOT NULL, kind TEXT NOT NULL,
        size_bytes INTEGER NOT NULL, storage_path TEXT NOT NULL, created_at TEXT NOT NULL
      );
    `);
    const insertAtt = db.query(
      "INSERT INTO message_attachments VALUES (?, 'msg_1', 'org_1', 'thread', 'thr_1', ?, 'text/plain', 'text', 7, ?, '2026-01-01T00:01:00Z')",
    );
    insertAtt.run("att_rel", "a.txt", "org_1/thread/thr_1/msg_1/a.txt");
    insertAtt.run("att_pref", "b.txt", ".agentx/attachments/org_1/thread/thr_1/msg_1/b.txt");
    insertAtt.run("att_abs", "c.txt", fileC);
    insertAtt.run("att_sym", "escape.txt", "org_1/thread/thr_1/msg_1/escape.txt");
    insertAtt.run("att_trav", "trav.txt", "../secret.txt");
    insertAtt.run("att_miss", "missing.txt", "org_1/thread/thr_1/msg_1/missing.txt");
    db.close();

    const v2Dir = join(dir, "v2-data");
    const v2Path = join(v2Dir, "agentx.db");

    try {
      // Overlapping attachment dirs refused
      expect(() =>
        migrateV1DatabaseFile({
          v1Path,
          toPath: v2Path,
          attachmentsDir: srcAttDir,
          toAttachmentsDir: srcAttDir,
        }),
      ).toThrow(/overlaps/i);

      // Dry-run validates and counts without creating v2Dir or copying files
      const dry = migrateV1DatabaseFile({
        v1Path,
        dryRun: true,
        attachmentsDir: srcAttDir,
      });
      expect(dry.attachments).toEqual({ copied: 0, wouldCopy: 3, missing: 1, skipped: 2 });
      expect(existsSync(v2Dir)).toBe(false);

      // Concurrent EEXIST cleans up staged attachments
      const raceDir = join(dir, "v2-race");
      const racePath = join(raceDir, "agentx.db");
      expect(() =>
        migrateV1DatabaseFile({
          v1Path,
          toPath: racePath,
          attachmentsDir: srcAttDir,
          onBeforePublish: () => {
            const c = new Database(racePath, { create: true });
            c.close();
          },
        }),
      ).toThrow(/already exists/i);
      expect(existsSync(join(raceDir, "attachments"))).toBe(false);
      expect(readdirSync(raceDir).filter((n) => n.includes(".migrating-"))).toEqual([]);

      // Real migration copies the 3 confined files and rewrites storage_path to normalized relative paths
      const report = migrateV1DatabaseFile({
        v1Path,
        toPath: v2Path,
        attachmentsDir: srcAttDir,
      });
      expect(report.attachments).toEqual({ copied: 3, wouldCopy: 3, missing: 1, skipped: 2 });
      expect(readFileSync(join(v2Dir, "attachments/org_1/thread/thr_1/msg_1/a.txt"), "utf8")).toBe(
        "hello-a",
      );
      expect(readFileSync(join(v2Dir, "attachments/org_1/thread/thr_1/msg_1/b.txt"), "utf8")).toBe(
        "hello-b",
      );
      expect(readFileSync(join(v2Dir, "attachments/org_1/thread/thr_1/msg_1/c.txt"), "utf8")).toBe(
        "hello-c",
      );
      expect(existsSync(join(v2Dir, "attachments/org_1/thread/thr_1/msg_1/escape.txt"))).toBe(
        false,
      );

      const verifyDb = openKernelDatabase(v2Path);
      try {
        const rows = verifyDb.sqlite
          .query("SELECT id, storage_path FROM attachments ORDER BY id")
          .all() as Array<{ id: string; storage_path: string }>;
        expect(rows.find((r) => r.id === "att_abs")?.storage_path).toBe(
          "org_1/thread/thr_1/msg_1/c.txt",
        );
        expect(rows.find((r) => r.id === "att_pref")?.storage_path).toBe(
          "org_1/thread/thr_1/msg_1/b.txt",
        );
      } finally {
        verifyDb.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("M3 Batch 9 R1 P1 & P2: re-roots historical absolute v1 attachment paths into backup --attachments-dir, rejects non-empty target dirs cleanly for retry, and warns on custom --to-attachments-dir", () => {
    const dir = mkdtempSync(join(tmpdir(), "agentx-v1-backup-att-"));
    const v1Path = join(dir, "backup-v1.db");
    const origAttRoot = join(dir, "orig-home/.agentx/attachments");
    const backupAttRoot = join(dir, "backup/attachments");
    const outsideSecret = join(dir, "secret.txt");
    writeFileSync(outsideSecret, "OUTSIDE_SECRET", "utf8");

    const origFile = join(origAttRoot, "org_1/thread/thr_1/msg_1/note.txt");
    const backupFile = join(backupAttRoot, "org_1/thread/thr_1/msg_1/note.txt");
    mkdirSync(join(origAttRoot, "org_1/thread/thr_1/msg_1"), { recursive: true });
    mkdirSync(join(backupAttRoot, "org_1/thread/thr_1/msg_1"), { recursive: true });
    writeFileSync(origFile, "ORIGINAL_STALE_CONTENT", "utf8");
    writeFileSync(backupFile, "BACKUP_AUTHORITATIVE_CONTENT", "utf8");

    // Also include a symlink inside backup pointing outside -> must still be rejected
    symlinkSync(outsideSecret, join(backupAttRoot, "org_1/thread/thr_1/msg_1/leak.txt"));

    createV1FixtureDb(v1Path);
    const db = new Database(v1Path);
    db.exec(`
      CREATE TABLE message_attachments (
        id TEXT PRIMARY KEY, message_id TEXT NOT NULL, org_id TEXT NOT NULL,
        conversation_type TEXT NOT NULL, conversation_id TEXT NOT NULL,
        filename TEXT NOT NULL, content_type TEXT NOT NULL, kind TEXT NOT NULL,
        size_bytes INTEGER NOT NULL, storage_path TEXT NOT NULL, created_at TEXT NOT NULL
      );
    `);
    const insertAtt = db.query(
      "INSERT INTO message_attachments VALUES (?, 'msg_1', 'org_1', 'thread', 'thr_1', ?, 'text/plain', 'text', 28, ?, '2026-01-01T00:01:00Z')",
    );
    // DB stores absolute path pointing to original home directory, NOT backup directory
    insertAtt.run("att_backup", "note.txt", origFile);
    insertAtt.run("att_leak", "leak.txt", join(origAttRoot, "org_1/thread/thr_1/msg_1/leak.txt"));
    insertAtt.run("att_outside", "secret.txt", outsideSecret);
    db.close();

    try {
      // 1) Dry-run while original dir still exists: re-roots into backup dir, rejects leak + outside
      const dryReport = migrateV1DatabaseFile({
        v1Path,
        dryRun: true,
        attachmentsDir: backupAttRoot,
      });
      expect(dryReport.attachments).toEqual({ copied: 0, wouldCopy: 1, missing: 0, skipped: 2 });

      // 2) Real migration while original dir still exists: MUST copy BACKUP content, not ORIGINAL
      const v2Dir1 = join(dir, "v2-orig-present");
      const v2Db1 = join(v2Dir1, "agentx.db");
      const r1 = migrateV1DatabaseFile({
        v1Path,
        toPath: v2Db1,
        attachmentsDir: backupAttRoot,
      });
      expect(r1.attachments).toEqual({ copied: 1, wouldCopy: 1, missing: 0, skipped: 2 });
      expect(
        readFileSync(join(v2Dir1, "attachments/org_1/thread/thr_1/msg_1/note.txt"), "utf8"),
      ).toBe("BACKUP_AUTHORITATIVE_CONTENT");
      expect(existsSync(join(v2Dir1, "attachments/org_1/thread/thr_1/msg_1/leak.txt"))).toBe(false);

      // 3) Real migration AFTER original dir is removed: STILL copies BACKUP content cleanly
      rmSync(join(dir, "orig-home"), { recursive: true, force: true });
      const v2Dir2 = join(dir, "v2-orig-removed");
      const v2Db2 = join(v2Dir2, "agentx.db");
      const r2 = migrateV1DatabaseFile({
        v1Path,
        toPath: v2Db2,
        attachmentsDir: backupAttRoot,
      });
      expect(r2.attachments).toEqual({ copied: 1, wouldCopy: 1, missing: 0, skipped: 2 });
      expect(
        readFileSync(join(v2Dir2, "attachments/org_1/thread/thr_1/msg_1/note.txt"), "utf8"),
      ).toBe("BACKUP_AUTHORITATIVE_CONTENT");

      // 4) P2 #1: Non-empty target attachments dir or blocking file rejects BEFORE publishing DB; clearing lets retry succeed
      const conflictDir = join(dir, "v2-conflict");
      const conflictDb = join(conflictDir, "agentx.db");
      const conflictAtt = join(conflictDir, "attachments");
      mkdirSync(conflictAtt, { recursive: true });
      writeFileSync(join(conflictAtt, "existing.txt"), "preexisting", "utf8");
      expect(() =>
        migrateV1DatabaseFile({
          v1Path,
          toPath: conflictDb,
          attachmentsDir: backupAttRoot,
        }),
      ).toThrow(/not empty/i);
      expect(existsSync(conflictDb)).toBe(false);

      // Clear conflict and retry exact same command -> succeeds!
      rmSync(conflictAtt, { recursive: true, force: true });
      const rRetry = migrateV1DatabaseFile({
        v1Path,
        toPath: conflictDb,
        attachmentsDir: backupAttRoot,
      });
      expect(rRetry.attachments.copied).toBe(1);
      expect(existsSync(conflictDb)).toBe(true);

      // 5) P2 #2: Custom --to-attachments-dir emits clear runtime/MCP path warning
      const customDir = join(dir, "v2-custom");
      const customDb = join(customDir, "agentx.db");
      const customAtt = join(customDir, "custom-files");
      const rCustom = migrateV1DatabaseFile({
        v1Path,
        toPath: customDb,
        attachmentsDir: backupAttRoot,
        toAttachmentsDir: customAtt,
      });
      expect(rCustom.attachments.copied).toBe(1);
      expect(rCustom.warnings.some((w) => w.includes("<data-dir>/attachments"))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
