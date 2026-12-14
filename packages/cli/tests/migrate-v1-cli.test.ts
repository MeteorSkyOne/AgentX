import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { MigrateV1Report } from "@agentx/kernel";
import { assembleAgentX, runCli } from "../src/cli.ts";

// Minimal valid 1x1 PNG binary
const TINY_PNG = Buffer.from(
  "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000000020001e221bc330000000049454e44ae426082",
  "hex",
);

async function buildFullV1Fixture(
  v1DbPath: string,
  srcAttachmentsDir: string,
  outsideSecretPath: string,
): Promise<void> {
  const migrationsDir = resolve(process.cwd(), "legacy/internal/store/sqlite/migrations");
  const sqlFiles = readdirSync(migrationsDir)
    .filter((f) => f.endsWith(".sql"))
    .sort();
  expect(sqlFiles.length).toBeGreaterThanOrEqual(20);

  const db = new Database(v1DbPath, { create: true });
  db.exec("PRAGMA foreign_keys = ON;");
  for (const file of sqlFiles) {
    const raw = readFileSync(join(migrationsDir, file), "utf8");
    const upSql = raw.split("-- +goose Down")[0] ?? raw;
    db.exec(upSql);
  }

  const passwordHash = await Bun.password.hash("v1-full-pass!", { algorithm: "bcrypt", cost: 4 });
  db.query(
    "INSERT INTO users (id, username, display_name, password_hash, password_updated_at, created_at) VALUES (?, ?, ?, ?, ?, ?)",
  ).run(
    "usr_v1",
    "v1owner",
    "V1 Owner",
    passwordHash,
    "2026-01-01T00:00:00Z",
    "2026-01-01T00:00:00Z",
  );

  // Create physical attachment files + symlink escape
  const attSubdir = join(srcAttachmentsDir, "org_v1/thread/thr_v1/msg_u1");
  mkdirSync(attSubdir, { recursive: true });
  writeFileSync(join(attSubdir, "shot.png"), TINY_PNG);
  writeFileSync(join(attSubdir, "spec.txt"), "Hello migrated v1 attachment!\n", "utf8");
  writeFileSync(outsideSecretPath, "DO_NOT_COPY", "utf8");
  symlinkSync(outsideSecretPath, join(attSubdir, "leak.txt"));

  db.exec(`
    INSERT INTO api_sessions VALUES ('legacy_tok_1', 'usr_v1', '2026-01-01T00:00:00Z', '2027-01-01T00:00:00Z');
    INSERT INTO user_preferences VALUES ('usr_v1', 1, 1, 1, '2026-01-01T00:00:00Z', '2026-01-02T00:00:00Z');
    INSERT INTO organizations VALUES ('org_v1', 'Legacy Org', '2026-01-01T00:00:00Z');
    INSERT INTO organizations VALUES ('org_disabled_wh', 'Disabled WH Org', '2026-01-01T00:00:00Z');
    INSERT INTO memberships VALUES ('org_v1', 'usr_v1', 'owner', '2026-01-01T00:00:00Z');
    INSERT INTO workspaces VALUES ('wks_v1', 'org_v1', 'local', 'Repo', '/tmp/v1-repo', 'usr_v1', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
    INSERT INTO projects VALUES ('prj_v1', 'org_v1', 'AgentX Legacy', 'wks_v1', 'usr_v1', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
    INSERT INTO channels (id, org_id, project_id, type, name, team_max_batches, team_max_runs, created_at, updated_at)
      VALUES ('chn_forum', 'org_v1', 'prj_v1', 'thread', 'rfc-forum', 5, 11, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
    INSERT INTO channels (id, org_id, project_id, type, name, team_max_batches, team_max_runs, created_at, updated_at)
      VALUES ('chn_text', 'org_v1', 'prj_v1', 'text', 'general', 3, 8, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
    INSERT INTO threads (id, org_id, project_id, channel_id, title, created_by, created_at, updated_at)
      VALUES ('thr_v1', 'org_v1', 'prj_v1', 'chn_forum', 'Migrate v1 thread', 'usr_v1', '2026-01-01T00:00:00Z', '2026-01-01T00:05:00Z');

    INSERT INTO bot_users VALUES ('bot_claude', 'org_v1', 'Claude v1', '2026-01-01T00:00:00Z');
    INSERT INTO bot_users VALUES ('bot_codex', 'org_v1', 'Codex v1', '2026-01-01T00:00:00Z');
    INSERT INTO bot_users VALUES ('bot_custom', 'org_v1', 'Custom v1', '2026-01-01T00:00:00Z');
    INSERT INTO bot_users VALUES ('bot_gone', 'org_v1', 'Retired Bot', '2026-01-01T00:00:00Z');

    INSERT INTO agents (id, org_id, bot_user_id, kind, name, handle, description, system_prompt, system_prompt_mode, model, effort, config_workspace_id, default_workspace_id, enabled, fast_mode, yolo_mode, env_json, created_at, updated_at)
      VALUES ('agt_claude', 'org_v1', 'bot_claude', 'claude-persistent', 'Claude', 'claude', 'desc', 'prompt', 'append', 'claude-sonnet-4-6', 'high', 'wks_v1', 'wks_v1', 1, 1, 0, '{}', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
    INSERT INTO agents (id, org_id, bot_user_id, kind, name, handle, description, system_prompt, system_prompt_mode, model, effort, config_workspace_id, default_workspace_id, enabled, fast_mode, yolo_mode, env_json, created_at, updated_at)
      VALUES ('agt_codex', 'org_v1', 'bot_codex', 'codex-persistent', 'Codex', 'codex', '', '', 'append', 'gpt-5-codex', 'medium', 'wks_v1', 'wks_v1', 1, 0, 1, '{}', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
    INSERT INTO agents (id, org_id, bot_user_id, kind, name, handle, description, system_prompt, system_prompt_mode, model, effort, config_workspace_id, default_workspace_id, enabled, fast_mode, yolo_mode, env_json, created_at, updated_at)
      VALUES ('agt_custom', 'org_v1', 'bot_custom', 'my-custom-runtime', 'Custom', 'custom', '', '', 'append', '', '', 'wks_v1', 'wks_v1', 1, 0, 0, '{}', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');

    INSERT INTO channel_agents VALUES ('chn_forum', 'agt_claude', 'wks_v1', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
    INSERT INTO thread_agents VALUES ('thr_v1', 'agt_codex', '2026-01-01T00:00:00Z');
    INSERT INTO conversation_bindings VALUES ('cb_text', 'org_v1', 'channel', 'chn_text', 'agt_claude', 'wks_v1', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');

    INSERT INTO messages (id, org_id, conversation_type, conversation_id, sender_type, sender_id, kind, body, metadata_json, reply_to_message_id, created_at)
      VALUES ('msg_u1', 'org_v1', 'thread', 'thr_v1', 'user', 'usr_v1', 'text', 'Check attachments', '{}', '', '2026-01-01T00:01:00Z');
    INSERT INTO messages (id, org_id, conversation_type, conversation_id, sender_type, sender_id, kind, body, metadata_json, reply_to_message_id, created_at)
      VALUES ('msg_a1', 'org_v1', 'thread', 'thr_v1', 'bot', 'bot_claude', 'text', 'Looks great', '{}', 'msg_u1', '2026-01-01T00:02:00Z');
    INSERT INTO messages (id, org_id, conversation_type, conversation_id, sender_type, sender_id, kind, body, metadata_json, reply_to_message_id, created_at)
      VALUES ('msg_s1', 'org_v1', 'thread', 'thr_v1', 'bot', 'bot_gone', 'text', 'Historical note', '{}', '', '2026-01-01T00:03:00Z');

    INSERT INTO message_attachments VALUES ('att_png', 'msg_u1', 'org_v1', 'thread', 'thr_v1', 'shot.png', 'image/png', 'image', ${TINY_PNG.byteLength}, '.agentx/attachments/org_v1/thread/thr_v1/msg_u1/shot.png', '2026-01-01T00:01:00Z');
    INSERT INTO message_attachments VALUES ('att_txt', 'msg_u1', 'org_v1', 'thread', 'thr_v1', 'spec.txt', 'text/plain', 'text', 30, 'org_v1/thread/thr_v1/msg_u1/spec.txt', '2026-01-01T00:01:00Z');
    INSERT INTO message_attachments VALUES ('att_sym', 'msg_u1', 'org_v1', 'thread', 'thr_v1', 'leak.txt', 'text/plain', 'text', 11, 'org_v1/thread/thr_v1/msg_u1/leak.txt', '2026-01-01T00:01:00Z');
    INSERT INTO message_attachments VALUES ('att_miss', 'msg_u1', 'org_v1', 'thread', 'thr_v1', 'gone.txt', 'text/plain', 'text', 10, 'org_v1/thread/thr_v1/msg_u1/gone.txt', '2026-01-01T00:01:00Z');

    INSERT INTO agent_sessions (id, agent_id, conversation_type, conversation_id, provider_session_id, status, updated_at)
      VALUES ('as_1', 'agt_claude', 'thread', 'thr_v1', 'prov_sess_1', 'active', '2026-01-01T00:02:00Z');

    INSERT INTO roadmap_stages VALUES ('stg_1', 'org_v1', 'prj_v1', 'M1 Core', 'Foundation', 'completed', 0, '2026-01-01T00:00:00Z', '2026-01-02T00:00:00Z');
    INSERT INTO roadmap_stages VALUES ('stg_2', 'org_v1', 'prj_v1', 'M3 Ecosystem', 'Plugins', 'active', 1, '2026-01-03T00:00:00Z', '2026-01-04T00:00:00Z');
    INSERT INTO roadmap_tasks VALUES ('rt_1', 'org_v1', 'stg_1', 'Ship kernel', 'Done', 1, 0, '2026-01-01T00:00:00Z', '2026-01-02T00:00:00Z');
    INSERT INTO roadmap_tasks VALUES ('rt_2', 'org_v1', 'stg_2', 'Finish migrate-v1', 'In progress', 0, 0, '2026-01-03T00:00:00Z', '2026-01-04T00:00:00Z');

    INSERT INTO scheduled_tasks (
      id, org_id, project_id, name, kind, enabled, schedule, timezone,
      conversation_type, conversation_id, agent_id, workspace_id,
      prompt, command, timeout_seconds, created_by,
      last_run_id, last_run_status, last_run_at, last_finished_at, next_run_at,
      created_at, updated_at, fresh_context, post_title, notify
    ) VALUES (
      'st_enabled', 'org_v1', 'prj_v1', 'Morning Digest', 'forum_post', 1, '0 9 * * *', 'UTC',
      'channel', 'chn_forum', 'agt_claude', 'wks_v1',
      'Summarize yesterday', '', 300, 'usr_v1',
      'str_1', 'completed', '2026-01-02T09:00:00Z', '2026-01-02T09:00:20Z', '2026-01-03T09:00:00Z',
      '2026-01-01T00:00:00Z', '2026-01-02T09:00:20Z', 1, 'Digest', 0
    );
    INSERT INTO scheduled_task_runs (
      id, task_id, org_id, project_id, kind, trigger, scheduled_for,
      started_at, finished_at, status, error, exit_code, stdout, stderr,
      output_truncated, message_id, thread_id
    ) VALUES (
      'str_1', 'st_enabled', 'org_v1', 'prj_v1', 'forum_post', 'scheduled', '2026-01-02T09:00:00Z',
      '2026-01-02T09:00:01Z', '2026-01-02T09:00:20Z', 'completed', '', 0, 'ok', '', 0, 'msg_a1', 'thr_v1'
    );

    INSERT INTO agent_run_metrics (
      run_id, org_id, project_id, channel_id, thread_id,
      conversation_type, conversation_id, message_id, response_message_id,
      agent_id, agent_name, provider, model, status,
      started_at, first_token_at, completed_at, ttft_ms, duration_ms, tps,
      input_tokens, cached_input_tokens, cache_creation_input_tokens, cache_read_input_tokens,
      output_tokens, reasoning_output_tokens, total_tokens,
      cache_hit_rate, total_cost_usd, raw_usage_json, created_at
    ) VALUES (
      'run_m1', 'org_v1', 'prj_v1', 'chn_forum', 'thr_v1',
      'thread', 'thr_v1', 'msg_u1', 'msg_a1',
      'agt_claude', 'Claude', 'claude-persistent', 'claude-sonnet-4-6', 'completed',
      '2026-01-01T00:01:00Z', '2026-01-01T00:01:00.400Z', '2026-01-01T00:01:02.000Z', 400, 2000, 50.0,
      120, 0, NULL, 60, 100, NULL, 220, 0.5, 0, '{"input":120}', '2026-01-01T00:01:02.000Z'
    );

    INSERT INTO notification_settings VALUES ('org_v1', 1, 'https://hooks.example.com/v1', 'v1_super_secret', '2026-01-01T00:00:00Z', '2026-01-02T00:00:00Z');
    INSERT INTO notification_settings VALUES ('org_disabled_wh', 0, 'https://hooks.example.com/off', 'ignored', '2026-01-01T00:00:00Z', '2026-01-02T00:00:00Z');
  `);

  db.close();
}

