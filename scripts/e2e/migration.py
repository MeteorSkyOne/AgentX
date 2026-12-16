import base64
import json
import os
import sqlite3
import subprocess

from ui import BINARY, api_req, navigate, open_view


def prepare(tmp_dir):
    """Construct a legacy database, run the compiled migrator and retrieve an attachment over MCP."""
    repo_root = os.path.abspath(os.path.join(os.path.dirname(__file__), "../.."))
    migrations_dir = os.path.join(repo_root, "legacy", "internal", "store", "sqlite", "migrations")
    v1_db = os.path.join(tmp_dir, "v1.db")
    v1_att_dir = os.path.join(tmp_dir, "v1-attachments")
    v2_data_dir = os.path.join(tmp_dir, "v2-data")
    v2_db = os.path.join(v2_data_dir, "agentx.db")
    v1_ws = os.path.join(tmp_dir, "v1-ws")
    os.makedirs(v1_ws, exist_ok=True)

    tiny_png = bytes.fromhex(
        "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489"
        "0000000d49444154789c6360000000020001e221bc330000000049454e44ae426082"
    )
    att_subdir = os.path.join(v1_att_dir, "org_m", "thread", "thr_m", "msg_u1")
    os.makedirs(att_subdir, exist_ok=True)
    with open(os.path.join(att_subdir, "diagram.png"), "wb") as f:
        f.write(tiny_png)

    # Hash password with embedded Bun so test needs zero external Python bcrypt package
    hash_env = os.environ.copy()
    hash_env["BUN_BE_BUN"] = "1"
    hash_res = subprocess.run(
        [
            BINARY,
            "-e",
            "console.log(await Bun.password.hash('MigratePass123!', { algorithm: 'bcrypt', cost: 4 }))",
        ],
        env=hash_env,
        capture_output=True,
        text=True,
        timeout=15,
        check=True,
    )
    pw_hash = hash_res.stdout.strip()
    assert pw_hash.startswith("$2"), f"Unexpected bcrypt hash: {pw_hash!r}"

    # Build full 20-migration v1 DB
    conn = sqlite3.connect(v1_db)
    conn.execute("PRAGMA foreign_keys = ON;")
    sql_files = sorted(f for f in os.listdir(migrations_dir) if f.endswith(".sql"))
    assert len(sql_files) >= 20, f"Expected >=20 v1 migrations, got {len(sql_files)}"
    for fname in sql_files:
        with open(os.path.join(migrations_dir, fname), "r", encoding="utf-8") as f:
            up_sql = f.read().split("-- +goose Down")[0]
        conn.executescript(up_sql)

    conn.execute(
        "INSERT INTO users (id, username, display_name, password_hash, password_updated_at, created_at) VALUES (?, ?, ?, ?, ?, ?)",
        ("usr_m", "v1admin", "V1 Admin", pw_hash, "2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z"),
    )
    conn.executescript(
        f"""
        INSERT INTO user_preferences VALUES ('usr_m', 1, 1, 0, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
        INSERT INTO organizations VALUES ('org_m', 'Migrated Org', '2026-01-01T00:00:00Z');
        INSERT INTO memberships VALUES ('org_m', 'usr_m', 'owner', '2026-01-01T00:00:00Z');
        INSERT INTO workspaces VALUES ('wks_m', 'org_m', 'local', 'MainWS', '{v1_ws}', 'usr_m', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
        INSERT INTO projects VALUES ('prj_m', 'org_m', 'Migrated Project', 'wks_m', 'usr_m', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
        INSERT INTO channels (id, org_id, project_id, type, name, team_max_batches, team_max_runs, created_at, updated_at)
          VALUES ('chn_m', 'org_m', 'prj_m', 'thread', 'rfc-forum', 4, 9, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
        INSERT INTO threads (id, org_id, project_id, channel_id, title, created_by, created_at, updated_at)
          VALUES ('thr_m', 'org_m', 'prj_m', 'chn_m', 'Migrated v1 Post', 'usr_m', '2026-01-01T00:00:00Z', '2026-01-01T00:05:00Z');
        INSERT INTO bot_users VALUES ('bot_m', 'org_m', 'Claude Bot', '2026-01-01T00:00:00Z');
        INSERT INTO agents (id, org_id, bot_user_id, kind, name, handle, model, config_workspace_id, default_workspace_id, enabled, fast_mode, yolo_mode, env_json, created_at, updated_at)
          VALUES ('agt_m', 'org_m', 'bot_m', 'claude-persistent', 'Claude', 'claude', 'claude-sonnet-4-6', 'wks_m', 'wks_m', 1, 1, 0, '{{}}', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
        INSERT INTO channel_agents VALUES ('chn_m', 'agt_m', 'wks_m', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
        INSERT INTO messages (id, org_id, conversation_type, conversation_id, sender_type, sender_id, kind, body, metadata_json, reply_to_message_id, created_at)
          VALUES ('msg_u1', 'org_m', 'thread', 'thr_m', 'user', 'usr_m', 'text', 'Check v1 image', '{{}}', '', '2026-01-01T00:01:00Z');
        INSERT INTO messages (id, org_id, conversation_type, conversation_id, sender_type, sender_id, kind, body, metadata_json, reply_to_message_id, created_at)
          VALUES ('msg_a1', 'org_m', 'thread', 'thr_m', 'bot', 'bot_m', 'text', 'Migrated Claude reply', '{{}}', 'msg_u1', '2026-01-01T00:02:00Z');
        INSERT INTO message_attachments VALUES ('att_png', 'msg_u1', 'org_m', 'thread', 'thr_m', 'diagram.png', 'image/png', 'image', {len(tiny_png)}, 'attachments/org_m/thread/thr_m/msg_u1/diagram.png', '2026-01-01T00:01:00Z');
        INSERT INTO roadmap_stages VALUES ('stg_m', 'org_m', 'prj_m', 'V1 Milestone', 'Imported stage', 'active', 0, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
        INSERT INTO roadmap_tasks VALUES ('tsk_m', 'org_m', 'stg_m', 'Ship migrate-v1', 'Done', 1, 0, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
        INSERT INTO scheduled_tasks (
          id, org_id, project_id, name, kind, enabled, schedule, timezone,
          conversation_type, conversation_id, agent_id, workspace_id, prompt, command,
          timeout_seconds, created_by, created_at, updated_at, fresh_context, post_title, notify
        ) VALUES (
          'st_m', 'org_m', 'prj_m', 'Daily V1 Check', 'agent_prompt', 1, '0 9 * * *', 'UTC',
          'channel', 'chn_m', 'agt_m', 'wks_m', 'check status', '',
          300, 'usr_m', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', 0, '', 1
        );
        INSERT INTO agent_run_metrics (
          run_id, org_id, project_id, channel_id, thread_id,
          conversation_type, conversation_id, message_id, response_message_id,
          agent_id, agent_name, provider, model, status,
          started_at, first_token_at, completed_at, ttft_ms, duration_ms, tps,
          input_tokens, output_tokens, total_tokens, total_cost_usd, raw_usage_json, created_at
        ) VALUES (
          'run_m', 'org_m', 'prj_m', 'chn_m', 'thr_m',
          'thread', 'thr_m', 'msg_u1', 'msg_a1',
          'agt_m', 'Claude', 'claude-persistent', 'claude-sonnet-4-6', 'completed',
          '2026-01-01T00:01:00Z', '2026-01-01T00:01:00.300Z', '2026-01-01T00:01:02.000Z', 300, 2000, 42.0,
          100, 84, 184, 0.012, '{{}}', '2026-01-01T00:01:02.000Z'
        );
        INSERT INTO notification_settings VALUES ('org_m', 1, 'https://hooks.example.com/v1', 'wh_secret_e2e', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
        """
    )
    conn.commit()
    conn.close()

    with open(v1_db, "rb") as f:
        v1_bytes_before = f.read()

    # 1) Dry-run via compiled single binary
    dry = subprocess.run(
        [BINARY, "migrate-v1", v1_db, "--dry-run", "--attachments-dir", v1_att_dir],
        capture_output=True,
        text=True,
        timeout=20,
        check=True,
    )
    dry_report = json.loads(dry.stdout)
    assert dry_report["dryRun"] is True
    assert dry_report["pluginCounts"] == {
        "roadmap": {"stages": 1, "tasks": 1},
        "scheduled-tasks": {"tasks": 1, "runs": 0},
        "metrics": {"runs": 1},
        "notifications": {"channels": 1},
    }
    assert dry_report["attachments"]["wouldCopy"] == 1
    assert not os.path.exists(v2_data_dir)

    # 2) Real migration via compiled single binary
    mig = subprocess.run(
        [BINARY, "migrate-v1", v1_db, "--to", v2_db, "--attachments-dir", v1_att_dir],
        capture_output=True,
        text=True,
        timeout=20,
        check=True,
    )
    mig_report = json.loads(mig.stdout)
    assert mig_report["dryRun"] is False
    assert mig_report["attachments"]["copied"] == 1
    with open(v1_db, "rb") as f:
        assert f.read() == v1_bytes_before, "Source v1 DB was mutated!"

    # 3) Verify compiled `agentx mcp` reads copied attachment PNG via get_attachment
    mcp_req = (
        json.dumps({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": "2024-11-05", "capabilities": {}, "clientInfo": {"name": "e2e", "version": "1.0"}}})
        + "\n"
        + json.dumps({"jsonrpc": "2.0", "id": 2, "method": "tools/call", "params": {"name": "get_attachment", "arguments": {"post_id": "thr_m", "attachment_id": "att_png"}}})
        + "\n"
    )
    mcp_res = subprocess.run(
        [BINARY, "mcp", "--db", v2_db, "--data-dir", v2_data_dir, "--org", "org_m", "--project", "prj_m"],
        input=mcp_req,
        capture_output=True,
        text=True,
        timeout=20,
        check=True,
    )
    mcp_lines = [json.loads(line) for line in mcp_res.stdout.splitlines() if line.strip()]
    att_resp = next(m for m in mcp_lines if m.get("id") == 2)
    att_content = att_resp["result"]["content"]
    assert att_content[1]["type"] == "image"
    assert att_content[1]["mimeType"] == "image/png"
    assert att_content[1]["data"] == base64.b64encode(tiny_png).decode("ascii")
    return v2_data_dir


def run(s):
    assert not s.setup_token
    assert api_req(s.base_url, "/api/core/auth/status", "")["needsSetup"] is False
    page = s.page
    page.goto(s.base_url, wait_until="networkidle")
    page.get_by_text("AgentX v2 Sign In").wait_for(timeout=8000)
    page.locator('input[name="username"]').fill("v1admin")
    page.locator('input[name="password"]').fill("MigratePass123!")
    page.get_by_role("button", name="Sign In").click()
    page.get_by_test_id("mobile-shell" if s.mobile else "desktop-shell").wait_for(timeout=8000)

    # Verify migrated forum channel, thread, and messages
    navigate(page, "Forum: rfc-forum")
    mig_forum = page.locator('section[aria-label="Threads"]')
    mig_forum.get_by_text("Migrated v1 Post").wait_for(timeout=5000)
    mig_forum.get_by_text("Migrated v1 Post").click()
    page.get_by_text("Check v1 image").first.wait_for(timeout=5000)
    page.get_by_text("Migrated Claude reply").wait_for(timeout=5000)
    # Verify migrated attachment image renders visually in Chromium (authenticated blob:) and opens Lightbox
    page.wait_for_function(
        """
        () => {
          const imgs = Array.from(document.querySelectorAll('button[aria-label^="Preview "] img'));
          return imgs.length >= 1 && imgs.every((i) => i.src.startsWith('blob:') && i.complete && i.naturalWidth > 0);
        }
        """,
        timeout=8000,
    )
    page.locator('button[aria-label^="Preview "]').first.click()
    page.get_by_test_id("image-preview-image").wait_for(timeout=5000)
    page.keyboard.press("Escape")
    page.get_by_test_id("image-preview-image").wait_for(state="detached", timeout=5000)

    # Verify Roadmap
    open_view(page, "Roadmap")
    page.get_by_text("V1 Milestone").wait_for(timeout=5000)
    page.get_by_text("Ship migrate-v1").wait_for(timeout=5000)

    # Verify Scheduled Tasks (disabled!)
    open_view(page, "Tasks")
    page.get_by_text("Daily V1 Check").wait_for(timeout=5000)

    # Verify Metrics
    open_view(page, "Metrics")
    metrics = page.get_by_test_id("metrics-view")
    metrics.get_by_text("Claude", exact=True).first.wait_for(timeout=5000)
    assert "184" in metrics.inner_text() and "$0.0120" in metrics.inner_text()

    # Verify Notifications (migrated webhook disabled on Channels tab, secret never rendered)
    open_view(page, "Notifications")
    page.get_by_test_id("notifications-tab-channels").wait_for(timeout=5000)
    page.get_by_test_id("notifications-tab-channels").click()
    page.get_by_text("Migrated Webhook").wait_for(timeout=5000)
    page.get_by_text("https://hooks.example.com/v1").wait_for(timeout=5000)
    assert "wh_secret_e2e" not in page.content(), "Webhook secret leaked to browser DOM!"
