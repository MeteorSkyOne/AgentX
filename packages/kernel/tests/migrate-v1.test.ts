import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openKernelDatabase } from "../src/db/database.ts";
import { migrateV1Core } from "../src/migrate-v1.ts";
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
});
