import sqlite3
import time
from urllib.parse import urlsplit

from ui import navigate


def run(s):
    base_url = s.base_url
    db_path = s.db_path
    external_requests = s.external_requests
    initial_asset_urls = []

    def record_asset(request):
        path = urlsplit(request.url).path
        if "/assets/" in path:
            initial_asset_urls.append(path)

    s.context.on("request", record_asset)
    page = s.page
    setup_token = s.setup_token
    ws_e2e_dir = s.ws_e2e_dir
    # 1. Alice initial setup
    resp = page.goto(base_url, wait_until="networkidle")
    assert resp is not None and resp.status == 200
    page.get_by_text("AgentX v2 Initial Setup").wait_for(timeout=5000)
    page.locator('input[name="setupToken"]').fill(setup_token)
    page.locator('input[name="orgName"]').fill("Alice Org")
    page.locator('input[name="displayName"]').fill("Alice")
    page.locator('input[name="username"]').fill("alice")
    page.locator('input[name="password"]').fill("alicepass")
    page.get_by_role("button", name="Create Admin & Start").click()
    page.get_by_role("button", name="Sign Out").wait_for(timeout=5000)

    alice_token = page.evaluate("() => localStorage.getItem('agentx_v2_token')")
    assert alice_token

    # Create Alice's project & channel via v1 dialogs & send a secret message
    page.get_by_role("button", name="Create project", exact=True).click()
    prj_dlg = page.get_by_role("dialog")
    prj_dlg.get_by_label("Project name").fill("AliceProject")
    prj_dlg.get_by_label("Workspace path").fill(ws_e2e_dir)
    prj_dlg.get_by_role("button", name="Create project", exact=True).click()
    page.get_by_role("button", name="AliceProject", exact=True).wait_for(timeout=5000)

    page.locator("aside").get_by_role("button", name="Create channel", exact=True).click()
    ch_dlg = page.get_by_role("dialog")
    ch_dlg.get_by_label("Channel name").fill("alice-secret")
    ch_dlg.get_by_role("button", name="Create channel", exact=True).click()

    composer = page.get_by_label("Message", exact=True)
    composer.fill("ALICE_PRIVATE_MSG")
    page.get_by_role("button", name="Send").click()
    page.get_by_text("ALICE_PRIVATE_MSG").wait_for(timeout=5000)

    # Offline Zero-CDN & Lazy-Chunk Isolation on initial plain #alice-secret chat render

    s.context.remove_listener("request", record_asset)
    assert any(path.endswith(".js") for path in initial_asset_urls), "No initial JS assets observed"
    assert not external_requests, f"External CDN/non-localhost requests attempted: {external_requests}"
    forbidden_initial_chunks = ("chunk-monaco", "chunk-xterm", "chunk-mermaid", "chunk-prism", "chunk-katex", "KaTeX_")
    eager_heavy_chunks = [u for u in initial_asset_urls if any(tok in u for tok in forbidden_initial_chunks)]
    assert not eager_heavy_chunks, f"Heavy chunks eagerly loaded on initial chat render: {eager_heavy_chunks}"

    # Seed independent user Bob + Org B directly in SQLite (copying Alice's valid bcrypt hash so Bob logs in with "alicepass")
    conn = sqlite3.connect(db_path)
    alice_hash = conn.execute("SELECT password_hash FROM users WHERE username = 'alice'").fetchone()[0]
    now = int(time.time() * 1000)
    conn.execute(
        "INSERT INTO users (id, username, display_name, password_hash, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
        ("usr_bob", "bob", "Bob", alice_hash, now, now),
    )
    conn.execute(
        "INSERT INTO organizations (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)",
        ("org_bob", "Bob Org", now, now),
    )
    conn.execute(
        "INSERT INTO org_members (org_id, user_id, role, created_at) VALUES (?, ?, ?, ?)",
        ("org_bob", "usr_bob", "owner", now),
    )
    conn.commit()
    conn.close()

    # P0 #1: Sign Out Alice -> verify password input cleared -> Sign In Bob -> verify ZERO Alice data visible!
    page.get_by_role("button", name="Sign Out").click()
    page.get_by_text("AgentX v2 Sign In").wait_for(timeout=5000)
    pw_val = page.locator('input[name="password"]').input_value()
    assert pw_val == "", f"Password input leaked previous password: {pw_val!r}"

    page.locator('input[name="username"]').fill("bob")
    page.locator('input[name="password"]').fill("alicepass")
    page.get_by_role("button", name="Sign In").click()
    page.get_by_role("button", name="Sign Out").wait_for(timeout=5000)
    page.wait_for_timeout(300)
    assert page.get_by_text("alice-secret").count() == 0, "Bob saw Alice's channel!"
    assert page.get_by_text("ALICE_PRIVATE_MSG").count() == 0, "Bob saw Alice's message!"

    # Sign back in as Alice for P1 #7, #8, #9
    page.get_by_role("button", name="Sign Out").click()
    page.get_by_text("AgentX v2 Sign In").wait_for(timeout=5000)
    page.locator('input[name="username"]').fill("alice")
    page.locator('input[name="password"]').fill("alicepass")
    page.get_by_role("button", name="Sign In").click()
    navigate(page, "# alice-secret")
    alice_token = page.evaluate("() => localStorage.getItem('agentx_v2_token')")