describe("agentx migrate-v1 full CLI & server integration (M3 Batch 9)", () => {
  test("handles --help, missing args, and unknown options cleanly", async () => {
    let out = "";
    let err = "";
    const helpCode = await runCli(["migrate-v1", "--help"], {
      writeOut: (s) => {
        out += s;
      },
      writeErr: (s) => {
        err += s;
      },
    });
    expect(helpCode).toBe(0);
    expect(out).toContain("--attachments-dir");
    expect(out).toContain("--core-only");
    expect(err).toBe("");

    err = "";
    const badFlagCode = await runCli(["migrate-v1", "foo.db", "--bogus"], {
      writeOut: () => {},
      writeErr: (s) => {
        err += s;
      },
    });
    expect(badFlagCode).toBe(2);
    expect(err).toContain("Unknown option: --bogus");
  });

  test("migrates full 20-migration v1 DB + all 4 business plugins + attachments, boots full v2 kernel, serves HTTP APIs & MCP get_attachment", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agentx-b9-full-"));
    const v1Path = join(dir, "v1.db");
    const srcAttDir = join(dir, "v1-attachments");
    const outsideSecret = join(dir, "outside.txt");
    const v2DataDir = join(dir, "v2-data");
    const v2DbPath = join(v2DataDir, "agentx.db");

    await buildFullV1Fixture(v1Path, srcAttDir, outsideSecret);
    const v1BeforeBytes = readFileSync(v1Path);

    try {
      // 1) --dry-run full migration (core + 4 plugins + attachments) writes ZERO files
      let dryOut = "";
      let dryErr = "";
      const dryCode = await runCli(
        ["migrate-v1", v1Path, "--dry-run", "--attachments-dir", srcAttDir],
        {
          writeOut: (s) => {
            dryOut += s;
          },
          writeErr: (s) => {
            dryErr += s;
          },
        },
      );
      expect(dryCode).toBe(0);
      expect(dryErr).toBe("");
      const dryReport = JSON.parse(dryOut) as MigrateV1Report;
      expect(dryReport.dryRun).toBe(true);
      expect(dryReport.coreOnly).toBe(false);
      expect(dryReport.counts.users).toBe(1);
      expect(dryReport.counts.agents).toBe(3);
      expect(dryReport.counts.messages).toBe(3);
      expect(dryReport.counts.attachments).toBe(4);
      expect(dryReport.pluginCounts).toEqual({
        roadmap: { stages: 2, tasks: 2 },
        "scheduled-tasks": { tasks: 1, runs: 1 },
        metrics: { runs: 1 },
        notifications: { channels: 1 },
      });
      expect(dryReport.attachments).toEqual({ copied: 0, wouldCopy: 2, missing: 1, skipped: 1 });
      expect(dryReport.skipped).toEqual({ apiSessions: 1, agentSessions: 1 });
      expect(dryReport.warnings.some((w) => w.includes("Deferred v1 table"))).toBe(false);
      expect(dryReport.warnings.some((w) => w.includes("my-custom-runtime"))).toBe(true);
      expect(existsSync(v2DataDir)).toBe(false);

      // 2) --core-only --dry-run skips plugin tables and reports deferred warnings
      let coreOut = "";
      const coreCode = await runCli(["migrate-v1", v1Path, "--dry-run", "--core-only"], {
        writeOut: (s) => {
          coreOut += s;
        },
        writeErr: () => {},
      });
      expect(coreCode).toBe(0);
      const coreReport = JSON.parse(coreOut) as MigrateV1Report;
      expect(coreReport.coreOnly).toBe(true);
      expect(coreReport.pluginCounts).toEqual({});
      expect(coreReport.warnings.some((w) => w.includes("roadmap_stages"))).toBe(true);
      expect(coreReport.warnings.some((w) => w.includes("scheduled_tasks"))).toBe(true);

      // 3) Full real migration
      let runOut = "";
      let runErr = "";
      const runCode = await runCli(
        ["migrate-v1", v1Path, "--to", v2DbPath, "--attachments-dir", srcAttDir],
        {
          writeOut: (s) => {
            runOut += s;
          },
          writeErr: (s) => {
            runErr += s;
          },
        },
      );
      expect(runCode).toBe(0);
      expect(runErr).toBe("");
      const runReport = JSON.parse(runOut) as MigrateV1Report;
      expect(runReport.dryRun).toBe(false);
      expect(runReport.attachments).toEqual({ copied: 2, wouldCopy: 2, missing: 1, skipped: 1 });

      // Source v1 DB must remain byte-for-byte untouched
      expect(Buffer.compare(readFileSync(v1Path), v1BeforeBytes)).toBe(0);

      // 4) Boot full v2 AgentX kernel with ALL built-in plugins on migrated DB
      const kernel = await assembleAgentX({ dbPath: v2DbPath, dataDir: v2DataDir });
      try {
        const startRes = await kernel.start();
        expect(startRes.failed).toEqual([]);

        // Login with v1 bcrypt password
        const loginResp = await kernel.httpApp.request("/api/core/auth/login", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ username: "v1owner", password: "v1-full-pass!" }),
        });
        expect(loginResp.status).toBe(200);
        const loginJson = (await loginResp.json()) as { token: string; user: { id: string } };
        expect(loginJson.user.id).toBe("usr_v1");
        const authHeaders = { authorization: `Bearer ${loginJson.token}` };

        // Core: /api/core/me + messages + bot->agent + orphan->system + agents
        const meResp = await kernel.httpApp.request("/api/core/me", { headers: authHeaders });
        expect(meResp.status).toBe(200);

        const msgsResp = await kernel.httpApp.request(
          "/api/core/conversations/thread/thr_v1/messages",
          {
            headers: authHeaders,
          },
        );
        expect(msgsResp.status).toBe(200);
        const msgsJson = (await msgsResp.json()) as Array<{
          id: string;
          senderType: string;
          senderId: string;
          replyToId: string | null;
          metadata: Record<string, unknown>;
          attachments: Array<{ id: string; filename: string }>;
        }>;
        expect(msgsJson).toHaveLength(3);
        expect(msgsJson[0]?.attachments).toHaveLength(4);
        expect(msgsJson[1]?.senderType).toBe("agent");
        expect(msgsJson[1]?.senderId).toBe("agt_claude");
        expect(msgsJson[1]?.replyToId).toBe("msg_u1");
        expect(msgsJson[2]?.senderType).toBe("system");
        expect(msgsJson[2]?.metadata.legacy_bot_name).toBe("Retired Bot");

        // Plugin 1: Roadmap HTTP API
        const roadmapResp = await kernel.httpApp.request("/api/plugins/roadmap/projects/prj_v1", {
          headers: authHeaders,
        });
        expect(roadmapResp.status).toBe(200);
        const roadmapJson = (await roadmapResp.json()) as {
          stages: Array<{
            stage: { id: string; status: string };
            tasks: Array<{ completed: boolean }>;
          }>;
        };
        expect(roadmapJson.stages).toHaveLength(2);
        expect(roadmapJson.stages[0]?.stage.status).toBe("completed");
        expect(roadmapJson.stages[0]?.tasks[0]?.completed).toBe(true);
        expect(roadmapJson.stages[1]?.stage.status).toBe("active");
        expect(roadmapJson.stages[1]?.tasks[0]?.completed).toBe(false);

        // Plugin 2: Scheduled Tasks HTTP API (ALL migrated tasks MUST be disabled!)
        const tasksResp = await kernel.httpApp.request(
          "/api/plugins/scheduled-tasks/projects/prj_v1/tasks",
          { headers: authHeaders },
        );
        expect(tasksResp.status).toBe(200);
        const tasksJson = (await tasksResp.json()) as {
          tasks: Array<{
            id: string;
            enabled: boolean;
            nextRunAt: number | null;
            freshContext: boolean;
          }>;
        };
        expect(tasksJson.tasks).toHaveLength(1);
        expect(tasksJson.tasks[0]?.id).toBe("st_enabled");
        expect(tasksJson.tasks[0]?.enabled).toBe(false);
        expect(tasksJson.tasks[0]?.nextRunAt).toBeNull();
        expect(tasksJson.tasks[0]?.freshContext).toBe(true);

        const runsResp = await kernel.httpApp.request(
          "/api/plugins/scheduled-tasks/tasks/st_enabled/runs",
          { headers: authHeaders },
        );
        expect(runsResp.status).toBe(200);
        const runsJson = (await runsResp.json()) as {
          runs: Array<{ id: string; threadId: string | null; messageId: string | null }>;
        };
        expect(runsJson.runs).toHaveLength(1);
        expect(runsJson.runs[0]?.threadId).toBe("thr_v1");
        expect(runsJson.runs[0]?.messageId).toBe("msg_a1");

        // Plugin 3: Metrics HTTP API
        const metricsResp = await kernel.httpApp.request("/api/plugins/metrics/projects/prj_v1", {
          headers: authHeaders,
        });
        expect(metricsResp.status).toBe(200);
        const metricsJson = (await metricsResp.json()) as {
          metrics: Array<{
            runId: string;
            provider: string;
            totalTokens: number;
            totalCostUsd: number | null;
            reasoningOutputTokens: number | null;
          }>;
          overview: { totalRuns: number; totalTokens: number | null };
        };
        expect(metricsJson.overview.totalRuns).toBe(1);
        expect(metricsJson.overview.totalTokens).toBe(220);
        expect(metricsJson.metrics[0]?.provider).toBe("claude");
        expect(metricsJson.metrics[0]?.totalCostUsd).toBe(0);
        expect(metricsJson.metrics[0]?.reasoningOutputTokens).toBeNull();

        // Plugin 4: Notifications HTTP API (enabled v1 webhook imported disabled & secret redacted!)
        const notifResp = await kernel.httpApp.request(
          "/api/plugins/notifications/orgs/org_v1/channels",
          { headers: authHeaders },
        );
        expect(notifResp.status).toBe(200);
        const notifBodyText = await notifResp.text();
        expect(notifBodyText).not.toContain("v1_super_secret");
        const notifJson = JSON.parse(notifBodyText) as {
          channels: Array<{
            id: string;
            type: string;
            enabled: boolean;
            url: string;
            secretConfigured: boolean;
          }>;
        };
        expect(notifJson.channels).toHaveLength(1);
        expect(notifJson.channels[0]?.type).toBe("webhook");
        expect(notifJson.channels[0]?.enabled).toBe(false);
        expect(notifJson.channels[0]?.url).toBe("https://hooks.example.com/v1");
        expect(notifJson.channels[0]?.secretConfigured).toBe(true);

        // Plugin 5: MCP Bridge reads migrated thread & copied PNG + text attachments!
        const getPostTool = kernel.mcp.get("get_post");
        const getAttTool = kernel.mcp.get("get_attachment");
        expect(getPostTool).toBeDefined();
        expect(getAttTool).toBeDefined();

        const postRes = (await getPostTool?.execute(
          { post_id: "thr_v1" },
          { orgId: "org_v1", projectId: "prj_v1" },
        )) as { isError?: boolean; content: Array<{ type: string; text?: string }> };
        expect(postRes.isError).toBeFalsy();
        expect(postRes.content[0]?.text).toContain("Migrate v1 thread");
        expect(postRes.content[0]?.text).toContain("att_png");

        const pngRes = (await getAttTool?.execute(
          { post_id: "thr_v1", attachment_id: "att_png" },
          { orgId: "org_v1", projectId: "prj_v1" },
        )) as {
          isError?: boolean;
          content: Array<{ type: string; mimeType?: string; data?: string }>;
        };
        expect(pngRes.isError).toBeFalsy();
        expect(pngRes.content[1]?.type).toBe("image");
        expect(pngRes.content[1]?.mimeType).toBe("image/png");
        expect(pngRes.content[1]?.data).toBe(TINY_PNG.toString("base64"));

        const txtRes = (await getAttTool?.execute(
          { post_id: "thr_v1", attachment_id: "att_txt" },
          { orgId: "org_v1", projectId: "prj_v1" },
        )) as { isError?: boolean; content: Array<{ type: string; text?: string }> };
        expect(txtRes.isError).toBeFalsy();
        expect(txtRes.content[0]?.text).toContain("Hello migrated v1 attachment!");

        // Escaped symlink attachment must NOT have been copied and must return MCP error
        const symRes = (await getAttTool?.execute(
          { post_id: "thr_v1", attachment_id: "att_sym" },
          { orgId: "org_v1", projectId: "prj_v1" },
        )) as { isError?: boolean };
        expect(symRes.isError).toBe(true);
      } finally {
        await kernel.shutdown();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  test("R1 P1: migrates historical absolute v1 attachment paths from a relocated backup directory and serves backup bytes via MCP get_attachment", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agentx-b9-backup-mcp-"));
    const v1Path = join(dir, "backup/agentx.db");
    const origAttDir = join(dir, "old-home/.agentx/attachments");
    const backupAttDir = join(dir, "backup/attachments");
    const outsideSecret = join(dir, "outside.txt");
    mkdirSync(join(dir, "backup"), { recursive: true });

    await buildFullV1Fixture(v1Path, origAttDir, outsideSecret);

    // Copy original attachments to backup directory with distinct authoritative backup content
    const backupSubdir = join(backupAttDir, "org_v1/thread/thr_v1/msg_u1");
    mkdirSync(backupSubdir, { recursive: true });
    writeFileSync(join(backupSubdir, "shot.png"), TINY_PNG);
    writeFileSync(join(backupSubdir, "spec.txt"), "BACKUP_SPEC_CONTENT\n", "utf8");
    writeFileSync(join(origAttDir, "org_v1/thread/thr_v1/msg_u1/spec.txt"), "OLD_HOME_CONTENT\n");

    // Rewrite DB attachment rows to absolute paths pointing at old-home/.agentx/attachments/...
    const db = new Database(v1Path);
    db.query("UPDATE message_attachments SET storage_path = ? WHERE id = 'att_txt'").run(
      join(origAttDir, "org_v1/thread/thr_v1/msg_u1/spec.txt"),
    );
    db.query("UPDATE message_attachments SET storage_path = ? WHERE id = 'att_png'").run(
      join(origAttDir, "org_v1/thread/thr_v1/msg_u1/shot.png"),
    );
    db.close();

    try {
      for (const removeOrig of [false, true]) {
        if (removeOrig) {
          rmSync(join(dir, "old-home"), { recursive: true, force: true });
        }
        const v2DataDir = join(dir, removeOrig ? "v2-removed" : "v2-present");
        const v2DbPath = join(v2DataDir, "agentx.db");

        let out = "";
        let err = "";
        const code = await runCli(
          ["migrate-v1", v1Path, "--to", v2DbPath, "--attachments-dir", backupAttDir],
          {
            writeOut: (s) => {
              out += s;
            },
            writeErr: (s) => {
              err += s;
            },
          },
        );
        expect(code).toBe(0);
        expect(err).toBe("");
        const report = JSON.parse(out) as MigrateV1Report;
        expect(report.attachments.copied).toBe(2);

        const kernel = await assembleAgentX({ dbPath: v2DbPath, dataDir: v2DataDir });
        try {
          const started = await kernel.start();
          expect(started.failed).toEqual([]);
          const getAtt = kernel.mcp.get("get_attachment");
          expect(getAtt).toBeDefined();

          const txtRes = (await getAtt?.execute(
            { post_id: "thr_v1", attachment_id: "att_txt" },
            { orgId: "org_v1", projectId: "prj_v1" },
          )) as { isError?: boolean; content: Array<{ type: string; text?: string }> };
          expect(txtRes.isError).toBeFalsy();
          expect(txtRes.content[0]?.text).toContain("BACKUP_SPEC_CONTENT");
          expect(txtRes.content[0]?.text).not.toContain("OLD_HOME_CONTENT");

          const pngRes = (await getAtt?.execute(
            { post_id: "thr_v1", attachment_id: "att_png" },
            { orgId: "org_v1", projectId: "prj_v1" },
          )) as { isError?: boolean; content: Array<{ type: string; data?: string }> };
          expect(pngRes.isError).toBeFalsy();
          expect(pngRes.content[1]?.data).toBe(TINY_PNG.toString("base64"));
        } finally {
          await kernel.shutdown();
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);
});
