import hashlib
import hmac
import http.server
import sqlite3
import threading
import time

from ui import answer_question_option, api_req, navigate, open_view


def run(s):
    s.seed_bob()
    s.seed_runs()
    alice_hash = s.alice_hash
    alice_token = s.alice_token
    base_url = s.base_url
    bot1 = s.bot1
    browser = s.browser
    console_errors = s.console_errors
    db_path = s.db_path
    dual_ch = s.dual_ch
    page = s.page
    page_errors = s.page_errors
    project_id = s.project_id
    # M3 Batch 4: Notifications plugin (Inbox, Read Persistence, Signed Webhook, Unread Filter)
    # ================================================================
    webhook_hits: list[dict] = []

    class WebhookHandler(http.server.BaseHTTPRequestHandler):
        def do_POST(self):
            length = int(self.headers.get("Content-Length", "0"))
            raw_body = self.rfile.read(length).decode("utf-8")
            webhook_hits.append(
                {
                    "path": self.path,
                    "event": self.headers.get("X-AgentX-Event", ""),
                    "timestamp": self.headers.get("X-AgentX-Timestamp", ""),
                    "signature": self.headers.get("X-AgentX-Signature", ""),
                    "body": raw_body,
                }
            )
            self.send_response(204)
            self.end_headers()

        def log_message(self, format, *args):
            pass

    webhook_srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), WebhookHandler)
    webhook_port = webhook_srv.server_address[1]
    webhook_thread = threading.Thread(target=webhook_srv.serve_forever, daemon=True)
    webhook_thread.start()

    try:
        open_view(page, "Notifications")
        page.get_by_test_id("notifications-view").wait_for(timeout=5000)
        page.wait_for_function(
            "() => { const el = document.querySelector('[data-testid=\"notifications-unread-count\"]'); return el && /Unread:\\s*[1-9]/.test(el.textContent || ''); }",
            timeout=5000,
        )
        initial_unread_text = page.get_by_test_id("notifications-unread-count").inner_text()
        initial_unread = int(initial_unread_text.split(":")[1].strip())
        assert initial_unread >= 1, f"Expected unread notifications >= 1, got {initial_unread}"

        # Create webhook channel and test HMAC-signed delivery
        page.get_by_test_id("notifications-tab-channels").click()
        page.get_by_test_id("notifications-channel-form").wait_for(timeout=5000)
        page.get_by_label("Webhook name").fill("E2E Hook")
        page.get_by_label("Webhook URL").fill(
            f"http://127.0.0.1:{webhook_port}/e2e/${{title}}/${{body}}"
        )
        page.get_by_label("Webhook secret").fill("e2e-hmac-secret")
        page.get_by_role("button", name="Create Channel", exact=True).click()
        page.get_by_text("E2E Hook (Enabled)").wait_for(timeout=5000)
        assert "Secret: Configured" in page.get_by_test_id("notifications-channels-panel").inner_text()
        assert "e2e-hmac-secret" not in page.get_by_test_id("notifications-channels-panel").inner_text()

        page.get_by_role("button", name="Test", exact=True).click()
        page.get_by_text("Test webhook delivered (HTTP 204)").wait_for(timeout=5000)
        assert len(webhook_hits) == 1
        expected_sig = "sha256=" + hmac.new(
            b"e2e-hmac-secret",
            f"{webhook_hits[0]['timestamp']}.{webhook_hits[0]['body']}".encode("utf-8"),
            hashlib.sha256,
        ).hexdigest()
        assert webhook_hits[0]["signature"] == expected_sig
        assert webhook_hits[0]["event"] == "agent.message.created"

        # Mark single notification read and verify persistence across reload
        page.get_by_test_id("notifications-tab-inbox").click()
        page.get_by_role("button", name="Mark read", exact=True).first.click()
        page.wait_for_function(
            f"() => (document.querySelector('[data-testid=\"notifications-unread-count\"]')?.textContent || '').includes('Unread: {initial_unread - 1}')",
            timeout=5000,
        )

        page.reload()
        open_view(page, "Notifications")
        page.wait_for_function(
            f"() => (document.querySelector('[data-testid=\"notifications-unread-count\"]')?.textContent || '').includes('Unread: {initial_unread - 1}')",
            timeout=5000,
        )

        # Mark all read + verify Unread only filter
        if initial_unread - 1 > 0:
            page.get_by_test_id("notifications-mark-all-read").click()
            page.wait_for_function(
                "() => (document.querySelector('[data-testid=\"notifications-unread-count\"]')?.textContent || '').includes('Unread: 0')",
                timeout=5000,
            )
        page.get_by_label("Unread only").check()
        page.get_by_text("No unread notifications.").wait_for(timeout=5000)
        page.get_by_label("Unread only").uncheck()
        page.get_by_role("button", name="Mark unread", exact=True).first.wait_for(timeout=5000)

        # Send a live chat message in # dual-agents while NotificationsView is unmounted
        # and verify live browser Notification (reply + input_request), webhook, and Unread count
        page.evaluate(
            """
            () => {
              window.__browserNotifCalls = [];
              class FakeBrowserNotification {
                static permission = "granted";
                static async requestPermission() { return "granted"; }
                constructor(title, options) {
                  window.__browserNotifCalls.push({
                    title,
                    body: options?.body || "",
                    tag: options?.tag || "",
                  });
                }
              }
              window.Notification = FakeBrowserNotification;
              Object.defineProperty(document, "hidden", { configurable: true, get: () => true });
              document.hasFocus = () => false;
            }
            """
        )
        navigate(page, "# dual-agents")
        page.get_by_test_id("notifications-view").wait_for(state="detached", timeout=5000)
        notif_composer = page.get_by_label("Message", exact=True)
        notif_composer.wait_for(timeout=5000)
        notif_composer.fill("@bot1 Notify E2E live ping")
        page.get_by_role("button", name="Send", exact=True).click()
        page.locator('[data-testid="message-body"]', has_text="Fake reply: @Bot1 Notify E2E live ping").wait_for(timeout=8000)

        deadline = time.time() + 5.0
        while len(webhook_hits) < 2 and time.time() < deadline:
            time.sleep(0.05)
        assert len(webhook_hits) == 2, f"Expected 2 webhook hits, got {len(webhook_hits)}"
        live_hit = webhook_hits[1]
        expected_live_sig = "sha256=" + hmac.new(
            b"e2e-hmac-secret",
            f"{live_hit['timestamp']}.{live_hit['body']}".encode("utf-8"),
            hashlib.sha256,
        ).hexdigest()
        assert live_hit["signature"] == expected_live_sig

        # Verify browser Notification fired for the live agent reply while NotificationsView was unmounted
        page.wait_for_function(
            "() => (window.__browserNotifCalls || []).some((c) => c.tag.startsWith('agentx:msg_') && c.body.includes('Notify E2E live ping'))",
            timeout=5000,
        )

        # Trigger an input_request while NotificationsView is unmounted and verify browser Notification
        notif_composer.fill("[ask] Browser E2E confirm?")
        page.get_by_role("button", name="Send", exact=True).click()
        page.wait_for_function(
            "() => (window.__browserNotifCalls || []).some((c) => c.tag.startsWith('agentx:input:') && c.body.includes('Browser E2E confirm?'))",
            timeout=5000,
        )
        # Answer both bots' pending input requests cleanly
        for _ in range(2):
            answer_question_option(page, "proceed", 0)
        page.get_by_text("Fake received answer: proceed").first.wait_for(timeout=5000)

        open_view(page, "Notifications")
        page.wait_for_function(
            "() => { const el = document.querySelector('[data-testid=\"notifications-unread-count\"]'); return el && /Unread:\\s*[1-9]/.test(el.textContent || ''); }",
            timeout=5000,
        )

        # Verify delivery history rendered & P2 #2 draft preservation across slow POST
        page.get_by_test_id("notifications-tab-channels").click()
        page.get_by_text("delivered (204)").first.wait_for(timeout=5000)

        page.evaluate(
            """
            () => {
              const origFetch = window.fetch.bind(window);
              window.__holdChannelPost = true;
              window.__releaseChannelPost = null;
              window.__restoreChannelFetch = () => { window.fetch = origFetch; };
              window.fetch = async (input, init) => {
                const url = typeof input === 'string' ? input : input.url;
                const method = (init?.method || 'GET').toUpperCase();
                if (window.__holdChannelPost && method === 'POST' && url.includes('/api/plugins/notifications/orgs/') && url.endsWith('/channels')) {
                  window.__holdChannelPost = false;
                  const res = await origFetch(input, init);
                  await new Promise((resolve) => { window.__releaseChannelPost = resolve; });
                  return res;
                }
                return origFetch(input, init);
              };
            }
            """
        )
        page.get_by_label("Webhook name").fill("Draft First")
        page.get_by_label("Webhook URL").fill(f"http://127.0.0.1:{webhook_port}/first")
        page.get_by_label("Webhook secret").fill("first-sec")
        page.get_by_role("button", name="Create Channel", exact=True).click()
        page.wait_for_function("() => window.__releaseChannelPost !== null", timeout=5000)

        # While POST #1 is in flight, type next draft into the form
        page.get_by_label("Webhook name").fill("Second")
        page.get_by_label("Webhook URL").fill("http://127.0.0.1:1/second")
        page.get_by_label("Webhook secret").fill("next-secret-1")

        page.evaluate("() => { window.__releaseChannelPost(); window.__restoreChannelFetch(); }")
        page.get_by_text("Draft First (Enabled)").wait_for(timeout=5000)
        assert page.get_by_label("Webhook name").input_value() == "Second", "In-flight POST wiped next channel name draft!"
        assert page.get_by_label("Webhook URL").input_value() == "http://127.0.0.1:1/second", "In-flight POST wiped next channel URL draft!"
        assert page.get_by_label("Webhook secret").input_value() == "next-secret-1", "In-flight POST wiped next channel secret draft!"

        # P2 #1 (R2): Admin channel load race — toggling "Unread only" while initial inbox GET is held
        # must NOT leave Channels stuck at Channels (0) when the stale initial GET resolves.
        navigate(page, "# dual-agents")
        page.get_by_test_id("notifications-view").wait_for(state="detached", timeout=5000)
        page.evaluate(
            """
            () => {
              const origFetch = window.fetch.bind(window);
              window.__holdFirstInboxGet = true;
              window.__releaseFirstInboxGet = null;
              window.__restoreInboxRaceFetch = () => { window.fetch = origFetch; };
              window.fetch = async (input, init) => {
                const url = typeof input === 'string' ? input : input.url;
                const method = (init?.method || 'GET').toUpperCase();
                if (window.__holdFirstInboxGet && method === 'GET' && url.includes('/api/plugins/notifications/orgs/') && url.includes('/inbox')) {
                  window.__holdFirstInboxGet = false;
                  const res = await origFetch(input, init);
                  await new Promise((resolve) => { window.__releaseFirstInboxGet = resolve; });
                  return res;
                }
                return origFetch(input, init);
              };
            }
            """
        )
        open_view(page, "Notifications")
        page.get_by_test_id("notifications-view").wait_for(timeout=5000)
        page.wait_for_function("() => window.__releaseFirstInboxGet !== null", timeout=5000)
        page.get_by_label("Unread only").check()
        page.wait_for_function(
            "() => (document.querySelector('[data-testid=\"notifications-tab-channels\"]')?.textContent || '').includes('Channels (2)')",
            timeout=5000,
        )
        page.evaluate("() => { window.__releaseFirstInboxGet(); window.__restoreInboxRaceFetch(); }")
        page.wait_for_timeout(150)
        assert "Channels (2)" in page.get_by_test_id("notifications-tab-channels").inner_text()
        page.get_by_label("Unread only").uncheck()
        page.get_by_test_id("notifications-tab-channels").click()

        # P1 #1 & P1 #2 (R2): Plain org member sees Enable Browser Alerts (no Channels tab,
        # 0 admin API requests), grants permission, and receives ONLY non-suppressed browser alerts.
        conn_m = sqlite3.connect(db_path)
        alice_org_id = conn_m.execute(
            "SELECT org_id FROM org_members WHERE user_id = (SELECT id FROM users WHERE username = 'alice') LIMIT 1"
        ).fetchone()[0]
        now_m = int(time.time() * 1000)
        conn_m.execute(
            "INSERT INTO users (id, username, display_name, password_hash, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
            ("usr_member_notif", "member_notif", "Member Notif", alice_hash, now_m, now_m),
        )
        conn_m.execute(
            "INSERT INTO org_members (org_id, user_id, role, created_at) VALUES (?, ?, ?, ?)",
            (alice_org_id, "usr_member_notif", "member", now_m),
        )
        conn_m.commit()
        conn_m.close()

        member_ctx = browser.new_context(**s.context_options)
        member_admin_reqs: list[str] = []
        member_ctx.add_init_script(
            """
            (() => {
              window.__memberNotifCalls = [];
              class MemberFakeNotification {
                static permission = "default";
                static async requestPermission() {
                  MemberFakeNotification.permission = "granted";
                  return "granted";
                }
                constructor(title, options) {
                  window.__memberNotifCalls.push({
                    title,
                    body: options?.body || "",
                    tag: options?.tag || "",
                  });
                }
              }
              window.Notification = MemberFakeNotification;
            })();
            """
        )
        member_page = member_ctx.new_page()
        member_page.on("pageerror", lambda err: page_errors.append(f"[member] {err}"))
        member_page.on(
            "console",
            lambda msg: console_errors.append(f"[member] {msg.text}") if msg.type == "error" else None,
        )
        member_page.on(
            "request",
            lambda req: member_admin_reqs.append(req.url)
            if "/api/plugins/notifications/orgs/" in req.url
            and (req.url.endswith("/channels") or "/deliveries" in req.url)
            else None,
        )
        try:
            member_page.goto(base_url, wait_until="networkidle")
            member_page.locator('input[name="username"]').fill("member_notif")
            member_page.locator('input[name="password"]').fill("alicepass")
            member_page.get_by_role("button", name="Sign In", exact=True).click()
            member_page.get_by_test_id("mobile-shell" if s.mobile else "desktop-shell").wait_for(timeout=5000)

            open_view(member_page, "Notifications")
            member_page.get_by_test_id("notifications-view").wait_for(timeout=5000)
            member_page.get_by_test_id("notifications-browser-permission").wait_for(timeout=5000)
            assert member_page.get_by_test_id("notifications-tab-channels").count() == 0
            member_enable_btn = member_page.get_by_role("button", name="Enable Browser Alerts", exact=True)
            assert member_enable_btn.is_enabled(), "Plain member must be able to enable browser alerts!"
            member_enable_btn.click()
            member_page.wait_for_function(
                "() => (document.querySelector('[data-testid=\"notifications-browser-permission\"]')?.textContent || '').includes('Permission: granted')",
                timeout=5000,
            )
            assert not member_admin_reqs, f"Plain member requested admin endpoints: {member_admin_reqs}"

            # Mark member tab inactive, trigger a real server-side silent scheduled task
            # (notify: false -> suppressNotifications: true) and one public message via Alice's API
            member_page.evaluate(
                """
                () => {
                  Object.defineProperty(document, "hidden", { configurable: true, get: () => true });
                  document.hasFocus = () => false;
                }
                """
            )
            silent_task = api_req(
                base_url,
                f"/api/plugins/scheduled-tasks/projects/{project_id}/tasks",
                alice_token,
                method="POST",
                body={
                    "name": "Silent Member Check",
                    "kind": "agent_prompt",
                    "enabled": False,
                    "schedule": "0 0 1 1 *",
                    "conversationType": "channel",
                    "conversationId": dual_ch["id"],
                    "agentId": bot1["id"],
                    "prompt": "Silent scheduled member check",
                    "notify": False,
                },
            )["task"]
            try:
                api_req(
                    base_url,
                    f"/api/plugins/scheduled-tasks/tasks/{silent_task['id']}/run",
                    alice_token,
                    method="POST",
                    body={},
                )
                # Wait for the silent agent reply to land in chat history before sending public control
                silent_deadline = time.time() + 5.0
                while time.time() < silent_deadline:
                    msgs = api_req(
                        base_url,
                        f"/api/core/conversations/channel/{dual_ch['id']}/messages?limit=10",
                        alice_token,
                    )
                    if any(
                        m.get("senderType") == "agent"
                        and "Silent scheduled member check" in (m.get("body") or "")
                        for m in msgs
                    ):
                        break
                    time.sleep(0.05)
                else:
                    raise AssertionError("Silent scheduled agent reply was not observed")
            finally:
                api_req(
                    base_url,
                    f"/api/plugins/scheduled-tasks/tasks/{silent_task['id']}",
                    alice_token,
                    method="DELETE",
                )

            api_req(
                base_url,
                f"/api/core/conversations/channel/{dual_ch['id']}/messages",
                alice_token,
                method="POST",
                body={"body": "@bot1 Public member check"},
            )
            member_page.wait_for_function(
                "() => (window.__memberNotifCalls || []).some((c) => c.body.includes('Public member check'))",
                timeout=8000,
            )
            member_page.wait_for_timeout(200)
            member_notifs = member_page.evaluate("() => window.__memberNotifCalls")
            member_bodies = [n["body"] for n in member_notifs]
            assert all("Silent" not in b for b in member_bodies), (
                f"Suppressed trigger leaked into member browser notifications: {member_notifs}"
            )
            assert any("Public member check" in b for b in member_bodies)
        finally:
            member_ctx.close()

        # Clean up both channels
        for _ in range(2):
            page.get_by_role("button", name="Delete", exact=True).first.click()
            page.wait_for_timeout(150)
        page.get_by_text("No webhook channels configured.").wait_for(timeout=5000)
    finally:
        webhook_srv.shutdown()
        webhook_srv.server_close()
