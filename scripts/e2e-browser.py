#!/usr/bin/env python3
"""
End-to-end Chromium Playwright test suite against the compiled single binary (`dist/agentx`).
Verifies:
  1. Single-binary embedded SPA serving from an isolated working directory (/tmp).
  2. First-run admin setup + dual-account sign-out/sign-in cache & credential isolation (P0 #1).
  3. Dual concurrent agents + single-agent Cancel button (P1 #7).
  4. WebSocket disconnect + auto-reconnect recovering missed InputRequests (P1 #8).
  5. 105-message history + "Load earlier messages" + new message with zero pagination gap (P1 #9).
"""

import hashlib
import hmac
import http.server
import json
import os
import re
import shutil
import signal
import socket
import sqlite3
import subprocess
import tempfile
import threading
import time
import urllib.parse
import urllib.request
from playwright.sync_api import sync_playwright

BINARY = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "dist", "agentx"))


def find_free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def api_req(base_url: str, path: str, token: str, method: str = "GET", body=None):
    data = json.dumps(body).encode("utf-8") if body is not None else None
    headers = {"authorization": f"Bearer {token}"}
    if data is not None:
        headers["content-type"] = "application/json"
    req = urllib.request.Request(f"{base_url}{path}", data=data, headers=headers, method=method)
    with urllib.request.urlopen(req) as resp:
        return json.loads(resp.read().decode("utf-8"))


def answer_question_option(page, option_label: str = "proceed", index: int = 0) -> None:
    card = page.locator("[data-question-id]").nth(index)
    card.wait_for(timeout=5000)
    card.get_by_role("button", name=option_label).click()
    card.get_by_role("button", name="Send", exact=True).click()


def ws_monaco_wait(page, scope_selector: str = '[data-testid="workspace-files-view"]') -> None:
    page.locator(f"{scope_selector} .monaco-editor .view-lines").wait_for(timeout=8000)
    page.wait_for_timeout(80)


def ws_monaco_text(page, scope_selector: str = '[data-testid="workspace-files-view"]') -> str:
    return page.evaluate(
        """
        (sel) => {
          const lines = Array.from(document.querySelectorAll(`${sel} .monaco-editor .view-line`));
          lines.sort((a, b) => (parseFloat(a.style.top || '0') || 0) - (parseFloat(b.style.top || '0') || 0));
          return lines.map((el) => (el.textContent || '').replace(/\\u00a0/g, ' ')).join('\\n');
        }
        """,
        scope_selector,
    )


def ws_monaco_fill(page, text: str, scope_selector: str = '[data-testid="workspace-files-view"]') -> None:
    view_lines = page.locator(f"{scope_selector} .monaco-editor .view-lines")
    view_lines.wait_for(timeout=8000)
    view_lines.click()
    page.keyboard.press("Control+a")
    page.keyboard.press("Backspace")
    if text:
        page.keyboard.insert_text(text)
    page.wait_for_timeout(80)


def term_text(page, scope_selector: str = '[data-testid="terminal-output"]') -> str:
    return page.evaluate(
        """
        (sel) => {
          const root = document.querySelector(sel);
          if (!root) return '';
          const rows = root.querySelectorAll('.xterm-rows > div');
          if (rows.length > 0) {
            return Array.from(rows).map((r) => r.textContent || '').join('\\n');
          }
          const acc = root.querySelector('.xterm-accessibility-tree');
          if (acc) return acc.textContent || '';
          return root.textContent || '';
        }
        """,
        scope_selector,
    )


def term_send(page, cmd: str, scope_selector: str = '[data-testid="terminal-output"]') -> None:
    box = page.locator(scope_selector)
    box.wait_for(timeout=5000)
    box.click()
    page.keyboard.insert_text(cmd)
    page.keyboard.press("Enter")

def open_view(page, label: str) -> None:
    if label in ("Metrics", "Tasks", "Roadmap"):
        btn = page.locator("aside").get_by_role("button", name=label, exact=True).first
        btn.wait_for(timeout=5000)
        btn.click()
        return
    if label in ("Diagrams", "Notes"):
        btn = page.locator("aside").get_by_role("button", name=label, exact=True).first
        if not btn.is_visible():
            tools = page.locator("aside").get_by_role("button", name="Tools", exact=True).first
            tools.wait_for(timeout=5000)
            tools.click()
        btn.wait_for(timeout=5000)
        btn.click()
        return
    # Command Palette navigation for overlay/dock/settings-backed plugin views (Files, Terminal, Notifications, MCP)
    page.keyboard.press("Escape")
    page.locator("body").click(position={"x": 10, "y": 10}, force=True)
    page.keyboard.press("Control+k")
    search = page.get_by_label("Command palette search")
    search.wait_for(timeout=5000)
    search.fill(label)
    opt = page.get_by_role("option").filter(has_text=label).filter(has_text="Plugin View").first
    opt.wait_for(timeout=5000)
    opt.click()


def open_settings_view(page) -> None:
    page.keyboard.press("Escape")
    page.locator("body").click(position={"x": 10, "y": 10}, force=True)
    page.keyboard.press("Control+k")
    search = page.get_by_label("Command palette search")
    search.wait_for(timeout=5000)
    search.fill("Open Settings & Plugins")
    opt = page.get_by_role("option").filter(has_text="Open Settings & Plugins").first
    opt.wait_for(timeout=5000)
    opt.click()


def main() -> None:
    if not os.path.exists(BINARY):
        raise RuntimeError(f"Compiled binary not found at {BINARY}. Run `bun run build:bin` first.")

    port = find_free_port()
    tmp_dir = tempfile.mkdtemp(prefix="agentx-v2-r2-e2e-")
    ws_e2e_dir = os.path.join(tmp_dir, "ws-e2e")
    os.makedirs(ws_e2e_dir, exist_ok=True)
    db_path = os.path.join(tmp_dir, "agentx.db")

    # Install a real external plugin with configJsonSchema + web/entry.js via compiled `agentx plugin install`
    src_ext_dir = os.path.join(tmp_dir, "src-ext-widget")
    os.makedirs(os.path.join(src_ext_dir, "web"), exist_ok=True)
    with open(os.path.join(src_ext_dir, "index.js"), "w", encoding="utf-8") as f:
        f.write(
            """export default {
  manifest: {
    id: "e2e-ext-widget",
    name: "E2E External Widget",
    version: "1.0.0",
    description: "External plugin installed via CLI for Chromium E2E",
    engineVersion: "^2.0.0",
    mode: "in-process",
    provides: [],
    inject: { required: [], optional: [] },
    permissions: ["events:subscribe"],
    entry: { web: "web/entry.js" },
    configJsonSchema: {
      type: "object",
      additionalProperties: false,
      required: ["greeting"],
      properties: {
        greeting: { type: "string", title: "Greeting", minLength: 1 },
        retries: { type: "integer", title: "Retries", minimum: 0, maximum: 5 },
        rank: { type: "integer", title: "Rank", enum: [1, 2, 3] },
        emptyValue: { type: "string", title: "EmptyValue", enum: ["x", ""] },
        enableFeature: { type: "boolean", title: "Enable Feature" }
      }
    }
  },
  setup(ctx) {
    ctx.events.on("plugin.state_changed", async (e) => {
      if (e && e.pluginId === ctx.pluginId && e.state === "active") {
        await Bun.sleep(300);
      }
    });
  }
};
"""
        )
    with open(os.path.join(src_ext_dir, "web", "entry.js"), "w", encoding="utf-8") as f:
        f.write(
            """export function setupWeb(host) {
  const React = window.__AGENTX_SHARED__.React;
  window.__extMounts = (window.__extMounts || 0) + 1;
  window.__extLastHost = host;
  const deferredReady = new Promise((done) => { window.__extFinishLateTask = done; });
  deferredReady.then(() => {
    host.registerSlot("nav.projectViews", {
      id: "deferred-late-view",
      pluginId: "e2e-ext-widget",
      label: "Deferred Late",
      order: 95,
      component: () => React.createElement("div", null, "Deferred"),
    });
  });
  const Page = () => React.createElement("div", { "data-testid": "ext-widget-page" }, "External Widget Loaded");
  const Section = () => React.createElement("div", { "data-testid": "ext-widget-settings-body" }, "External Settings Active");
  const d1 = host.registerSlot("nav.projectViews", {
    id: "e2e-ext-widget-view",
    pluginId: "e2e-ext-widget",
    label: "Ext Widget",
    order: 90,
    component: Page,
  });
  const d2 = host.registerSlot("settings.sections", {
    id: "ext-widget-section",
    pluginId: "e2e-ext-widget",
    label: "Ext Widget Settings",
    order: 50,
    component: Section,
  });
  return () => { d1(); d2(); };
}
"""
        )

    install_res = subprocess.run(
        [BINARY, "plugin", "install", src_ext_dir, "--data-dir", tmp_dir, "--json"],
        cwd="/tmp",
        capture_output=True,
        text=True,
        timeout=15,
    )
    assert install_res.returncode == 0, f"agentx plugin install failed: {install_res.stderr}"
    installed_meta = json.loads(install_res.stdout)
    assert installed_meta["id"] == "e2e-ext-widget" and installed_meta["source"] == "local"

    # Also install a scoped plugin (@test/demo) via compiled `agentx plugin install`
    src_scoped_dir = os.path.join(tmp_dir, "src-scoped-demo")
    os.makedirs(src_scoped_dir, exist_ok=True)
    with open(os.path.join(src_scoped_dir, "index.js"), "w", encoding="utf-8") as f:
        f.write(
            """export default {
  manifest: {
    id: "@test/demo",
    name: "Scoped Demo Plugin",
    version: "1.0.0",
    engineVersion: "^2.0.0",
    mode: "in-process",
    provides: [],
    inject: { required: [], optional: [] },
    permissions: [],
    configJsonSchema: {
      type: "object",
      properties: { greeting: { type: "string", title: "Greeting" } }
    }
  },
  setup() {}
};
"""
        )
    scoped_inst = subprocess.run(
        [BINARY, "plugin", "install", src_scoped_dir, "--data-dir", tmp_dir, "--json"],
        cwd="/tmp",
        capture_output=True,
        text=True,
        timeout=15,
    )
    assert scoped_inst.returncode == 0, f"scoped plugin install failed: {scoped_inst.stderr}"

    e2e_env = os.environ.copy()
    e2e_env["AGENTX_SCHEDULED_SHELL_ENABLED"] = "true"
    proc = subprocess.Popen(
        [BINARY, "start", "--port", str(port), "--host", "127.0.0.1", "--data-dir", tmp_dir, "--db", db_path],
        cwd="/tmp",
        env=e2e_env,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        bufsize=1,
    )

    setup_token = ""
    try:
        deadline = time.time() + 10
        assert proc.stdout is not None
        while time.time() < deadline:
            line = proc.stdout.readline()
            if not line:
                break
            m = re.search(r"Initial admin setup token:\s*(\S+)", line)
            if m:
                setup_token = m.group(1)
            if "listening on http://" in line:
                break

        if not setup_token:
            raise RuntimeError("Failed to capture setup token from single binary stdout")

        base_url = f"http://127.0.0.1:{port}"
        page_errors: list[str] = []
        console_errors: list[str] = []

        with sync_playwright() as p:
            browser = p.chromium.launch(headless=True)
            context = browser.new_context(viewport={"width": 1440, "height": 900})
            external_requests: list[str] = []
            initial_asset_urls: list[str] = []
            recording_initial_assets = True

            def offline_zero_cdn_route(route):
                url = route.request.url
                parsed = urllib.parse.urlparse(url)
                if parsed.scheme in ("data", "blob"):
                    route.continue_()
                    return
                if parsed.hostname not in ("127.0.0.1", "localhost", "::1"):
                    external_requests.append(url)
                    route.abort()
                    return
                if recording_initial_assets and "/assets/" in parsed.path:
                    initial_asset_urls.append(parsed.path)
                route.continue_()

            context.route("**/*", offline_zero_cdn_route)
            # Track WebSocket instances on window.__testSockets so we can force a real disconnect for P1 #8
            context.add_init_script(
                """
                (() => {
                  const OrigWS = window.WebSocket;
                  window.__testSockets = [];
                  window.WebSocket = function(...args) {
                    const ws = new OrigWS(...args);
                    window.__testSockets.push(ws);
                    return ws;
                  };
                  window.WebSocket.prototype = OrigWS.prototype;
                  window.WebSocket.OPEN = OrigWS.OPEN;
                  window.WebSocket.CLOSED = OrigWS.CLOSED;
                  window.WebSocket.CONNECTING = OrigWS.CONNECTING;
                  window.WebSocket.CLOSING = OrigWS.CLOSING;
                })();
                """
            )
            page = context.new_page()
            page.on("pageerror", lambda err: page_errors.append(str(err)))
            page.on(
                "console",
                lambda msg: console_errors.append(msg.text) if msg.type == "error" else None,
            )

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
            page.get_by_role("button", name="# alice-secret").wait_for(timeout=5000)

            composer = page.get_by_label("Message", exact=True)
            composer.fill("ALICE_PRIVATE_MSG")
            page.get_by_role("button", name="Send").click()
            page.get_by_text("ALICE_PRIVATE_MSG").wait_for(timeout=5000)

            # Offline Zero-CDN & Lazy-Chunk Isolation on initial plain #alice-secret chat render
            recording_initial_assets = False
            assert not external_requests, f"External CDN/non-localhost requests attempted: {external_requests}"
            forbidden_initial_chunks = ("chunk-monaco", "chunk-xterm", "chunk-mermaid", "chunk-prism", "chunk-katex", "KaTeX_")
            eager_heavy_chunks = [u for u in initial_asset_urls if any(tok in u for tok in forbidden_initial_chunks)]
            assert not eager_heavy_chunks, f"Heavy chunks eagerly loaded on initial chat render: {eager_heavy_chunks}"
            print(f"[e2e] Offline Zero-CDN & Lazy-Chunk Isolation PASSED ({len(initial_asset_urls)} initial asset(s), 0 external requests, 0 heavy chunks)")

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
            print("[e2e] P0 #1 PASSED: Sign Out cleared credentials & cache; Bob sees zero Alice data")

            # Sign back in as Alice for P1 #7, #8, #9
            page.get_by_role("button", name="Sign Out").click()
            page.get_by_text("AgentX v2 Sign In").wait_for(timeout=5000)
            page.locator('input[name="username"]').fill("alice")
            page.locator('input[name="password"]').fill("alicepass")
            page.get_by_role("button", name="Sign In").click()
            page.get_by_role("button", name="# alice-secret").wait_for(timeout=5000)
            page.get_by_role("button", name="# alice-secret").click()
            alice_token = page.evaluate("() => localStorage.getItem('agentx_v2_token')")

            # P1 #7: Dual Fake Agents -> cancel ONLY bot1 -> bot2 stays interactive and completes
            orgs = api_req(base_url, "/api/core/orgs", alice_token)
            org_id = orgs[0]["id"]
            projects = api_req(base_url, f"/api/core/orgs/{org_id}/projects", alice_token)
            project_id = projects[0]["id"]
            workspaces = api_req(base_url, f"/api/core/orgs/{org_id}/workspaces", alice_token)
            ws_id = workspaces[0]["id"]

            dual_ch = api_req(
                base_url,
                f"/api/core/projects/{project_id}/channels",
                alice_token,
                method="POST",
                body={"name": "dual-agents", "type": "text"},
            )
            bot1 = api_req(
                base_url,
                f"/api/core/orgs/{org_id}/agents",
                alice_token,
                method="POST",
                body={"kind": "fake", "name": "Bot1", "handle": "bot1", "configWorkspaceId": ws_id},
            )
            bot2 = api_req(
                base_url,
                f"/api/core/orgs/{org_id}/agents",
                alice_token,
                method="POST",
                body={"kind": "fake", "name": "Bot2", "handle": "bot2", "configWorkspaceId": ws_id},
            )
            api_req(
                base_url,
                f"/api/core/channels/{dual_ch['id']}/members",
                alice_token,
                method="PUT",
                body={"members": [{"agentId": bot1["id"]}, {"agentId": bot2["id"]}]},
            )

            page.reload(wait_until="networkidle")
            page.get_by_role("button", name="# dual-agents").wait_for(timeout=5000)
            page.get_by_role("button", name="# dual-agents").click()

            composer = page.get_by_label("Message", exact=True)
            composer.fill("[ask] dual question")
            page.get_by_role("button", name="Send").click()
            page.locator(f'button[aria-label="Cancel {bot1["id"]}"]').wait_for(timeout=5000)
            page.locator(f'button[aria-label="Cancel {bot2["id"]}"]').wait_for(timeout=5000)

            # Cancel ONLY bot1
            page.locator(f'button[aria-label="Cancel {bot1["id"]}"]').click()
            page.locator(f'button[aria-label="Cancel {bot1["id"]}"]').wait_for(
                state="detached", timeout=5000
            )
            # bot2 must STILL be active and have its question card!
            assert page.locator(f'button[aria-label="Cancel {bot2["id"]}"]').is_visible()
            answer_question_option(page, "proceed")
            page.get_by_text("Fake received answer: proceed").wait_for(timeout=5000)
            print("[e2e] P1 #7 PASSED: Single-agent Cancel stopped only bot1 while bot2 completed")

            # P1 #8: WebSocket disconnect -> missed InputRequest -> automatic reconnect recovers card!
            ws_ch = api_req(
                base_url,
                f"/api/core/projects/{project_id}/channels",
                alice_token,
                method="POST",
                body={"name": "ws-reconnect", "type": "text"},
            )
            api_req(
                base_url,
                f"/api/core/channels/{ws_ch['id']}/members",
                alice_token,
                method="PUT",
                body={"members": [{"agentId": bot1["id"]}]},
            )
            page.reload(wait_until="networkidle")
            page.get_by_role("button", name="# ws-reconnect").wait_for(timeout=5000)
            page.get_by_role("button", name="# ws-reconnect").click()
            page.wait_for_timeout(200)

            # Close active WS client-side to force reconnect window, immediately send [ask] via API
            page.evaluate("() => { for (const s of window.__testSockets) { try { s.close(4000, 'sim_drop'); } catch {} } }")
            api_req(
                base_url,
                f"/api/core/conversations/channel/{ws_ch['id']}/messages",
                alice_token,
                method="POST",
                body={"body": "[ask] missed-while-offline"},
            )
            # Without manual page reload, automatic WS reconnect must recover the pending question!
            page.get_by_text("missed-while-offline", exact=True).wait_for(timeout=5000)
            answer_question_option(page, "proceed")
            page.get_by_text("Fake received answer: proceed").wait_for(timeout=5000)
            print("[e2e] P1 #8a PASSED: WS auto-reconnect recovered missed InputRequest without reload")

            # P1 #4 (R3) Reverse reconnect: question visible -> disconnect WS -> cancel via HTTP -> auto-reconnect clears both buttons!
            composer = page.get_by_label("Message", exact=True)
            composer.fill("[ask] cancel-while-offline")
            page.get_by_role("button", name="Send").click()
            page.get_by_text("cancel-while-offline", exact=True).wait_for(timeout=5000)
            page.locator(f'button[aria-label="Cancel {bot1["id"]}"]').wait_for(timeout=5000)

            page.evaluate("() => { for (const s of window.__testSockets) { try { s.close(4000, 'sim_drop_2'); } catch {} } }")
            api_req(
                base_url,
                f"/api/core/conversations/channel/{ws_ch['id']}/cancel",
                alice_token,
                method="POST",
                body={},
            )
            page.get_by_text("cancel-while-offline", exact=True).wait_for(
                state="detached", timeout=5000
            )
            page.locator(f'button[aria-label="Cancel {bot1["id"]}"]').wait_for(
                state="detached", timeout=5000
            )
            assert page.get_by_role("button", name="proceed").count() == 0
            print("[e2e] P1 #8b PASSED: WS auto-reconnect cleared offline-canceled run & InputRequest")

            # P1 #2 (R4): Multi-agent WS reconnect with 250ms delayed snapshot (Scenario A & Scenario B)
            multi_ch = api_req(
                base_url,
                f"/api/core/projects/{project_id}/channels",
                alice_token,
                method="POST",
                body={"name": "ws-multi-reconnect", "type": "text"},
            )
            api_req(
                base_url,
                f"/api/core/channels/{multi_ch['id']}/members",
                alice_token,
                method="PUT",
                body={"members": [{"agentId": bot1["id"]}, {"agentId": bot2["id"]}]},
            )
            page.reload(wait_until="networkidle")
            page.get_by_role("button", name="# ws-multi-reconnect").wait_for(timeout=5000)
            page.get_by_role("button", name="# ws-multi-reconnect").click()
            page.wait_for_timeout(200)

            snapshot_ctrl: dict[str, object] = {
                "delay": False,
                "on_first_hit": None,
                "triggered": False,
            }

            def handle_delayed_snapshot(route):
                if not snapshot_ctrl["delay"]:
                    route.continue_()
                    return
                fetched = route.fetch()
                if not snapshot_ctrl["triggered"]:
                    snapshot_ctrl["triggered"] = True
                    cb = snapshot_ctrl["on_first_hit"]
                    if callable(cb):
                        threading.Thread(target=cb, daemon=True).start()
                time.sleep(0.25)
                route.fulfill(response=fetched)

            page.route(
                f"**/api/core/conversations/channel/{multi_ch['id']}/active-runs",
                handle_delayed_snapshot,
            )
            page.route(
                f"**/api/core/conversations/channel/{multi_ch['id']}/input-requests",
                handle_delayed_snapshot,
            )

            # Scenario A: offline cancel old question + live new question arrives during 250ms delayed reconnect snapshot
            api_req(
                base_url,
                f"/api/core/conversations/channel/{multi_ch['id']}/messages",
                alice_token,
                method="POST",
                body={"body": "[ask] @bot1 old-q-a"},
            )
            page.locator('[data-testid="question-body"]', has_text="old-q-a").wait_for(timeout=5000)
            page.locator(f'button[aria-label="Cancel {bot1["id"]}"]').wait_for(timeout=5000)

            # Arm delayed snapshot + concurrent live bot2 question, then drop WS and cancel bot1 offline
            snapshot_ctrl["delay"] = True
            snapshot_ctrl["triggered"] = False
            snapshot_ctrl["on_first_hit"] = lambda: api_req(
                base_url,
                f"/api/core/conversations/channel/{multi_ch['id']}/messages",
                alice_token,
                method="POST",
                body={"body": "[ask] @bot2 new-q-a"},
            )
            page.evaluate("() => { for (const s of window.__testSockets) { try { s.close(4000, 'sim_drop_a'); } catch {} } }")
            api_req(
                base_url,
                f"/api/core/conversations/channel/{multi_ch['id']}/cancel",
                alice_token,
                method="POST",
                body={"agentId": bot1["id"]},
            )
            # Wait for live new-q-a AND delayed snapshot completion -> old-q-a MUST be gone, new-q-a MUST remain!
            page.locator('[data-testid="question-body"]', has_text="new-q-a").wait_for(timeout=5000)
            page.locator('[data-testid="question-body"]', has_text="old-q-a").wait_for(state="detached", timeout=5000)
            page.locator(f'button[aria-label="Cancel {bot1["id"]}"]').wait_for(
                state="detached", timeout=5000
            )
            page.wait_for_timeout(350)
            assert page.locator('[data-testid="question-body"]', has_text="old-q-a").count() == 0, "Scenario A: stale old-q-a remained!"
            assert page.locator('[data-testid="question-body"]', has_text="new-q-a").count() == 1, "Scenario A: live new-q-a missing!"
            assert page.get_by_role("button", name="proceed").count() == 1, "Scenario A: expected exactly 1 pending question!"
            assert page.locator(f'button[aria-label="Cancel {bot2["id"]}"]').count() == 1
            snapshot_ctrl["delay"] = False
            answer_question_option(page, "proceed")
            page.get_by_text("Fake received answer: proceed").wait_for(timeout=5000)
            print("[e2e] P1 #2A (R4) PASSED: Offline cancel + live new question during 250ms delayed snapshot -> 1 run, 1 question")

            # Scenario B: offline bot1 asks question + while 250ms reconnect snapshot is in flight, bot2 asks via live WS
            snapshot_ctrl["delay"] = True
            snapshot_ctrl["triggered"] = False
            snapshot_ctrl["on_first_hit"] = lambda: api_req(
                base_url,
                f"/api/core/conversations/channel/{multi_ch['id']}/messages",
                alice_token,
                method="POST",
                body={"body": "[ask] @bot2 live-bot2-b"},
            )
            page.evaluate("() => { for (const s of window.__testSockets) { try { s.close(4000, 'sim_drop_b'); } catch {} } }")
            api_req(
                base_url,
                f"/api/core/conversations/channel/{multi_ch['id']}/messages",
                alice_token,
                method="POST",
                body={"body": "[ask] @bot1 offline-bot1-b"},
            )
            # Wait for BOTH offline bot1 AND live bot2 questions to be rendered simultaneously!
            page.locator('[data-testid="question-body"]', has_text="offline-bot1-b").wait_for(timeout=5000)
            page.locator('[data-testid="question-body"]', has_text="live-bot2-b").wait_for(timeout=5000)
            page.locator(f'button[aria-label="Cancel {bot1["id"]}"]').wait_for(timeout=5000)
            page.locator(f'button[aria-label="Cancel {bot2["id"]}"]').wait_for(timeout=5000)
            page.wait_for_timeout(350)
            assert page.locator('[data-testid="question-body"]', has_text="offline-bot1-b").count() == 1, "Scenario B: bot1 question dropped!"
            assert page.locator('[data-testid="question-body"]', has_text="live-bot2-b").count() == 1, "Scenario B: bot2 question dropped!"
            assert page.get_by_role("button", name="proceed").count() == 2, "Scenario B: expected exactly 2 pending questions!"
            snapshot_ctrl["delay"] = False
            api_req(
                base_url,
                f"/api/core/conversations/channel/{multi_ch['id']}/cancel",
                alice_token,
                method="POST",
                body={},
            )
            page.locator('[data-testid="question-body"]', has_text="offline-bot1-b").wait_for(state="detached", timeout=5000)
            page.locator('[data-testid="question-body"]', has_text="live-bot2-b").wait_for(state="detached", timeout=5000)
            print("[e2e] P1 #2B (R4) PASSED: Offline bot1 + live bot2 during 250ms delayed snapshot -> 2 runs, 2 questions")

            # P1 #9 + Tail-first lazy scroll pagination: 105 messages -> initial load fetches ONLY latest 30,
            # auto-scrolls to bottom, scrolling up loads older pages on demand with preserved scroll anchor,
            # and sending #106 appends in-place with ZERO refetch storm and ZERO pagination gap.
            pag_ch = api_req(
                base_url,
                f"/api/core/projects/{project_id}/channels",
                alice_token,
                method="POST",
                body={"name": "pagination", "type": "text"},
            )
            for i in range(1, 106):
                api_req(
                    base_url,
                    f"/api/core/conversations/channel/{pag_ch['id']}/messages",
                    alice_token,
                    method="POST",
                    body={"body": f"PAG-MSG-{i}"},
                )

            pag_msg_gets = []

            def on_pag_request(req):
                if req.method == "GET" and f"/api/core/conversations/channel/{pag_ch['id']}/messages" in req.url:
                    pag_msg_gets.append(req.url)

            page.on("request", on_pag_request)
            try:
                page.reload(wait_until="networkidle")
                page.get_by_role("button", name="# pagination").wait_for(timeout=5000)
                page.get_by_role("button", name="# pagination").click()
                page.get_by_text("PAG-MSG-105", exact=True).wait_for(timeout=5000)
                page.get_by_text("PAG-MSG-76", exact=True).wait_for(timeout=5000)
                # Only latest 30 messages loaded initially (single GET, older history not mounted yet)
                assert len(pag_msg_gets) == 1, f"Expected 1 initial GET for tail 30, got {len(pag_msg_gets)}: {pag_msg_gets}"
                assert page.get_by_text("PAG-MSG-75", exact=True).count() == 0, "Expected PAG-MSG-75 not yet rendered on initial tail load"

                # Verify container auto-scrolled to latest message at the bottom
                scroll_box = page.get_by_test_id("chat-scroll-container")
                init_metrics = scroll_box.evaluate(
                    "el => ({ top: el.scrollTop, height: el.scrollHeight, client: el.clientHeight })"
                )
                assert init_metrics["height"] > init_metrics["client"], f"Expected scrollable 30-msg list: {init_metrics}"
                assert init_metrics["height"] - init_metrics["top"] - init_metrics["client"] <= 120, (
                    f"Expected initial auto-scroll to bottom: {init_metrics}"
                )

                # Scroll back to top -> automatically loads earlier page (46..75) and preserves scroll anchor!
                scroll_box.evaluate("el => { el.scrollTop = 0; el.dispatchEvent(new Event('scroll')); }")
                page.get_by_text("PAG-MSG-75", exact=True).wait_for(timeout=5000)
                page.get_by_text("PAG-MSG-46", exact=True).wait_for(timeout=5000)
                after_prepend_top = scroll_box.evaluate("el => el.scrollTop")
                assert after_prepend_top > 100, f"Expected scroll anchor preserved after prepend, got scrollTop={after_prepend_top}"

                # Load remaining earlier pages until PAG-MSG-1 is reached (and Load earlier button disappears)
                while page.get_by_text("PAG-MSG-1", exact=True).count() == 0:
                    page.get_by_role("button", name="Load earlier messages").click()
                    page.wait_for_timeout(150)
                page.get_by_text("PAG-MSG-1", exact=True).wait_for(timeout=5000)
                page.get_by_text("PAG-MSG-6", exact=True).wait_for(timeout=5000)
                assert page.get_by_role("button", name="Load earlier messages").count() == 0

                # Now send #106 -> appends in-place with ZERO extra GET refetches and ZERO gap!
                gets_before_send = len(pag_msg_gets)
                composer = page.get_by_label("Message", exact=True)
                composer.fill("PAG-MSG-106")
                page.get_by_role("button", name="Send").click()
                page.get_by_text("PAG-MSG-106", exact=True).wait_for(timeout=5000)
                page.wait_for_timeout(200)
                assert len(pag_msg_gets) == gets_before_send, (
                    f"Expected 0 extra GET refetches after send, got {len(pag_msg_gets) - gets_before_send}"
                )
                assert page.get_by_text("PAG-MSG-1", exact=True).is_visible()
                assert page.get_by_text("PAG-MSG-5", exact=True).is_visible()
                assert page.get_by_text("PAG-MSG-6", exact=True).is_visible(), "Gap detected: PAG-MSG-6 disappeared!"
                assert page.get_by_text("PAG-MSG-75", exact=True).is_visible()
                assert page.get_by_text("PAG-MSG-76", exact=True).is_visible()
                print("[e2e] P1 #9 PASSED: tail-first 30-msg load, bottom snap, scroll-up lazy load + anchor preserve, 0-refetch 106th send, ZERO gap")
            finally:
                page.remove_listener("request", on_pag_request)

            # M2 Batch 4a: Workspace Files plugin UI slot (browse, open, edit & save, save/open race, BOM/Latin-1/CRLF, git tab)
            ws_list = api_req(base_url, f"/api/core/orgs/{org_id}/workspaces", alice_token)
            alice_ws_path = ws_list[0]["path"]
            sample_file = os.path.join(alice_ws_path, "e2e-hello.txt")
            a_file = os.path.join(alice_ws_path, "a.txt")
            b_file = os.path.join(alice_ws_path, "b.txt")
            bom_file = os.path.join(alice_ws_path, "bom.txt")
            latin1_file = os.path.join(alice_ws_path, "latin1.txt")
            crlf_file = os.path.join(alice_ws_path, "crlf.txt")
            twice_file = os.path.join(alice_ws_path, "twice.txt")
            reopen_file = os.path.join(alice_ws_path, "reopen.txt")
            remount_file = os.path.join(alice_ws_path, "remount.txt")
            draft_file = os.path.join(alice_ws_path, "draft.txt")
            mixed_file = os.path.join(alice_ws_path, "mixed.txt")
            double_bom_file = os.path.join(alice_ws_path, "double-bom.txt")
            with open(sample_file, "w", encoding="utf-8") as fh:
                fh.write("initial-e2e-content\n")
            with open(a_file, "wb") as fh:
                fh.write(b"A0")
            with open(b_file, "wb") as fh:
                fh.write(b"B0")
            with open(bom_file, "wb") as fh:
                fh.write(b"\xef\xbb\xbfbom-hello\n")
            with open(latin1_file, "wb") as fh:
                fh.write(b"caf\xe9\n")
            with open(crlf_file, "wb") as fh:
                fh.write(b"line1\r\nline2\r\n")
            with open(twice_file, "wb") as fh:
                fh.write(b"0")
            with open(reopen_file, "wb") as fh:
                fh.write(b"0")
            with open(remount_file, "wb") as fh:
                fh.write(b"0")
            with open(draft_file, "wb") as fh:
                fh.write(b"0")
            with open(mixed_file, "wb") as fh:
                fh.write(b"a\r\nb\nc\r\n")
            with open(double_bom_file, "wb") as fh:
                fh.write(b"\xef\xbb\xbf\xef\xbb\xbfa\n")

            open_view(page, "Files")
            page.get_by_test_id("workspace-files-view").wait_for(timeout=5000)
            page.get_by_test_id("ws-entry-e2e-hello.txt").wait_for(timeout=5000)
            page.get_by_test_id("ws-entry-e2e-hello.txt").click()
            monaco_editor = page.locator('[data-testid="workspace-files-view"] .monaco-editor')
            ws_monaco_wait(page)
            assert "initial-e2e-content" in ws_monaco_text(page)
            ws_monaco_fill(page, "edited-in-chromium-e2e\n")
            page.get_by_role("button", name="Save", exact=True).click()
            page.get_by_text("Saved e2e-hello.txt", exact=True).wait_for(timeout=5000)
            with open(sample_file, "r", encoding="utf-8") as fh:
                assert fh.read() == "edited-in-chromium-e2e\n"

            # Batch 4a R1 P1 #1: Delayed PUT for a.txt arrives after switching to & editing b.txt
            page.evaluate(
                """
                () => {
                  const origFetch = window.fetch.bind(window);
                  window.__holdPutResolve = null;
                  window.__holdPutStarted = false;
                  window.__holdGetResolve = null;
                  window.__holdGetStarted = false;
                  window.__restoreWsFetch = () => { window.fetch = origFetch; };
                  window.fetch = async (input, init) => {
                    const url = typeof input === 'string' ? input : input.url;
                    const method = (init?.method || (typeof input !== 'string' ? input.method : 'GET') || 'GET').toUpperCase();
                    if (method === 'PUT' && url.includes('/api/plugins/workspace-files/workspaces/') && url.endsWith('/files')) {
                      const bodyText = typeof init?.body === 'string' ? init.body : '';
                      if (bodyText.includes('"path":"a.txt"') && !window.__holdPutStarted) {
                        window.__holdPutStarted = true;
                        const res = await origFetch(input, init);
                        await new Promise((resolve) => { window.__holdPutResolve = resolve; });
                        return res;
                      }
                    }
                    if (method === 'GET' && url.includes('/api/plugins/workspace-files/workspaces/') && url.includes('/files?path=a.txt')) {
                      if (window.__armHoldGetA && !window.__holdGetStarted) {
                        window.__holdGetStarted = true;
                        const res = await origFetch(input, init);
                        await new Promise((resolve) => { window.__holdGetResolve = resolve; });
                        return res;
                      }
                    }
                    return origFetch(input, init);
                  };
                }
                """
            )
            page.get_by_test_id("ws-entry-a.txt").click()
            page.get_by_test_id("ws-selected-file-path").wait_for(timeout=5000)
            assert page.get_by_test_id("ws-selected-file-path").inner_text() == "a.txt"
            ws_monaco_wait(page)
            assert ws_monaco_text(page) == "A0"
            ws_monaco_fill(page, "A1")
            page.get_by_role("button", name="Save", exact=True).click()
            page.wait_for_function("() => window.__holdPutResolve !== null", timeout=5000)

            # Switch to b.txt while a.txt PUT is still in-flight, edit b.txt, then release a.txt PUT
            page.get_by_test_id("ws-entry-b.txt").click()
            page.wait_for_function(
                "() => document.querySelector('[data-testid=\"ws-selected-file-path\"]')?.textContent === 'b.txt'",
                timeout=5000,
            )
            ws_monaco_wait(page)
            assert ws_monaco_text(page) == "B0"
            ws_monaco_fill(page, "B1")
            page.evaluate("() => { window.__holdPutResolve(); }")
            page.wait_for_timeout(150)
            assert page.get_by_test_id("ws-selected-file-path").inner_text() == "b.txt", (
                "Delayed PUT for a.txt overwrote selectedFile while editing b.txt!"
            )
            assert ws_monaco_text(page) == "B1"
            page.get_by_role("button", name="Save", exact=True).click()
            page.get_by_text("Saved b.txt", exact=True).wait_for(timeout=5000)
            with open(a_file, "rb") as fh:
                assert fh.read() == b"A1", "a.txt was corrupted by b.txt save!"
            with open(b_file, "rb") as fh:
                assert fh.read() == b"B1", "b.txt was not saved cleanly!"

            # Out-of-order GET: click a.txt (delayed GET) -> immediately click b.txt -> release a.txt GET
            page.evaluate("() => { window.__armHoldGetA = true; }")
            page.get_by_test_id("ws-entry-a.txt").click()
            page.wait_for_function("() => window.__holdGetResolve !== null", timeout=5000)
            page.get_by_test_id("ws-entry-b.txt").click()
            page.wait_for_function(
                "() => document.querySelector('[data-testid=\"ws-selected-file-path\"]')?.textContent === 'b.txt'",
                timeout=5000,
            )
            page.evaluate("() => { window.__holdGetResolve(); window.__restoreWsFetch(); }")
            page.wait_for_timeout(150)
            assert page.get_by_test_id("ws-selected-file-path").inner_text() == "b.txt"
            assert ws_monaco_text(page) == "B1"

            # Batch 4a R1 P1 #3: UTF-8 BOM preserved, Latin-1 read-only, CRLF preserved across browser save
            page.get_by_test_id("ws-entry-bom.txt").click()
            page.wait_for_function(
                "() => document.querySelector('[data-testid=\"ws-selected-file-path\"]')?.textContent === 'bom.txt'",
                timeout=5000,
            )
            ws_monaco_wait(page)
            assert ws_monaco_text(page) == "bom-hello\n"
            page.get_by_role("button", name="Save", exact=True).click()
            page.get_by_text("Saved bom.txt", exact=True).wait_for(timeout=5000)
            with open(bom_file, "rb") as fh:
                assert fh.read() == b"\xef\xbb\xbfbom-hello\n", "UTF-8 BOM was stripped on browser Save!"

            page.get_by_test_id("ws-entry-latin1.txt").click()
            page.wait_for_function(
                "() => document.querySelector('[data-testid=\"ws-selected-file-path\"]')?.textContent === 'latin1.txt'",
                timeout=5000,
            )
            page.get_by_test_id("ws-file-readonly").wait_for(timeout=5000)
            assert "Unsupported text encoding" in page.get_by_test_id("ws-file-readonly").inner_text()
            assert page.get_by_role("button", name="Save", exact=True).count() == 0
            assert monaco_editor.count() == 0
            with open(latin1_file, "rb") as fh:
                assert fh.read() == b"caf\xe9\n"

            page.get_by_test_id("ws-entry-crlf.txt").click()
            page.wait_for_function(
                "() => document.querySelector('[data-testid=\"ws-selected-file-path\"]')?.textContent === 'crlf.txt'",
                timeout=5000,
            )
            ws_monaco_wait(page)
            assert ws_monaco_text(page) == "line1\nline2\n"
            ws_monaco_fill(page, "line1X\nline2\n")
            page.get_by_role("button", name="Save", exact=True).click()
            page.get_by_text("Saved crlf.txt", exact=True).wait_for(timeout=5000)
            with open(crlf_file, "rb") as fh:
                assert fh.read() == b"line1X\r\nline2\r\n", "CRLF line endings were converted to LF on Save!"

            # Batch 4a R2 P1: Pre-send delayed PUT serialization for same-file consecutive saves, reopen-save, and stale Saved guard
            page.evaluate(
                """
                () => {
                  const origFetch = window.fetch.bind(window);
                  window.__preHoldTarget = null;
                  window.__preHoldResolve = null;
                  window.__preHoldDone = false;
                  window.__restoreR2Fetch = () => { window.fetch = origFetch; };
                  window.fetch = async (input, init) => {
                    const url = typeof input === 'string' ? input : input.url;
                    const method = (init?.method || (typeof input !== 'string' ? input.method : 'GET') || 'GET').toUpperCase();
                    if (method === 'PUT' && url.includes('/api/plugins/workspace-files/workspaces/') && url.endsWith('/files')) {
                      const bodyText = typeof init?.body === 'string' ? init.body : '';
                      if (window.__preHoldTarget && bodyText.includes(`"path":"${window.__preHoldTarget}"`)) {
                        window.__preHoldTarget = null;
                        await new Promise((resolve) => { window.__preHoldResolve = resolve; });
                        const res = await origFetch(input, init);
                        window.__preHoldDone = true;
                        return res;
                      }
                    }
                    return origFetch(input, init);
                  };
                }
                """
            )

            # R2 Scenario 1: twice.txt -> edit v1 & Save (paused pre-send) -> edit v2 & Save -> release v1 -> disk & reopen MUST be v2
            page.evaluate("() => { window.__preHoldTarget = 'twice.txt'; window.__preHoldResolve = null; window.__preHoldDone = false; }")
            page.get_by_test_id("ws-entry-twice.txt").click()
            page.wait_for_function(
                "() => document.querySelector('[data-testid=\"ws-selected-file-path\"]')?.textContent === 'twice.txt'",
                timeout=5000,
            )
            ws_monaco_wait(page)
            ws_monaco_fill(page, "v1")
            page.get_by_role("button", name="Save", exact=True).click()
            page.wait_for_function("() => window.__preHoldResolve !== null", timeout=5000)
            ws_monaco_fill(page, "v2")
            page.get_by_role("button", name="Save", exact=True).click()
            page.wait_for_timeout(120)
            with open(twice_file, "rb") as fh:
                assert fh.read() == b"0", "Second PUT jumped ahead of queued first PUT!"
            page.evaluate("() => { window.__preHoldResolve(); }")
            page.get_by_text("Saved twice.txt", exact=True).wait_for(timeout=5000)
            with open(twice_file, "rb") as fh:
                assert fh.read() == b"v2", "Earlier PUT overwrote newer v2 on twice.txt!"
            page.get_by_test_id("ws-entry-b.txt").click()
            page.wait_for_function(
                "() => document.querySelector('[data-testid=\"ws-selected-file-path\"]')?.textContent === 'b.txt'",
                timeout=5000,
            )
            page.get_by_test_id("ws-entry-twice.txt").click()
            page.wait_for_function(
                "() => document.querySelector('[data-testid=\"ws-selected-file-path\"]')?.textContent === 'twice.txt'",
                timeout=5000,
            )
            ws_monaco_wait(page)
            assert ws_monaco_text(page) == "v2"

            # R2 Scenario 2: reopen.txt -> Save v1 (paused pre-send) -> switch to b.txt -> reopen -> Save v2 -> release v1 -> disk & reopen MUST be v2
            page.evaluate("() => { window.__preHoldTarget = 'reopen.txt'; window.__preHoldResolve = null; window.__preHoldDone = false; }")
            page.get_by_test_id("ws-entry-reopen.txt").click()
            page.wait_for_function(
                "() => document.querySelector('[data-testid=\"ws-selected-file-path\"]')?.textContent === 'reopen.txt'",
                timeout=5000,
            )
            ws_monaco_wait(page)
            ws_monaco_fill(page, "v1")
            page.get_by_role("button", name="Save", exact=True).click()
            page.wait_for_function("() => window.__preHoldResolve !== null", timeout=5000)
            page.get_by_test_id("ws-entry-b.txt").click()
            page.wait_for_function(
                "() => document.querySelector('[data-testid=\"ws-selected-file-path\"]')?.textContent === 'b.txt'",
                timeout=5000,
            )
            page.get_by_test_id("ws-entry-reopen.txt").click()
            page.wait_for_function(
                "() => document.querySelector('[data-testid=\"ws-selected-file-path\"]')?.textContent === 'reopen.txt'",
                timeout=5000,
            )
            ws_monaco_wait(page)
            ws_monaco_fill(page, "v2")
            page.get_by_role("button", name="Save", exact=True).click()
            page.evaluate("() => { window.__preHoldResolve(); }")
            page.get_by_text("Saved reopen.txt", exact=True).wait_for(timeout=5000)
            with open(reopen_file, "rb") as fh:
                assert fh.read() == b"v2", "Switch+reopen earlier PUT overwrote newer v2!"
            page.get_by_test_id("ws-entry-b.txt").click()
            page.wait_for_function(
                "() => document.querySelector('[data-testid=\"ws-selected-file-path\"]')?.textContent === 'b.txt'",
                timeout=5000,
            )
            page.get_by_test_id("ws-entry-reopen.txt").click()
            page.wait_for_function(
                "() => document.querySelector('[data-testid=\"ws-selected-file-path\"]')?.textContent === 'reopen.txt'",
                timeout=5000,
            )
            ws_monaco_wait(page)
            assert ws_monaco_text(page) == "v2"

            # R2 Scenario 3: draft.txt -> Save v1 (paused) -> edit to v2 without saving -> release v1 -> MUST NOT display stale Saved & stays dirty!
            page.evaluate("() => { window.__preHoldTarget = 'draft.txt'; window.__preHoldResolve = null; window.__preHoldDone = false; }")
            page.get_by_test_id("ws-entry-draft.txt").click()
            page.wait_for_function(
                "() => document.querySelector('[data-testid=\"ws-selected-file-path\"]')?.textContent === 'draft.txt'",
                timeout=5000,
            )
            ws_monaco_wait(page)
            ws_monaco_fill(page, "v1")
            page.get_by_role("button", name="Save", exact=True).click()
            page.wait_for_function("() => window.__preHoldResolve !== null", timeout=5000)
            ws_monaco_fill(page, "v2")
            page.evaluate("() => { window.__preHoldResolve(); }")
            page.wait_for_function("() => window.__preHoldDone === true", timeout=5000)
            page.wait_for_timeout(150)
            assert ws_monaco_text(page) == "v2"
            assert page.get_by_test_id("ws-file-tab-draft.txt").get_by_role("status", name="Unsaved changes").count() == 1

            # R3 P1: remount.txt -> Save v1 (paused pre-send) -> unmount Files via # alice-secret -> remount Files -> Save v2 -> release v1 -> disk & reopen MUST be v2!
            page.evaluate("() => { window.__preHoldTarget = 'remount.txt'; window.__preHoldResolve = null; window.__preHoldDone = false; }")
            page.get_by_test_id("ws-entry-remount.txt").click()
            page.wait_for_function(
                "() => document.querySelector('[data-testid=\"ws-selected-file-path\"]')?.textContent === 'remount.txt'",
                timeout=5000,
            )
            ws_monaco_wait(page)
            ws_monaco_fill(page, "v1")
            page.get_by_role("button", name="Save", exact=True).click()
            page.wait_for_function("() => window.__preHoldResolve !== null", timeout=5000)
            # Navigate to Chat so AppShell unmounts WorkspaceFilesView completely
            page.get_by_role("button", name="# alice-secret").click()
            page.get_by_test_id("workspace-files-view").wait_for(state="detached", timeout=5000)
            # Remount Files view and save v2 to remount.txt while v1 is still paused pre-send
            open_view(page, "Files")
            page.get_by_test_id("workspace-files-view").wait_for(timeout=5000)
            page.get_by_test_id("ws-entry-remount.txt").wait_for(timeout=5000)
            page.get_by_test_id("ws-entry-remount.txt").click()
            page.wait_for_function(
                "() => document.querySelector('[data-testid=\"ws-selected-file-path\"]')?.textContent === 'remount.txt'",
                timeout=5000,
            )
            ws_monaco_wait(page)
            ws_monaco_fill(page, "v2")
            page.get_by_role("button", name="Save", exact=True).click()
            page.wait_for_timeout(120)
            with open(remount_file, "rb") as fh:
                assert fh.read() == b"0", "Remounted Files view sent v2 before queued v1!"
            page.evaluate("() => { window.__preHoldResolve(); window.__restoreR2Fetch(); }")
            page.get_by_text("Saved remount.txt", exact=True).wait_for(timeout=5000)
            with open(remount_file, "rb") as fh:
                assert fh.read() == b"v2", "An old Files view overwrote the newer save after remount!"
            page.get_by_test_id("ws-entry-b.txt").click()
            page.wait_for_function(
                "() => document.querySelector('[data-testid=\"ws-selected-file-path\"]')?.textContent === 'b.txt'",
                timeout=5000,
            )
            page.get_by_test_id("ws-entry-remount.txt").click()
            page.wait_for_function(
                "() => document.querySelector('[data-testid=\"ws-selected-file-path\"]')?.textContent === 'remount.txt'",
                timeout=5000,
            )
            ws_monaco_wait(page)
            assert ws_monaco_text(page) == "v2"

            # R2 P2: Mixed CRLF/LF read-only & BOM followed by leading U+FEFF lossless double-save
            page.get_by_test_id("ws-entry-mixed.txt").click()
            page.wait_for_function(
                "() => document.querySelector('[data-testid=\"ws-selected-file-path\"]')?.textContent === 'mixed.txt'",
                timeout=5000,
            )
            page.get_by_test_id("ws-file-readonly").wait_for(timeout=5000)
            assert "Mixed line endings" in page.get_by_test_id("ws-file-readonly").inner_text()
            assert page.get_by_role("button", name="Save", exact=True).count() == 0
            assert monaco_editor.count() == 0
            with open(mixed_file, "rb") as fh:
                assert fh.read() == b"a\r\nb\nc\r\n"

            page.get_by_test_id("ws-entry-double-bom.txt").click()
            page.wait_for_function(
                "() => document.querySelector('[data-testid=\"ws-selected-file-path\"]')?.textContent === 'double-bom.txt'",
                timeout=5000,
            )
            page.get_by_role("button", name="Save", exact=True).click()
            page.get_by_text("Saved double-bom.txt", exact=True).wait_for(timeout=5000)
            with open(double_bom_file, "rb") as fh:
                assert fh.read() == b"\xef\xbb\xbf\xef\xbb\xbfa\n", "Leading U+FEFF body char lost on first Save!"
            page.get_by_role("button", name="Save", exact=True).click()
            page.wait_for_timeout(150)
            with open(double_bom_file, "rb") as fh:
                assert fh.read() == b"\xef\xbb\xbf\xef\xbb\xbfa\n", "Leading U+FEFF body char lost on second Save!"

            page.get_by_role("button", name="Changes", exact=True).click()
            page.get_by_text("This workspace is not a Git repository.", exact=True).wait_for(timeout=5000)
            print("[e2e] M2 Batch 4a PASSED: Workspace Files Monaco UI + save/open/consecutive races + BOM/double-BOM/Latin-1/CRLF/mixed + Git")

            # M-FE6 Workspace Files extensions: multi-tab (pin + preview), inline Search, real Git diff (.monaco-diff-editor + Raw patch), and shell.overlays
            ws_view = page.get_by_test_id("workspace-files-view")
            ws_view.get_by_role("button", name="Files", exact=True).first.click()
            page.get_by_test_id("ws-entry-e2e-hello.txt").dblclick()
            ws_monaco_wait(page)
            page.get_by_test_id("ws-entry-a.txt").click()
            page.wait_for_function(
                "() => document.querySelector('[data-testid=\"ws-selected-file-path\"]')?.textContent === 'a.txt'",
                timeout=5000,
            )
            page.get_by_test_id("ws-file-tab-e2e-hello.txt").click()
            page.wait_for_function(
                "() => document.querySelector('[data-testid=\"ws-selected-file-path\"]')?.textContent === 'e2e-hello.txt'",
                timeout=5000,
            )

            page.get_by_label("Search workspace").fill("edited-in-chromium-e2e")
            page.get_by_label("Search workspace").press("Enter")
            page.get_by_role("list", name="Search results").get_by_text("e2e-hello.txt").first.wait_for(timeout=5000)
            page.get_by_label("Clear search").click()

            subprocess.run(["git", "init"], cwd=alice_ws_path, check=True, capture_output=True)
            subprocess.run(["git", "config", "user.email", "e2e@example.com"], cwd=alice_ws_path, check=True, capture_output=True)
            subprocess.run(["git", "config", "user.name", "E2E"], cwd=alice_ws_path, check=True, capture_output=True)
            subprocess.run(["git", "add", "e2e-hello.txt"], cwd=alice_ws_path, check=True, capture_output=True)
            subprocess.run(["git", "commit", "-m", "init e2e"], cwd=alice_ws_path, check=True, capture_output=True)
            with open(sample_file, "w", encoding="utf-8") as fh:
                fh.write("edited-in-chromium-e2e\ngit-diff-added-line\n")

            page.get_by_role("button", name="Changes", exact=True).click()
            page.get_by_test_id("git-change-e2e-hello.txt").wait_for(timeout=5000)
            page.get_by_test_id("git-change-e2e-hello.txt").click()
            page.get_by_test_id("workspace-git-diff-viewer").wait_for(timeout=5000)
            page.locator('[data-testid="workspace-git-diff-viewer"] .monaco-diff-editor').wait_for(timeout=8000)
            page.get_by_role("button", name="Raw patch", exact=True).click()
            page.get_by_text("+git-diff-added-line").wait_for(timeout=5000)
            subprocess.run(["git", "checkout", "--", "e2e-hello.txt"], cwd=alice_ws_path, check=True, capture_output=True)
            shutil.rmtree(os.path.join(alice_ws_path, ".git"), ignore_errors=True)

            # Verify shell.overlays FilesOverlayHost from Chat header
            page.get_by_role("button", name="# alice-secret").click()
            page.get_by_test_id("workspace-files-view").wait_for(state="detached", timeout=5000)
            page.get_by_label("Toggle Workspace Files").click()
            page.get_by_test_id("files-overlay-host").wait_for(timeout=5000)
            page.get_by_label("Close files overlay").click()
            page.get_by_test_id("files-overlay-host").wait_for(state="detached", timeout=5000)
            print("[e2e] M-FE6 Workspace Files extensions PASSED: multi-tab, Search, Git Monaco diff + Raw patch, and FilesOverlayHost")

            # M2 Batch 4b: Workspace Terminal plugin UI slot (Bun native PTY, xterm.js + WebSocket, stale-response guards, 12.5s idle WS stability, resize, remount lossless replay, clean close)
            page.evaluate(
                """
                () => {
                  const origFetch = window.fetch.bind(window);
                  window.__termHoldFirstList = true;
                  window.__termListHoldResolve = null;
                  window.__restoreTermFetch = () => { window.fetch = origFetch; };
                  window.fetch = async (input, init) => {
                    const url = typeof input === 'string' ? input : input.url;
                    const method = (init?.method || (typeof input !== 'string' ? input.method : 'GET') || 'GET').toUpperCase();
                    if (method === 'GET' && url.includes('/api/plugins/terminal/workspaces/') && url.endsWith('/sessions') && window.__termHoldFirstList) {
                      window.__termHoldFirstList = false;
                      const res = await origFetch(input, init);
                      await new Promise((resolve) => { window.__termListHoldResolve = resolve; });
                      return res;
                    }
                    return origFetch(input, init);
                  };
                }
                """
            )
            open_view(page, "Terminal")
            page.get_by_test_id("terminal-view").wait_for(timeout=5000)
            page.wait_for_function("() => window.__termListHoldResolve !== null", timeout=5000)

            # P2 #2 Scenario A: Create terminal while initial empty GET /sessions is paused, then release empty list -> tab MUST remain!
            page.get_by_role("button", name="+ New Terminal", exact=True).click()
            page.get_by_test_id("terminal-output").wait_for(timeout=5000)
            page.locator('[data-testid="terminal-output"] .xterm').wait_for(timeout=5000)
            page.wait_for_function(
                "() => document.querySelector('[data-testid=\"terminal-status\"]')?.textContent === 'connected'",
                timeout=5000,
            )
            page.evaluate("() => { window.__termListHoldResolve(); }")
            page.wait_for_timeout(150)
            assert page.locator('[data-testid^="terminal-tab-"]').count() == 1, (
                "Delayed initial empty GET /sessions wiped out newly created terminal tab!"
            )
            assert page.get_by_test_id("terminal-status").inner_text() == "connected"

            term_send(page, "pwd; printf '%s_%s\\n' CHROMIUM TERM_OK")
            deadline_t1 = time.time() + 5.0
            while time.time() < deadline_t1:
                if "CHROMIUM_TERM_OK" in term_text(page):
                    break
                page.wait_for_timeout(100)
            term_out_1 = term_text(page)
            assert "CHROMIUM_TERM_OK" in term_out_1, f"Expected CHROMIUM_TERM_OK in xterm output: {term_out_1!r}"
            assert os.path.realpath(alice_ws_path) in term_out_1, f"Terminal cwd mismatch: {term_out_1!r}"

            # P2 #3: Idle WS long-connection stability past Bun's 10s default idleTimeout (wait 12.5s -> 0 reconnects!)
            term_ws_before_idle = page.evaluate(
                "() => (window.__testSockets || []).filter((s) => (s.url || '').includes('/api/plugins/terminal/')).length"
            )
            page.wait_for_timeout(12_500)
            term_ws_after_idle = page.evaluate(
                "() => (window.__testSockets || []).filter((s) => (s.url || '').includes('/api/plugins/terminal/')).length"
            )
            assert term_ws_after_idle == term_ws_before_idle, (
                f"Idle Terminal WS connection dropped and reconnected during 12.5s idle ({term_ws_before_idle} -> {term_ws_after_idle})"
            )
            assert page.get_by_test_id("terminal-status").inner_text() == "connected"

            # Resize terminal and verify real stty size inside PTY
            page.get_by_label("Terminal cols").fill("118")
            page.get_by_label("Terminal rows").fill("36")
            page.get_by_role("button", name="Resize", exact=True).click()
            page.wait_for_timeout(150)
            term_send(page, "stty size; printf '%s_%s\\n' TERM RESIZED_OK")
            deadline_t2 = time.time() + 5.0
            while time.time() < deadline_t2:
                if "TERM_RESIZED_OK" in term_text(page):
                    break
                page.wait_for_timeout(100)
            term_out_2 = term_text(page)
            assert "TERM_RESIZED_OK" in term_out_2, f"Expected TERM_RESIZED_OK in xterm output: {term_out_2!r}"
            assert "36 118" in term_out_2, f"Expected stty size 36 118 in output: {term_out_2!r}"

            # Unmount Terminal view via # alice-secret, emit output via API while detached, remount Terminal -> lossless WS replay!
            term_sessions = api_req(
                base_url,
                f"/api/plugins/terminal/workspaces/{ws_id}/sessions",
                alice_token,
            )["sessions"]
            assert len(term_sessions) == 1
            term_sid = term_sessions[0]["id"]

            page.get_by_role("button", name="# alice-secret").click()
            page.get_by_test_id("terminal-view").wait_for(state="detached", timeout=5000)

            api_req(
                base_url,
                f"/api/plugins/terminal/workspaces/{ws_id}/sessions/{term_sid}/input",
                alice_token,
                method="POST",
                body={"data": "printf '%s_%s\\n' DETACHED RECONNECT_OK\n"},
            )
            time.sleep(0.15)

            open_view(page, "Terminal")
            page.get_by_test_id("terminal-view").wait_for(timeout=5000)
            page.locator('[data-testid="terminal-output"] .xterm').wait_for(timeout=5000)
            deadline_t3 = time.time() + 5.0
            while time.time() < deadline_t3:
                if "DETACHED_RECONNECT_OK" in term_text(page):
                    break
                page.wait_for_timeout(100)
            term_out_3 = term_text(page)
            assert "DETACHED_RECONNECT_OK" in term_out_3, f"Expected DETACHED_RECONNECT_OK on replay: {term_out_3!r}"

            # Multi-tab + rename + exit 7
            page.get_by_role("button", name="+ New Terminal", exact=True).click()
            page.wait_for_function(
                "() => document.querySelectorAll('[data-testid^=\"terminal-tab-\"]').length === 2",
                timeout=5000,
            )
            page.wait_for_function(
                "() => document.querySelector('[data-testid=\"terminal-status\"]')?.textContent === 'connected'",
                timeout=5000,
            )
            page.get_by_role("button", name="Rename Terminal 1", exact=True).click()
            page.locator("#term-rename-input").fill("Shell One")
            page.get_by_role("dialog", name="Rename terminal").get_by_role("button", name="Save", exact=True).click()
            page.wait_for_function(
                "() => (document.querySelector('[data-testid^=\"terminal-tab-\"]')?.textContent || '').includes('Shell One')",
                timeout=5000,
            )

            term2_tab = page.locator('[data-testid^="terminal-tab-"]').nth(1)
            term2_tab.click()
            page.wait_for_function(
                "() => document.querySelector('[data-testid=\"terminal-status\"]')?.textContent === 'connected'",
                timeout=5000,
            )
            term_send(page, "exit 7")
            page.wait_for_function(
                "() => document.querySelector('[data-testid=\"terminal-status\"]')?.textContent === 'exited (7)'",
                timeout=5000,
            )
            assert page.get_by_role("button", name="Resize", exact=True).is_disabled()
            assert page.get_by_role("button", name="Ctrl+C", exact=True).is_disabled()
            page.evaluate("() => { window.__restoreTermFetch(); }")

            # Close both terminal sessions cleanly
            page.get_by_role("button", name="Close Terminal 2").click()
            page.wait_for_function(
                "() => document.querySelectorAll('[data-testid^=\"terminal-tab-\"]').length === 1",
                timeout=5000,
            )
            page.get_by_role("button", name="Close Shell One").click()
            page.wait_for_function(
                "() => document.querySelectorAll('[data-testid^=\"terminal-tab-\"]').length === 0",
                timeout=5000,
            )
            remaining_terms = api_req(
                base_url,
                f"/api/plugins/terminal/workspaces/{ws_id}/sessions",
                alice_token,
            )["sessions"]
            assert len(remaining_terms) == 0
            print("[e2e] M2 Batch 4b PASSED: Workspace Terminal xterm.js + WS PTY + stale list guard + 12.5s idle WS + resize + detached replay + multi-tab + rename + exit(7) + clean close")

            # M-FE6 Terminal Bottom Dock (shell.bottomDocks)
            page.get_by_role("button", name="# alice-secret").click()
            page.get_by_test_id("terminal-view").wait_for(state="detached", timeout=5000)
            page.get_by_label("Toggle Terminal Dock").click()
            page.get_by_test_id("terminal-dock").wait_for(timeout=5000)
            dock_body = page.get_by_test_id("terminal-dock-body")
            dock_body.wait_for(timeout=5000)
            dock_body.get_by_role("button", name="+ New Terminal", exact=True).click()
            dock_body.locator('[data-testid="terminal-output"] .xterm').wait_for(timeout=5000)
            page.wait_for_function(
                "() => document.querySelector('[data-testid=\"terminal-dock-body\"] [data-testid=\"terminal-status\"]')?.textContent === 'connected'",
                timeout=5000,
            )
            term_send(page, "printf '%s_%s\\n' DOCK OK", '[data-testid="terminal-dock-body"] [data-testid="terminal-output"]')
            dock_deadline = time.time() + 5.0
            while time.time() < dock_deadline:
                if "DOCK_OK" in term_text(page, '[data-testid="terminal-dock-body"] [data-testid="terminal-output"]'):
                    break
                page.wait_for_timeout(100)
            assert "DOCK_OK" in term_text(page, '[data-testid="terminal-dock-body"] [data-testid="terminal-output"]')
            dock_body.locator('button[aria-label^="Close "]').first.click()
            page.wait_for_function(
                "() => document.querySelectorAll('[data-testid=\"terminal-dock-body\"] [data-testid^=\"terminal-tab-\"]').length === 0",
                timeout=5000,
            )
            page.get_by_label("Close bottom dock").click()
            page.get_by_test_id("terminal-dock").wait_for(state="detached", timeout=5000)
            print("[e2e] M-FE6 Terminal Dock PASSED: shell.bottomDocks toggle, xterm PTY command, session close, and dock dismiss")

            # M-FE6 Comprehensive Frontend Suite: Theme, AccountSettings, CommandPalette, ProjectSearch, Members, AgentDetails, Entity Edit/Archive, Core Chat, Forum Export, System-Ops, Mobile 390px
            # 1. Theme dark/light toggle + reload persistence (agentx.theme)
            was_dark = page.evaluate("() => document.documentElement.classList.contains('dark')")
            toggle_label = "Switch to light mode" if was_dark else "Switch to dark mode"
            page.get_by_label(toggle_label).click()
            expected_theme = "light" if was_dark else "dark"
            page.wait_for_function(
                f"() => localStorage.getItem('agentx.theme') === '{expected_theme}'",
                timeout=5000,
            )
            page.reload(wait_until="networkidle")
            assert page.evaluate("() => document.documentElement.classList.contains('dark')") == (expected_theme == "dark"), (
                "Theme did not persist across reload!"
            )
            restore_label = "Switch to dark mode" if expected_theme == "light" else "Switch to light mode"
            page.get_by_label(restore_label).click()

            # 2. AccountSettingsDialog (PreferencesTab, Plugins, System & Updates)
            page.get_by_label("Account settings").click()
            settings_dlg = page.get_by_role("dialog", name="Account & Workspace Settings")
            settings_dlg.wait_for(timeout=5000)
            settings_dlg.get_by_label("Density").select_option("compact")
            settings_dlg.get_by_label("Show TTFT").check()
            settings_dlg.get_by_label("Show TPS").check()
            settings_dlg.get_by_label("Density").select_option("comfortable")
            settings_dlg.get_by_role("tab", name="Plugins").click()
            settings_dlg.get_by_test_id("plugin-card-roadmap").wait_for(timeout=5000)
            settings_dlg.get_by_role("tab", name="System & Updates").click()
            settings_dlg.get_by_test_id("settings-section-system-ops").wait_for(timeout=5000)
            settings_dlg.get_by_test_id("system-ops-view").wait_for(timeout=5000)

            # 2b. System-Ops ServerSettings (port + TLS validation + valid save/restore), ToolUpdates check, SelfUpdate check, non-admin RBAC
            orig_srv_port = settings_dlg.locator("#system-ops-listen-port").input_value()
            settings_dlg.locator("#system-ops-listen-port").fill("99999")
            settings_dlg.get_by_text("HTTP port must be between 1 and 65535.").wait_for(timeout=5000)
            assert settings_dlg.get_by_test_id("system-ops-save-server-btn").is_disabled()
            settings_dlg.locator("#system-ops-listen-port").fill("18080")
            settings_dlg.locator("#system-ops-https-enabled").click()
            settings_dlg.get_by_text("HTTPS requires a certificate and private key path or pasted PEM content.").wait_for(timeout=5000)
            assert settings_dlg.get_by_test_id("system-ops-save-server-btn").is_disabled()
            settings_dlg.locator("#system-ops-https-enabled").click()
            settings_dlg.get_by_test_id("system-ops-save-server-btn").click()
            settings_dlg.get_by_test_id("system-ops-server-card").locator('[role="status"]').wait_for(timeout=5000)
            settings_dlg.locator("#system-ops-listen-port").fill(orig_srv_port or "8080")
            settings_dlg.get_by_test_id("system-ops-save-server-btn").click()
            settings_dlg.get_by_test_id("system-ops-server-card").locator('[role="status"]').wait_for(timeout=5000)

            settings_dlg.get_by_test_id("system-ops-tool-check-btn").click()
            page.wait_for_function(
                "() => !document.querySelector('[data-testid=\"system-ops-tool-check-btn\"]')?.disabled",
                timeout=10000,
            )
            settings_dlg.get_by_test_id("system-ops-self-check-btn").click()
            page.wait_for_function(
                "() => !document.querySelector('[data-testid=\"system-ops-self-check-btn\"]')?.disabled",
                timeout=10000,
            )
            page.keyboard.press("Escape")
            settings_dlg.wait_for(state="detached", timeout=5000)

            # Non-admin RBAC check on system-ops API
            bob_login_req_sys = urllib.request.Request(
                f"{base_url}/api/core/auth/login",
                data=json.dumps({"username": "bob", "password": "alicepass"}).encode("utf-8"),
                headers={"content-type": "application/json"},
                method="POST",
            )
            with urllib.request.urlopen(bob_login_req_sys) as r_bob:
                bob_tok_sys = json.loads(r_bob.read().decode("utf-8"))["token"]
            try:
                urllib.request.urlopen(
                    urllib.request.Request(
                        f"{base_url}/api/plugins/system-ops/orgs/org_bob/server-settings",
                        headers={"authorization": f"Bearer {bob_tok_sys}"},
                    )
                )
                raise AssertionError("Expected 403 for secondary-org Bob reading system-ops server-settings")
            except urllib.error.HTTPError as http_err:
                assert http_err.code == 403, f"Expected 403 for Bob system-ops, got {http_err.code}"
            print("[e2e] M-FE6 Theme + AccountSettings + System-Ops PASSED")

            # 3. CommandPalette (Control+k)
            open_view(page, "Roadmap")
            page.keyboard.press("Control+k")
            cmd_search = page.get_by_label("Command palette search")
            cmd_search.wait_for(timeout=5000)
            cmd_search.fill("alice-secret")
            page.get_by_role("option").filter(has_text="alice-secret").first.click()
            page.get_by_label("Message", exact=True).wait_for(timeout=5000)

            # 4. MembersPanel + AgentDetailsPanel ([REDACTED] env preservation + Limits/Channels) + Project/Channel Edit & Archive
            disp_ws_dir = os.path.join(tmp_dir, "ws-entities")
            os.makedirs(disp_ws_dir, exist_ok=True)
            disp_ws = api_req(
                base_url,
                f"/api/core/orgs/{org_id}/workspaces",
                alice_token,
                method="POST",
                body={"name": "entities-ws", "path": disp_ws_dir},
            )
            disp_proj = api_req(
                base_url,
                f"/api/core/orgs/{org_id}/projects",
                alice_token,
                method="POST",
                body={"name": "E2E Entities", "workspaceId": disp_ws["id"]},
            )
            disp_ch = api_req(
                base_url,
                f"/api/core/projects/{disp_proj['id']}/channels",
                alice_token,
                method="POST",
                body={"name": "e2e-entity-ch", "type": "text"},
            )
            page.reload(wait_until="networkidle")
            page.get_by_role("button", name="E2E Entities").click()
            page.get_by_role("button", name="# e2e-entity-ch").click()

            # MembersPanel: toggle bot1, set run workspace override, save, and /clear context
            page.get_by_label("Toggle Members").click()
            members_panel = page.get_by_test_id("members-panel")
            members_panel.wait_for(timeout=5000)
            members_panel.get_by_label(f"Include {bot1['name']}").check()
            members_panel.get_by_label(f"{bot1['name']} run workspace").select_option(disp_ws["id"])
            members_panel.get_by_role("button", name="Save members", exact=True).click()
            members_panel.get_by_role("button", name="Save members", exact=True).wait_for(state="detached", timeout=5000)
            members_panel.get_by_role("button", name="Reset context (/clear)", exact=True).click()
            page.get_by_label("Toggle Members").click()

            # AgentDetailsPanel: Env [REDACTED] preservation + Settings + Channels
            page.get_by_label("Toggle Agent Config").click()
            agent_panel = page.get_by_test_id("agent-details-panel")
            agent_panel.wait_for(timeout=5000)
            agent_panel.get_by_role("tab", name="Channels").click()
            agent_panel.get_by_text("e2e-entity-ch").wait_for(timeout=5000)
            agent_panel.get_by_role("tab", name="Env").click()
            agent_panel.get_by_role("button", name="Add", exact=True).click()
            agent_panel.get_by_label("Variable name").last.fill("E2E_SECRET_ENV")
            agent_panel.get_by_label("Value for E2E_SECRET_ENV").last.fill("super-secret-value")
            agent_panel.get_by_role("button", name="Save env", exact=True).click()
            page.wait_for_function(
                "() => document.querySelector('[data-testid=\"agent-details-panel\"] input[aria-label=\"Value for E2E_SECRET_ENV\"]')?.value === '[REDACTED]'",
                timeout=5000,
            )
            # Add second key without touching redacted E2E_SECRET_ENV -> verify backend keeps super-secret-value!
            agent_panel.get_by_role("button", name="Add", exact=True).click()
            agent_panel.get_by_label("Variable name").last.fill("E2E_PLAIN_ENV")
            agent_panel.get_by_label("Value for E2E_PLAIN_ENV").last.fill("plain-val")
            agent_panel.get_by_role("button", name="Save env", exact=True).click()
            agent_panel.get_by_text("Saved", exact=False).wait_for(timeout=5000)
            conn_env = sqlite3.connect(db_path)
            raw_env_json = conn_env.execute("SELECT env_json FROM agents WHERE id = ?", (bot1["id"],)).fetchone()[0]
            conn_env.close()
            assert json.loads(raw_env_json).get("E2E_SECRET_ENV") == "super-secret-value", (
                f"[REDACTED] env secret was overwritten instead of preserved! env_json={raw_env_json}"
            )
            agent_panel.get_by_role("tab", name="Settings").click()
            page.get_by_label("Toggle Agent Config").click()

            # Channel edit & archive + Project edit & archive
            ch_row = page.locator("div").filter(has=page.get_by_role("button", name="# e2e-entity-ch", exact=True)).last
            ch_row.hover()
            page.get_by_label("Edit channel").first.click()
            page.get_by_label("Channel name").fill("e2e-entity-edited")
            page.get_by_role("button", name="Save channel", exact=True).click()
            page.get_by_role("button", name="# e2e-entity-edited", exact=True).wait_for(timeout=5000)

            page.get_by_label("Archive channel").first.click()
            page.get_by_role("dialog").get_by_role("button", name="Archive", exact=True).click()
            page.get_by_role("button", name="# e2e-entity-edited", exact=True).wait_for(state="detached", timeout=5000)

            page.get_by_label("Project settings").click()
            proj_dlg = page.get_by_role("dialog")
            proj_dlg.get_by_label("Project name").fill("E2E Entities Edited")
            proj_dlg.get_by_role("button", name="Save project", exact=True).click()
            page.get_by_role("button", name="E2E Entities Edited").wait_for(timeout=5000)
            page.get_by_label("Project settings").click()
            page.get_by_role("dialog").get_by_role("button", name="Delete project", exact=True).click()
            page.get_by_role("dialog").get_by_role("button", name="Confirm delete", exact=True).click()
            page.get_by_role("button", name="E2E Entities Edited").wait_for(state="detached", timeout=5000)
            print("[e2e] M-FE6 CommandPalette + ProjectSearch + Members + AgentDetails + Project/Channel Edit & Archive PASSED")

            # 5. Core Chat & Forum on dedicated channel #mfe6-chat in AliceProject
            page.get_by_role("button", name="AliceProject").click()
            mfe6_ch = api_req(
                base_url,
                f"/api/core/projects/{project_id}/channels",
                alice_token,
                method="POST",
                body={"name": "mfe6-chat", "type": "text"},
            )
            api_req(
                base_url,
                f"/api/core/channels/{mfe6_ch['id']}/members",
                alice_token,
                method="PUT",
                body={"members": [{"agentId": bot1["id"]}]},
            )
            page.reload(wait_until="networkidle")
            page.get_by_role("button", name="# mfe6-chat", exact=True).click()
            mfe6_comp = page.get_by_label("Message", exact=True)
            mfe6_comp.wait_for(timeout=5000)

            # 5a. Composer @ and / (and $ skill autocomplete via /skills route)
            mfe6_comp.fill("@bot")
            page.get_by_test_id("composer-mention-menu").wait_for(timeout=5000)
            mfe6_comp.fill("/cle")
            page.get_by_test_id("composer-command-menu").wait_for(timeout=5000)

            def mock_skills_route(route):
                route.fulfill(
                    status=200,
                    content_type="application/json",
                    body=json.dumps([{"name": "e2e-skill", "description": "E2E test skill", "agentHandle": bot1["handle"], "agentName": bot1["name"]}]),
                )

            page.route(f"**/api/core/conversations/channel/{mfe6_ch['id']}/skills", mock_skills_route)
            try:
                page.reload(wait_until="networkidle")
                page.get_by_role("button", name="# mfe6-chat", exact=True).click()
                mfe6_comp = page.get_by_label("Message", exact=True)
                mfe6_comp.fill("$e2e")
                page.get_by_test_id("composer-command-menu").wait_for(timeout=5000)
                page.get_by_test_id("composer-command-menu").get_by_text("/e2e-skill").wait_for(timeout=5000)
                mfe6_comp.fill("")
            finally:
                page.unroute(f"**/api/core/conversations/channel/{mfe6_ch['id']}/skills", mock_skills_route)

            # 5b. Multipart attachment upload (PNG + text) -> inline preview + lightbox + text preview + download link
            import base64 as _b64
            png_path = os.path.join(tmp_dir, "mfe6-sample.png")
            txt_path = os.path.join(tmp_dir, "mfe6-note.txt")
            with open(png_path, "wb") as fh:
                fh.write(_b64.b64decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII="))
            with open(txt_path, "w", encoding="utf-8") as fh:
                fh.write("MFE6_ATTACHMENT_TEXT_CONTENT\n")
            page.locator('input[type="file"]').set_input_files([png_path, txt_path])
            mfe6_comp.fill("MFE6 upload message")
            page.get_by_role("button", name="Send", exact=True).click()
            page.get_by_text("MFE6 upload message", exact=True).wait_for(timeout=8000)
            page.get_by_label("Preview mfe6-sample.png").click()
            page.get_by_test_id("image-preview-image").wait_for(timeout=5000)
            page.keyboard.press("Escape")
            page.get_by_test_id("image-preview-image").wait_for(state="detached", timeout=5000)
            page.get_by_label("Preview attachment").first.click()
            page.get_by_test_id("attachment-text-preview").wait_for(timeout=5000)
            assert "MFE6_ATTACHMENT_TEXT_CONTENT" in page.get_by_test_id("attachment-text-preview").inner_text()
            page.keyboard.press("Escape")
            page.get_by_test_id("attachment-text-preview").wait_for(state="detached", timeout=5000)
            with page.expect_download() as dl_att_info:
                page.get_by_label("Download attachment").first.click()
            assert dl_att_info.value.suggested_filename in ("mfe6-sample.png", "mfe6-note.txt")

            # 5c. Markdown/GFM/KaTeX/Prism code block + workspace:openPath -> FilesOverlayHost + RunProgress plan
            md_body = (
                "Check e2e-hello.txt for details.\n\n"
                "| ColA | ColB |\n| --- | --- |\n| alpha | beta |\n\n"
                "Inline math: $E = mc^2$\n\n"
                "```ts\nconst answer: number = 42;\n```"
            )
            api_req(
                base_url,
                f"/api/core/conversations/channel/{mfe6_ch['id']}/messages",
                alice_token,
                method="POST",
                body={"body": md_body},
            )
            page.locator("table").get_by_text("alpha").first.wait_for(timeout=5000)
            page.locator("span.katex").first.wait_for(timeout=5000)
            page.locator('[data-testid="code-block"] code').filter(has_text="const answer").first.wait_for(timeout=5000)
            assert page.locator('[data-testid="code-block"] span.token').count() >= 1, "Expected Prism token spans in code block!"
            page.locator('button[data-workspace-path="e2e-hello.txt"]').first.click()
            page.get_by_test_id("files-overlay-host").wait_for(timeout=5000)
            page.get_by_label("Close files overlay").click()
            page.get_by_test_id("files-overlay-host").wait_for(state="detached", timeout=5000)

            # RunProgress (fake runtime emits plan steps; expand collapsed Steps 2/2 after completion)
            mfe6_comp.fill("@bot1 Run plan check")
            page.get_by_role("button", name="Send", exact=True).click()
            page.locator('[data-testid="message-body"]', has_text="Fake reply: @Bot1 Run plan check").wait_for(timeout=8000)
            page.get_by_test_id("run-plan").first.click()
            page.get_by_text("Analyze prompt").first.wait_for(timeout=5000)

            # 5d. ProcessTimeline lazy fetch + Goal RunProgress + SubagentSection
            proc_msg_id = "msg_mfe6_proc_1"
            large_out = "LAZY_PROCESS_OUTPUT_OK\n" + ("Z" * 2000)
            proc_meta = json.dumps({
                "goal": {
                    "objective": "Verify MFE6 Goal",
                    "status": "succeeded",
                    "round": 2,
                    "maxRounds": 5,
                    "lastReason": "All checks done",
                },
                "process": [
                    {"type": "thinking", "text": "Inspecting workspace file"},
                    {"type": "tool_call", "toolCallId": "tc_mfe6_1", "toolName": "read_file", "input": {"path": "e2e-hello.txt"}},
                    {"type": "tool_result", "toolCallId": "tc_mfe6_1", "toolName": "read_file", "output": large_out},
                    {"type": "tool_call", "toolCallId": "tc_sub_1", "toolName": "Agent", "input": {"description": "MFE6 subagent worker"}},
                    {"type": "tool_call", "toolCallId": "tc_sub_child", "parentToolCallId": "tc_sub_1", "toolName": "read_file", "input": {"path": "a.txt"}},
                    {"type": "tool_result", "toolCallId": "tc_sub_child", "parentToolCallId": "tc_sub_1", "toolName": "read_file", "output": "ok"},
                    {"type": "tool_result", "toolCallId": "tc_sub_1", "toolName": "Agent", "output": "Subagent finished"},
                ],
            })
            conn_p = sqlite3.connect(db_path)
            now_p = int(time.time() * 1000)
            conn_p.execute(
                "INSERT INTO messages (id, org_id, conversation_type, conversation_id, sender_type, sender_id, body, metadata_json, created_at, updated_at) VALUES (?, ?, 'channel', ?, 'agent', ?, ?, ?, ?, ?)",
                (proc_msg_id, org_id, mfe6_ch["id"], bot1["id"], "<!-- process-break:0 -->\nLazy process message", proc_meta, now_p, now_p),
            )
            conn_p.commit()
            conn_p.close()
            proc_item_reqs: list[str] = []
            page.on("request", lambda req: proc_item_reqs.append(req.url) if "/process-items/" in req.url else None)
            page.reload(wait_until="networkidle")
            page.get_by_role("button", name="# mfe6-chat", exact=True).click()
            page.get_by_text("Lazy process message").wait_for(timeout=5000)
            page.get_by_text("Verify MFE6 Goal").wait_for(timeout=5000)
            page.get_by_role("button", name="Process").first.click()
            page.get_by_text("1 tool").first.wait_for(timeout=5000)
            page.locator('[data-message-id="msg_mfe6_proc_1"]').get_by_role("button", name="Tools").first.click()
            page.get_by_role("button", name="tc_mfe6_1").first.click()
            page.get_by_text("LAZY_PROCESS_OUTPUT_OK").first.wait_for(timeout=5000)
            assert any("/process-items/" in u for u in proc_item_reqs), f"Expected lazy /process-items/ fetch, got {proc_item_reqs}"

            # 5e. Message edit / quote-reply / retry / delete
            bot_card = page.locator('[data-message-id="msg_mfe6_proc_1"]')
            bot_card.hover()
            replies_before_retry = page.locator('[data-testid="message-body"]', has_text="Fake reply: @Bot1 Run plan check").count()
            bot_card.get_by_label("Retry").click()
            page.wait_for_function(
                f"() => document.querySelectorAll('[data-testid=\"message-body\"]').length > {replies_before_retry} && Array.from(document.querySelectorAll('[data-testid=\"message-body\"]')).filter((el) => (el.textContent || '').includes('Fake reply: @Bot1 Run plan check')).length >= {replies_before_retry + 1}",
                timeout=8000,
            )

            mfe6_comp = page.get_by_label("Message", exact=True)
            mfe6_comp.fill("MFE6_MSG_ORIGINAL")
            page.get_by_role("button", name="Send", exact=True).click()
            page.get_by_text("MFE6_MSG_ORIGINAL", exact=True).wait_for(timeout=5000)
            msg_card = page.locator("[data-message-id]").filter(has_text="MFE6_MSG_ORIGINAL").first
            msg_id = msg_card.get_attribute("data-message-id")
            assert msg_id
            msg_card_by_id = page.locator(f'[data-message-id="{msg_id}"]')
            msg_card_by_id.hover()
            msg_card_by_id.get_by_label("Edit message").click()
            msg_card_by_id.get_by_label("Message body").fill("MFE6_MSG_EDITED")
            msg_card_by_id.get_by_role("button", name="Save", exact=True).click()
            msg_card_by_id.get_by_test_id("message-body").filter(has_text="MFE6_MSG_EDITED").wait_for(timeout=5000)

            msg_card_by_id.hover()
            msg_card_by_id.get_by_label("Reply").click()
            mfe6_comp.fill("MFE6_QUOTE_REPLY")
            page.get_by_role("button", name="Send", exact=True).click()
            page.get_by_test_id("message-body").filter(has_text="MFE6_QUOTE_REPLY").wait_for(timeout=5000)

            page.once("dialog", lambda d: d.accept())
            msg_card_by_id.hover()
            msg_card_by_id.get_by_label("Delete message").click()
            msg_card_by_id.wait_for(state="detached", timeout=5000)

            # 5f. ThreadForum post + edit + Markdown export (?process=1) + archive
            mfe6_forum = api_req(
                base_url,
                f"/api/core/projects/{project_id}/channels",
                alice_token,
                method="POST",
                body={"name": "mfe6-forum", "type": "forum"},
            )
            page.reload(wait_until="networkidle")
            page.get_by_role("button", name="Forum: mfe6-forum", exact=True).click()
            page.get_by_label("Post title").fill("MFE6 Forum Title")
            page.get_by_label("Post body").fill("MFE6 Forum Body")
            page.get_by_role("button", name="Create post", exact=True).click()
            page.get_by_text("MFE6 Forum Body").wait_for(timeout=5000)
            page.get_by_label("Export post as Markdown").click()
            page.get_by_label("Include thinking and tool calls").check()
            export_urls: list[str] = []
            page.on("request", lambda req: export_urls.append(req.url) if "/export" in req.url else None)
            with page.expect_download() as dl_info:
                page.get_by_role("button", name="Export", exact=True).click()
            dl = dl_info.value
            assert dl.suggested_filename.endswith(".md")
            assert any("process=1" in u for u in export_urls), f"Expected ?process=1 export request, got {export_urls}"

            page.get_by_label("Back to posts").click()
            forum_sec = page.locator('section[aria-label="Threads"]')
            forum_sec.get_by_text("MFE6 Forum Title").wait_for(timeout=5000)
            forum_sec.get_by_label("Edit post").first.click()
            forum_sec.locator('input[value="MFE6 Forum Title"]').fill("MFE6 Forum Title Edited")
            forum_sec.get_by_label("Save post").first.click()
            forum_sec.get_by_text("MFE6 Forum Title Edited").wait_for(timeout=5000)

            # ProjectSearchDialog: search forum post title & jump to it
            page.get_by_role("button", name="# mfe6-chat", exact=True).click()
            page.get_by_label("Search projects", exact=True).click()
            search_dlg_input = page.get_by_label("Search threads and messages")
            search_dlg_input.wait_for(timeout=5000)
            search_dlg_input.fill("MFE6 Forum Title Edited")
            page.get_by_role("dialog").get_by_text("MFE6 Forum Title Edited").first.click()
            page.get_by_text("MFE6 Forum Body").wait_for(timeout=5000)
            page.get_by_label("Back to posts").click()

            page.once("dialog", lambda d: d.accept())
            forum_sec.get_by_label("Archive post").first.click()
            forum_sec.get_by_text("MFE6 Forum Title Edited").wait_for(state="detached", timeout=5000)
            print("[e2e] M-FE6 Core Chat + Attachment Lightbox + Markdown/KaTeX/Prism/workspacePath + RunProgress + ProcessTimeline + ThreadForum Export PASSED")

            # 6. Mobile (390x844) responsive shell + MobileNavDrawer + Sheet
            page.set_viewport_size({"width": 390, "height": 844})
            page.get_by_test_id("mobile-shell").wait_for(timeout=5000)
            page.get_by_label("Navigation").click()
            page.get_by_test_id("mobile-nav-drawer").wait_for(timeout=5000)
            page.get_by_test_id("mobile-nav-drawer").get_by_role("button", name="# alice-secret", exact=True).click()
            page.get_by_test_id("mobile-nav-drawer").wait_for(state="detached", timeout=5000)
            page.get_by_label("Toggle Terminal Dock").click()
            page.get_by_test_id("terminal-dock-body").wait_for(timeout=5000)
            page.get_by_label("Close sheet").wait_for(timeout=5000)
            page.get_by_label("Close sheet").click()
            page.set_viewport_size({"width": 1440, "height": 900})
            page.get_by_test_id("desktop-shell").wait_for(timeout=5000)
            print("[e2e] M-FE6 Mobile (390px) Responsive Shell PASSED")

            # 7. Verify settings.sections tabs for notifications and mcp-bridge in AccountSettingsDialog
            page.get_by_label("Account settings").click()
            settings_dlg2 = page.get_by_role("dialog", name="Account & Workspace Settings")
            settings_dlg2.wait_for(timeout=5000)
            settings_dlg2.get_by_role("tab", name="Notifications").click()
            settings_dlg2.get_by_test_id("settings-section-notifications").wait_for(timeout=5000)
            settings_dlg2.get_by_role("tab", name="MCP & Tools").click()
            settings_dlg2.get_by_test_id("settings-section-mcp-bridge").wait_for(timeout=5000)
            page.keyboard.press("Escape")
            settings_dlg2.wait_for(state="detached", timeout=5000)
            print("[e2e] M-FE6 AccountSettings notifications & mcp-bridge settings.sections PASSED")

            # M3 Batch 1: @agentx/plugin-roadmap (SQLite p_roadmap_* persistence, delayed initial GET guard, reorder, task toggle, unmount/remount, network failure draft recovery)
            page.evaluate(
                """
                () => {
                  const origFetch = window.fetch.bind(window);
                  window.__rmHoldFirstGet = true;
                  window.__rmGetHoldResolve = null;
                  window.__rmFailNextTask = false;
                  window.__restoreRmFetch = () => { window.fetch = origFetch; };
                  window.fetch = async (input, init) => {
                    const url = typeof input === 'string' ? input : input.url;
                    const method = (init?.method || (typeof input !== 'string' ? input.method : 'GET') || 'GET').toUpperCase();
                    if (method === 'GET' && url.includes('/api/plugins/roadmap/projects/') && window.__rmHoldFirstGet) {
                      window.__rmHoldFirstGet = false;
                      const res = await origFetch(input, init);
                      await new Promise((resolve) => { window.__rmGetHoldResolve = resolve; });
                      return res;
                    }
                    if (method === 'POST' && url.includes('/api/plugins/roadmap/stages/') && url.endsWith('/tasks') && window.__rmFailNextTask) {
                      window.__rmFailNextTask = false;
                      throw new TypeError('Failed to fetch');
                    }
                    return origFetch(input, init);
                  };
                }
                """
            )
            open_view(page, "Roadmap")
            page.get_by_test_id("roadmap-view").wait_for(timeout=5000)
            page.wait_for_function("() => window.__rmGetHoldResolve !== null", timeout=5000)

            # Create stage while initial empty GET is paused, then release stale empty GET -> created stage MUST remain!
            page.get_by_label("New stage name").fill("M3 Core")
            page.get_by_role("button", name="Add stage", exact=True).click()
            page.wait_for_function(
                "() => (document.querySelector('[data-testid=\"roadmap-view\"]')?.textContent || '').includes('M3 Core')",
                timeout=5000,
            )
            page.evaluate("() => { window.__rmGetHoldResolve(); }")
            page.wait_for_timeout(150)
            assert page.locator('[data-testid^="roadmap-stage-name-"]').count() == 1, (
                "Stale initial empty GET wiped out newly created roadmap stage!"
            )

            # Create second stage, reorder it above first, add tasks, toggle completion & status
            page.get_by_label("New stage name").fill("M3 Polish")
            page.get_by_role("button", name="Add stage", exact=True).click()
            page.wait_for_function(
                "() => document.querySelectorAll('[data-testid^=\"roadmap-stage-name-\"]').length === 2",
                timeout=5000,
            )
            page.get_by_role("button", name="Move stage M3 Polish up", exact=True).click()
            page.wait_for_function(
                "() => document.querySelectorAll('[data-testid^=\"roadmap-stage-name-\"]')[0]?.textContent === 'M3 Polish'",
                timeout=5000,
            )

            page.get_by_label("New task for M3 Core").fill("Ship SQLite migrations")
            page.locator('[data-testid^="roadmap-stage-"]', has_text="M3 Core").get_by_role("button", name="Add task", exact=True).click()
            page.wait_for_function(
                "() => (document.querySelector('[data-testid=\"roadmap-summary\"]')?.textContent || '').includes('0/1 tasks completed')",
                timeout=5000,
            )
            page.get_by_label("Complete Ship SQLite migrations").click()
            page.wait_for_function(
                "() => (document.querySelector('[data-testid=\"roadmap-summary\"]')?.textContent || '').includes('1/1 tasks completed')",
                timeout=5000,
            )

            # Network failure on add task -> draft restored & alert shown without page errors
            page.evaluate("() => { window.__rmFailNextTask = true; }")
            task_input_core = page.get_by_label("New task for M3 Core")
            task_input_core.fill("Recovered Task Draft")
            page.locator('[data-testid^="roadmap-stage-"]', has_text="M3 Core").get_by_role("button", name="Add task", exact=True).click()
            page.locator('[data-testid="roadmap-view"] [role="alert"]').wait_for(timeout=5000)
            assert task_input_core.input_value() == "Recovered Task Draft"
            page.evaluate("() => { window.__restoreRmFetch(); }")

            # Unmount via # alice-secret and remount Roadmap -> persisted order & completion survive!
            page.get_by_role("button", name="# alice-secret").click()
            page.get_by_test_id("roadmap-view").wait_for(state="detached", timeout=5000)
            open_view(page, "Roadmap")
            page.get_by_test_id("roadmap-view").wait_for(timeout=5000)
            page.wait_for_function(
                "() => document.querySelectorAll('[data-testid^=\"roadmap-stage-name-\"]')[0]?.textContent === 'M3 Polish'",
                timeout=5000,
            )
            assert "1/1 tasks completed" in page.get_by_test_id("roadmap-summary").inner_text()

            # Delete stage cascades child task cleanly
            page.get_by_role("button", name="Delete M3 Core", exact=True).click()
            page.wait_for_function(
                "() => (document.querySelector('[data-testid=\"roadmap-summary\"]')?.textContent || '').includes('1 stage(s) · 0/0 tasks completed')",
                timeout=5000,
            )
            page.get_by_role("button", name="Delete M3 Polish", exact=True).click()
            page.wait_for_function(
                "() => (document.querySelector('[data-testid=\"roadmap-summary\"]')?.textContent || '').includes('0 stage(s) · 0/0 tasks completed')",
                timeout=5000,
            )

            # M3 Batch 1 R1 P2 #1: Consecutive independent stage moves (B up, then D up) while 1st move is paused -> MUST produce B, A, D, C!
            for sname in ["Stage A", "Stage B", "Stage C", "Stage D"]:
                page.get_by_label("New stage name").fill(sname)
                page.get_by_role("button", name="Add stage", exact=True).click()
                page.wait_for_function(
                    f"() => (document.querySelector('[data-testid=\"roadmap-view\"]')?.textContent || '').includes('{sname}')",
                    timeout=5000,
                )

            page.evaluate(
                """
                () => {
                  const origFetch = window.fetch.bind(window);
                  window.__rmHoldNextMove = true;
                  window.__rmMoveHoldResolve = null;
                  window.__rmHoldNextCreatePost = false;
                  window.__rmCreatePostHoldResolve = null;
                  window.__rmFailNextGetAfterPost = false;
                  window.__rmSawPostForRefreshFail = false;
                  window.__restoreRmR1Fetch = () => { window.fetch = origFetch; };
                  window.fetch = async (input, init) => {
                    const url = typeof input === 'string' ? input : input.url;
                    const method = (init?.method || (typeof input !== 'string' ? input.method : 'GET') || 'GET').toUpperCase();
                    if (method === 'POST' && url.includes('/api/plugins/roadmap/stages/') && url.endsWith('/move') && window.__rmHoldNextMove) {
                      window.__rmHoldNextMove = false;
                      await new Promise((resolve) => { window.__rmMoveHoldResolve = resolve; });
                      return origFetch(input, init);
                    }
                    if (method === 'POST' && url.includes('/api/plugins/roadmap/projects/') && url.endsWith('/stages') && window.__rmHoldNextCreatePost) {
                      window.__rmHoldNextCreatePost = false;
                      await new Promise((resolve) => { window.__rmCreatePostHoldResolve = resolve; });
                      return origFetch(input, init);
                    }
                    if (method === 'POST' && url.includes('/api/plugins/roadmap/projects/') && url.endsWith('/stages') && window.__rmFailNextGetAfterPost) {
                      const res = await origFetch(input, init);
                      window.__rmSawPostForRefreshFail = true;
                      return res;
                    }
                    if (method === 'GET' && url.includes('/api/plugins/roadmap/projects/') && window.__rmFailNextGetAfterPost && window.__rmSawPostForRefreshFail) {
                      window.__rmFailNextGetAfterPost = false;
                      window.__rmSawPostForRefreshFail = false;
                      throw new TypeError('Failed to fetch');
                    }
                    return origFetch(input, init);
                  };
                }
                """
            )

            page.get_by_role("button", name="Move stage Stage B up", exact=True).click()
            page.wait_for_function("() => window.__rmMoveHoldResolve !== null", timeout=5000)
            # Click second independent move (Stage D up) BEFORE first move resolves!
            page.get_by_role("button", name="Move stage Stage D up", exact=True).click()
            page.evaluate("() => { window.__rmMoveHoldResolve(); }")
            page.wait_for_function(
                """
                () => {
                  const names = Array.from(document.querySelectorAll('[data-testid^="roadmap-stage-name-"]')).map((el) => el.textContent);
                  return JSON.stringify(names) === JSON.stringify(['Stage B', 'Stage A', 'Stage D', 'Stage C']);
                }
                """,
                timeout=5000,
            )
            server_stages_after_moves = [
                e["stage"]["name"]
                for e in api_req(base_url, f"/api/plugins/roadmap/projects/{project_id}", alice_token)["stages"]
            ]
            assert server_stages_after_moves == ["Stage B", "Stage A", "Stage D", "Stage C"], (
                f"Consecutive independent moves produced wrong order: {server_stages_after_moves!r}"
            )

            # M3 Batch 1 R1 P2 #2: Remount Roadmap while pre-unmount POST /stages is still paused -> initial GET finishes without stage, then releasing POST auto-refreshes remounted view!
            page.evaluate("() => { window.__rmHoldNextCreatePost = true; window.__rmCreatePostHoldResolve = null; }")
            page.get_by_label("New stage name").fill("Remount Sync Stage")
            page.get_by_role("button", name="Add stage", exact=True).click()
            page.wait_for_function("() => window.__rmCreatePostHoldResolve !== null", timeout=5000)
            # Unmount Roadmap -> Chat -> Remount Roadmap while POST is still paused
            page.get_by_role("button", name="# alice-secret").click()
            page.get_by_test_id("roadmap-view").wait_for(state="detached", timeout=5000)
            open_view(page, "Roadmap")
            page.get_by_test_id("roadmap-view").wait_for(timeout=5000)
            page.wait_for_function(
                "() => document.querySelectorAll('[data-testid^=\"roadmap-stage-name-\"]').length === 4",
                timeout=5000,
            )
            assert "Remount Sync Stage" not in page.get_by_test_id("roadmap-view").inner_text()
            # Release paused pre-unmount POST -> remounted view MUST auto-refresh to 5 stages!
            page.evaluate("() => { window.__rmCreatePostHoldResolve(); }")
            page.wait_for_function(
                "() => (document.querySelector('[data-testid=\"roadmap-view\"]')?.textContent || '').includes('Remount Sync Stage')",
                timeout=5000,
            )

            # M3 Batch 1 R1 P2 #3: Write succeeds (201) + post-write refresh GET throws network error -> MUST NOT restore draft & MUST state write succeeded!
            page.evaluate("() => { window.__rmFailNextGetAfterPost = true; window.__rmSawPostForRefreshFail = false; }")
            stage_input = page.get_by_label("New stage name")
            stage_input.fill("Refresh Fail Stage")
            page.get_by_role("button", name="Add stage", exact=True).click()
            alert_el = page.locator('[data-testid="roadmap-view"] [role="alert"]')
            alert_el.wait_for(timeout=5000)
            alert_text = alert_el.inner_text()
            assert "succeeded" in alert_text and "refreshing the roadmap failed" in alert_text, (
                f"Expected split write-succeeded / refresh-failed alert, got: {alert_text!r}"
            )
            assert stage_input.input_value() == "", (
                f"Draft was wrongly restored after successful write + failed refresh: {stage_input.input_value()!r}"
            )
            page.evaluate("() => { window.__restoreRmR1Fetch(); }")
            server_stages_after_refresh_fail = [
                e["stage"]["name"]
                for e in api_req(base_url, f"/api/plugins/roadmap/projects/{project_id}", alice_token)["stages"]
            ]
            assert server_stages_after_refresh_fail.count("Refresh Fail Stage") == 1, (
                f"Expected exactly one 'Refresh Fail Stage' on server, got: {server_stages_after_refresh_fail!r}"
            )

            # M3 Batch 1 R2 P2: Remount sync GET paused while a subsequent write fails (400) -> releasing sync GET MUST still render newly created stage AND keep the 400 alert!
            page.evaluate(
                """
                () => {
                  const origFetch = window.fetch.bind(window);
                  window.__rmR2HoldPost = true;
                  window.__rmR2PostResolve = null;
                  window.__rmR2HoldSyncGet = false;
                  window.__rmR2SyncGetResolve = null;
                  window.__restoreRmR2Fetch = () => { window.fetch = origFetch; };
                  window.fetch = async (input, init) => {
                    const url = typeof input === 'string' ? input : input.url;
                    const method = (init?.method || (typeof input !== 'string' ? input.method : 'GET') || 'GET').toUpperCase();
                    if (method === 'POST' && url.includes('/api/plugins/roadmap/projects/') && url.endsWith('/stages') && window.__rmR2HoldPost) {
                      window.__rmR2HoldPost = false;
                      await new Promise((resolve) => { window.__rmR2PostResolve = resolve; });
                      return origFetch(input, init);
                    }
                    if (method === 'GET' && url.includes('/api/plugins/roadmap/projects/') && window.__rmR2HoldSyncGet) {
                      window.__rmR2HoldSyncGet = false;
                      const res = await origFetch(input, init);
                      await new Promise((resolve) => { window.__rmR2SyncGetResolve = resolve; });
                      return res;
                    }
                    return origFetch(input, init);
                  };
                }
                """
            )
            page.get_by_label("New stage name").fill("Remount R2 Stage")
            page.get_by_role("button", name="Add stage", exact=True).click()
            page.wait_for_function("() => window.__rmR2PostResolve !== null", timeout=5000)

            # Unmount Roadmap -> Chat -> Remount Roadmap (initial GET returns 6 stages without Remount R2 Stage)
            page.get_by_role("button", name="# alice-secret").click()
            page.get_by_test_id("roadmap-view").wait_for(state="detached", timeout=5000)
            open_view(page, "Roadmap")
            page.get_by_test_id("roadmap-view").wait_for(timeout=5000)
            page.wait_for_function(
                "() => document.querySelectorAll('[data-testid^=\"roadmap-stage-name-\"]').length === 6",
                timeout=5000,
            )
            assert "Remount R2 Stage" not in page.get_by_test_id("roadmap-view").inner_text()

            # Arm pause on the remount sync GET, then release pre-unmount POST (201)
            page.evaluate("() => { window.__rmR2HoldSyncGet = true; window.__rmR2SyncGetResolve = null; window.__rmR2PostResolve(); }")
            page.wait_for_function("() => window.__rmR2SyncGetResolve !== null", timeout=5000)

            # While valid sync GET is paused, submit an invalid >200-char stage name (HTTP 400)
            assert not console_errors, f"Unexpected console errors before intentional 400: {console_errors}"
            page.get_by_label("New stage name").fill("X" * 205)
            page.get_by_role("button", name="Add stage", exact=True).click()
            r2_alert = page.locator('[data-testid="roadmap-view"] [role="alert"]')
            r2_alert.wait_for(timeout=5000)
            assert "Create stage failed (400)" in r2_alert.inner_text()

            # Release valid sync GET -> UI MUST display 'Remount R2 Stage' AND keep the 400 error alert!
            page.evaluate("() => { window.__rmR2SyncGetResolve(); window.__restoreRmR2Fetch(); }")
            page.wait_for_function(
                "() => (document.querySelector('[data-testid=\"roadmap-view\"]')?.textContent || '').includes('Remount R2 Stage')",
                timeout=5000,
            )
            assert "Create stage failed (400)" in r2_alert.inner_text()
            # Consume ONLY the single Chromium resource console log from the intentional HTTP 400 above
            expected_400_msg = "Failed to load resource: the server responded with a status of 400 (Bad Request)"
            if expected_400_msg in console_errors:
                console_errors.remove(expected_400_msg)

            print("[e2e] M3 Batch 1 PASSED: Roadmap plugin SQLite persistence, stale GET guard, atomic consecutive moves, remount async sync (+ failed write guard), split write/refresh errors, task toggle, network failure recovery, and cascade delete")

            # M3 Batch 2: @agentx/plugin-scheduled-tasks (SQLite p_scheduler_* persistence, shell Run Now, run history stdout, pause/enable toggle, remount persistence, delete)
            open_view(page, "Tasks")
            page.get_by_test_id("scheduled-tasks-view").wait_for(timeout=5000)
            page.get_by_label("Task name").fill("E2E Shell Check")
            page.get_by_label("Task kind").select_option("shell_command")
            page.get_by_label("Cron schedule").fill("0 9 * * *")
            page.get_by_label("Timezone").fill("America/New_York")
            page.get_by_label("Shell command").fill("echo SCHED_E2E_OK")
            page.get_by_role("button", name="Add schedule", exact=True).click()
            page.wait_for_function(
                "() => (document.querySelector('[data-testid=\"scheduled-tasks-view\"]')?.textContent || '').includes('E2E Shell Check')",
                timeout=5000,
            )

            # Run now and verify persisted run history stdout
            page.get_by_role("button", name="Run E2E Shell Check now", exact=True).click()
            page.wait_for_function(
                """
                () => {
                  const view = document.querySelector('[data-testid="scheduled-tasks-view"]');
                  if (!view) return false;
                  const txt = view.textContent || '';
                  return txt.includes('Run History') && txt.includes('completed') && txt.includes('SCHED_E2E_OK');
                }
                """,
                timeout=5000,
            )
            # Refresh runs explicitly if first instant poll caught 'running' before shell completed
            if "SCHED_E2E_OK" not in page.get_by_test_id("scheduled-tasks-view").inner_text():
                page.get_by_role("button", name="Refresh runs", exact=True).click()
                page.wait_for_function(
                    "() => (document.querySelector('[data-testid=\"scheduled-tasks-view\"]')?.textContent || '').includes('SCHED_E2E_OK')",
                    timeout=5000,
                )

            # Pause & verify unmount/remount persistence
            page.get_by_role("button", name="Toggle E2E Shell Check", exact=True).click()
            page.wait_for_function(
                "() => (document.querySelector('[data-testid=\"schedules-summary\"]')?.textContent || '').includes('1 task(s) · 0 enabled')",
                timeout=5000,
            )
            page.get_by_role("button", name="# alice-secret").click()
            page.get_by_test_id("scheduled-tasks-view").wait_for(state="detached", timeout=5000)
            open_view(page, "Tasks")
            page.get_by_test_id("scheduled-tasks-view").wait_for(timeout=5000)
            page.wait_for_function(
                "() => (document.querySelector('[data-testid=\"schedules-summary\"]')?.textContent || '').includes('1 task(s) · 0 enabled')",
                timeout=5000,
            )
            page.get_by_role("button", name="History for E2E Shell Check", exact=True).click()
            page.wait_for_function(
                "() => (document.querySelector('[data-testid=\"scheduled-tasks-view\"]')?.textContent || '').includes('SCHED_E2E_OK')",
                timeout=5000,
            )

            # Delete scheduled task cleanly
            page.get_by_role("button", name="Delete E2E Shell Check", exact=True).click()
            page.wait_for_function(
                "() => (document.querySelector('[data-testid=\"schedules-summary\"]')?.textContent || '').includes('0 task(s) · 0 enabled')",
                timeout=5000,
            )

            # M3 Batch 2 R1 Frontend Regressions (P2 #3 History Ownership + P2 #4 Slow-Network Polling)
            # 1) Create Alpha History and Beta History; run Alpha only
            page.get_by_label("Task name").fill("Alpha History")
            page.get_by_label("Task kind").select_option("shell_command")
            page.get_by_label("Cron schedule").fill("0 9 * * *")
            page.get_by_label("Timezone").fill("UTC")
            page.get_by_label("Shell command").fill("echo A_ONLY")
            page.get_by_role("button", name="Add schedule", exact=True).click()
            page.wait_for_function(
                "() => (document.querySelector('[data-testid=\"scheduled-tasks-view\"]')?.textContent || '').includes('Alpha History')",
                timeout=5000,
            )

            page.get_by_label("Task name").fill("Beta History")
            page.get_by_label("Task kind").select_option("shell_command")
            page.get_by_label("Cron schedule").fill("0 9 * * *")
            page.get_by_label("Timezone").fill("UTC")
            page.get_by_label("Shell command").fill("echo B_NEVER_RUN")
            page.get_by_role("button", name="Add schedule", exact=True).click()
            page.wait_for_function(
                "() => (document.querySelector('[data-testid=\"scheduled-tasks-view\"]')?.textContent || '').includes('Beta History')",
                timeout=5000,
            )

            page.get_by_role("button", name="Run Alpha History now", exact=True).click()
            page.wait_for_function(
                """
                () => {
                  const view = document.querySelector('[data-testid="scheduled-tasks-view"]');
                  if (!view) return false;
                  const txt = view.textContent || '';
                  return txt.includes('Run History · Alpha History') && txt.includes('completed') && txt.includes('A_ONLY');
                }
                """,
                timeout=5000,
            )

            # Hold Beta's history GET response, switch from Alpha to Beta -> MUST NOT display Alpha's A_ONLY under Beta!
            page.evaluate(
                """
                () => {
                  const origFetch = window.fetch.bind(window);
                  window.__schedHoldNextRunsGet = true;
                  window.__schedHeldRunsResolve = null;
                  window.__schedSlowRunsDelayMs = 0;
                  window.__restoreSchedFetch = () => { window.fetch = origFetch; };
                  window.fetch = async (input, init) => {
                    const url = typeof input === 'string' ? input : input.url;
                    const method = (init?.method || (typeof input !== 'string' ? input.method : 'GET') || 'GET').toUpperCase();
                    if (method === 'GET' && url.includes('/api/plugins/scheduled-tasks/tasks/') && url.includes('/runs')) {
                      if (window.__schedHoldNextRunsGet) {
                        window.__schedHoldNextRunsGet = false;
                        const res = await origFetch(input, init);
                        await new Promise((resolve) => { window.__schedHeldRunsResolve = resolve; });
                        return res;
                      }
                      if (window.__schedSlowRunsDelayMs > 0) {
                        const res = await origFetch(input, init);
                        await new Promise((resolve) => setTimeout(resolve, window.__schedSlowRunsDelayMs));
                        return res;
                      }
                    }
                    return origFetch(input, init);
                  };
                }
                """
            )
            page.get_by_role("button", name="History for Beta History", exact=True).click()
            page.wait_for_function("() => window.__schedHeldRunsResolve !== null", timeout=5000)
            beta_panel_text = page.get_by_test_id("scheduled-tasks-view").inner_text()
            assert "Run History · Beta History" in beta_panel_text
            assert "A_ONLY" not in beta_panel_text, f"Stale Alpha history leaked under Beta: {beta_panel_text}"
            page.evaluate("() => { window.__schedHeldRunsResolve(); }")
            page.wait_for_function(
                "() => (document.querySelector('[data-testid=\"scheduled-tasks-view\"]')?.textContent || '').includes('No runs recorded yet.')",
                timeout=5000,
            )

            # 2) Slow network (450ms RTT > 300ms poll interval) on an 800ms shell task -> MUST auto-poll to 'completed' without manual refresh!
            page.get_by_label("Task name").fill("Slow Poll Task")
            page.get_by_label("Task kind").select_option("shell_command")
            page.get_by_label("Cron schedule").fill("0 9 * * *")
            page.get_by_label("Timezone").fill("UTC")
            page.get_by_label("Shell command").fill("sleep 0.7; echo SLOW_POLL_DONE")
            page.get_by_role("button", name="Add schedule", exact=True).click()
            page.wait_for_function(
                "() => (document.querySelector('[data-testid=\"scheduled-tasks-view\"]')?.textContent || '').includes('Slow Poll Task')",
                timeout=5000,
            )
            page.evaluate("() => { window.__schedSlowRunsDelayMs = 450; }")
            page.get_by_role("button", name="Run Slow Poll Task now", exact=True).click()
            page.wait_for_function(
                """
                () => {
                  const view = document.querySelector('[data-testid="scheduled-tasks-view"]');
                  if (!view) return false;
                  const txt = view.textContent || '';
                  return txt.includes('Run History · Slow Poll Task') && txt.includes('completed') && txt.includes('SLOW_POLL_DONE');
                }
                """,
                timeout=6000,
            )
            page.evaluate("() => { window.__restoreSchedFetch(); }")

            # Clean up all 3 regression tasks
            for tname in ("Alpha History", "Beta History", "Slow Poll Task"):
                page.get_by_role("button", name=f"Delete {tname}", exact=True).click()
            page.wait_for_function(
                "() => (document.querySelector('[data-testid=\"schedules-summary\"]')?.textContent || '').includes('0 task(s) · 0 enabled')",
                timeout=5000,
            )
            print("[e2e] M3 Batch 2 PASSED: Scheduled Tasks plugin SQLite persistence, shell Run Now, persisted run history stdout, pause toggle, remount persistence, task-switch history ownership, slow-network polling, and delete")

            # 12) M3 Batch 3: Metrics plugin — project/channel scopes, By Agent vs All Runs, provider filter, race guard, and reload persistence
            open_view(page, "Metrics")
            page.get_by_test_id("metrics-view").wait_for(timeout=5000)
            page.get_by_test_id("metrics-table").wait_for(timeout=5000)
            metrics_text = page.get_by_test_id("metrics-view").inner_text()
            assert "Fake" in metrics_text, f"Expected Fake provider in metrics view, got: {metrics_text}"
            assert "COMPLETED" in metrics_text.upper(), f"Expected grouped Completed column header, got: {metrics_text}"
            grouped_runs_kpi = page.get_by_test_id("metrics-stat-total-runs").inner_text()
            grouped_ttft_kpi = page.get_by_test_id("metrics-stat-avg-ttft").inner_text()

            # Switch to All Runs and verify individual completed runs appear AND KPI totals/TTFT stay identical
            page.get_by_role("button", name="All Runs", exact=True).click()
            page.wait_for_function(
                """
                () => {
                  const tbl = document.querySelector('[data-testid="metrics-table"]');
                  if (!tbl) return false;
                  const txt = tbl.textContent || '';
                  return txt.includes('Status') && txt.includes('completed');
                }
                """,
                timeout=5000,
            )
            assert page.get_by_test_id("metrics-stat-total-runs").inner_text() == grouped_runs_kpi, (
                "Total Runs KPI drifted between By Agent and All Runs!"
            )
            assert page.get_by_test_id("metrics-stat-avg-ttft").inner_text() == grouped_ttft_kpi, (
                "Avg TTFT KPI drifted between By Agent and All Runs!"
            )

            # Switch to Channel scope: #alice-secret has no agent runs, while #dual-agents has recorded runs
            page.get_by_role("button", name="Channel", exact=True).click()
            page.get_by_label("Metrics channel").wait_for(timeout=5000)
            page.get_by_label("Metrics channel").select_option(label="#dual-agents")
            page.wait_for_function(
                """
                () => {
                  const rows = document.querySelectorAll('[data-testid="metrics-row"]');
                  const tbl = document.querySelector('[data-testid="metrics-table"]');
                  return rows.length >= 1 && (tbl?.textContent || '').includes('#dual-agents');
                }
                """,
                timeout=5000,
            )

            # Provider filter: selecting claude shows empty state, restoring All providers brings rows back
            page.get_by_label("Metrics provider").select_option("claude")
            page.get_by_test_id("metrics-empty").wait_for(timeout=5000)
            page.get_by_label("Metrics provider").select_option("")
            page.get_by_test_id("metrics-table").wait_for(timeout=5000)

            # Stale response race guard: hold All Runs response -> switch to By Agent -> release held All Runs -> MUST stay in By Agent view
            page.get_by_role("button", name="Project", exact=True).click()
            page.get_by_test_id("metrics-table").wait_for(timeout=5000)
            page.evaluate(
                """
                () => {
                  const origFetch = window.fetch.bind(window);
                  window.__metricsHoldRaw = true;
                  window.__metricsHeldResolve = null;
                  window.__restoreMetricsFetch = () => { window.fetch = origFetch; };
                  window.fetch = async (input, init) => {
                    const url = typeof input === 'string' ? input : input.url;
                    if (window.__metricsHoldRaw && url.includes('/api/plugins/metrics/projects/') && !url.includes('group=agent') && !url.includes('/scopes')) {
                      window.__metricsHoldRaw = false;
                      const res = await origFetch(input, init);
                      await new Promise((resolve) => { window.__metricsHeldResolve = resolve; });
                      return res;
                    }
                    return origFetch(input, init);
                  };
                }
                """
            )
            page.get_by_role("button", name="Refresh", exact=True).click()
            page.wait_for_function("() => window.__metricsHeldResolve !== null", timeout=5000)
            page.get_by_role("button", name="By Agent", exact=True).click()
            page.wait_for_function(
                "() => (document.querySelector('[data-testid=\"metrics-table\"]')?.textContent || '').includes('Completed')",
                timeout=5000,
            )
            page.evaluate("() => { window.__metricsHeldResolve(); window.__restoreMetricsFetch(); }")
            page.wait_for_timeout(150)
            assert "COMPLETED" in page.get_by_test_id("metrics-table").inner_text().upper(), (
                "Stale All Runs response clobbered By Agent grouped metrics view!"
            )

            # Reload page and verify persisted metrics still render cleanly
            page.reload()
            open_view(page, "Metrics")
            page.get_by_test_id("metrics-table").wait_for(timeout=5000)
            assert "Fake" in page.get_by_test_id("metrics-view").inner_text()
            print("[e2e] M3 Batch 3 PASSED: Metrics plugin project/channel scopes, By Agent & All Runs modes, provider filter, stale-fetch race guard, and reload persistence")

            # ================================================================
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
                page.get_by_role("button", name="# dual-agents").click()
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
                page.get_by_role("button", name="# dual-agents").click()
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

                member_ctx = browser.new_context()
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
                    member_page.get_by_role("button", name="Sign Out").wait_for(timeout=5000)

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
                print("[e2e] M3 Batch 4 PASSED: Notifications plugin inbox, per-user read persistence across reload, live browser Notifications (unmounted reply + input_request + member permission + silent suppression), admin channel load race, HMAC-signed webhook test & live delivery, draft preservation across async submit, and channel cleanup")
            finally:
                webhook_srv.shutdown()
                webhook_srv.server_close()

            # M3 Batch 5: @agentx/plugin-diagrams (SQLite p_diagrams_* persistence, org/project isolation,
            # SVG XSS sandboxing via blob: <img>, malformed syntax fallback & recovery, zoom/modal preview,
            # consecutive save/remount/switch/create/stale-GET races, and inline Chat markdown.codeBlocks)
            open_view(page, "Diagrams")
            page.get_by_test_id("diagrams-view").wait_for(timeout=5000)

            # 1. Create a Mermaid flowchart -> renders sanitized SVG via blob: <img> with naturalWidth > 0
            page.get_by_label("New diagram title").fill("Arch Diagram")
            page.get_by_label("New diagram description").fill("Core architecture")
            page.get_by_label("New diagram source").fill("flowchart LR\n  Kernel[Kernel] --> Plugin[Diagrams]")
            page.get_by_role("button", name="Create Diagram", exact=True).click()
            page.wait_for_function(
                """
                () => {
                  const img = document.querySelector('[data-testid="diagram-studio-image"]');
                  return Boolean(img && img.src.startsWith('blob:') && img.complete && img.naturalWidth > 0);
                }
                """,
                timeout=8000,
            )

            # Verify zoom controls + fullscreen modal open & close
            page.get_by_label("Zoom in diagram").click()
            assert page.get_by_test_id("diagram-studio-zoom-label").inner_text() == "125%"
            page.get_by_label("Expand diagram preview").click()
            page.get_by_test_id("diagram-studio-modal").wait_for(timeout=5000)
            page.get_by_role("button", name="Close", exact=True).click()
            page.get_by_test_id("diagram-studio-modal").wait_for(state="detached", timeout=5000)
            page.get_by_label("Reset diagram zoom").click()
            assert page.get_by_test_id("diagram-studio-zoom-label").inner_text() == "100%"

            # 2. XSS immunity: hostile labels render safely with 0 script execution and 0 console/page errors
            page.get_by_label("New diagram title").fill("XSS Diagram")
            page.get_by_label("New diagram source").fill(
                'flowchart TD\n  A["<script>window.__dgmXss=1</script><img src=x onerror=window.__dgmXss=2>"] --> B["javascript:window.__dgmXss=3"]'
            )
            page.get_by_role("button", name="Create Diagram", exact=True).click()
            page.wait_for_function(
                """
                () => {
                  const h = document.querySelector('[data-testid="diagram-editor-heading"]');
                  const img = document.querySelector('[data-testid="diagram-studio-image"]');
                  return Boolean(h && h.textContent === 'XSS Diagram' && img && img.src.startsWith('blob:') && img.complete && img.naturalWidth > 0);
                }
                """,
                timeout=8000,
            )
            assert page.evaluate("() => typeof window.__dgmXss === 'undefined'"), "XSS payload executed in diagram preview!"

            # 3. Malformed Mermaid syntax -> graceful error fallback with raw source -> recover cleanly
            assert not console_errors, f"Unexpected console errors before intentional diagram 400: {console_errors}"
            page.get_by_test_id("diagram-source-editor").fill("not a valid mermaid header %%%")
            page.get_by_test_id("diagram-studio-error").wait_for(timeout=5000)
            assert "not a valid mermaid header" in page.get_by_test_id("diagram-studio-error").inner_text()
            expected_dgm_400 = "Failed to load resource: the server responded with a status of 400 (Bad Request)"
            if expected_dgm_400 in console_errors:
                console_errors.remove(expected_dgm_400)

            page.get_by_test_id("diagram-source-editor").fill("sequenceDiagram\n  Alice->>Bob: Safe")
            page.wait_for_function(
                """
                () => {
                  const err = document.querySelector('[data-testid="diagram-studio-error"]');
                  const img = document.querySelector('[data-testid="diagram-studio-image"]');
                  return !err && Boolean(img && img.src.startsWith('blob:') && img.complete && img.naturalWidth > 0);
                }
                """,
                timeout=8000,
            )

            # 4. Persistence across page reload
            page.reload(wait_until="networkidle")
            open_view(page, "Diagrams")
            page.get_by_test_id("diagrams-view").wait_for(timeout=5000)
            page.wait_for_function(
                "() => (document.querySelector('[data-testid=\"diagrams-count\"]')?.textContent || '').includes('2 diagram(s)')",
                timeout=5000,
            )

            # 5. Edit & Save Races:
            # 5a) Consecutive saves across unmount/remount (hold PATCH v1 -> unmount -> remount -> edit & Save v2 -> release v1 -> server has v2!)
            page.get_by_test_id("diagrams-list").get_by_text("XSS Diagram").click()
            page.wait_for_function(
                "() => document.querySelector('[data-testid=\"diagram-editor-heading\"]')?.textContent === 'XSS Diagram'",
                timeout=5000,
            )
            page.evaluate(
                """
                () => {
                  const origFetch = window.fetch.bind(window);
                  window.__dgmHoldFirstPatch = true;
                  window.__dgmReleaseFirstPatch = null;
                  window.__dgmPatchBodies = [];
                  window.__dgmHoldNextPost = false;
                  window.__dgmReleaseNextPost = null;
                  window.__dgmHoldNextListGet = false;
                  window.__dgmReleaseNextListGet = null;
                  window.__restoreDgmFetch = () => { window.fetch = origFetch; };
                  window.fetch = async (input, init) => {
                    const url = typeof input === 'string' ? input : input.url;
                    const method = (init?.method || 'GET').toUpperCase();
                    if (method === 'PATCH' && url.includes('/api/plugins/diagrams/diagrams/')) {
                      window.__dgmPatchBodies.push(typeof init?.body === 'string' ? init.body : '');
                      if (window.__dgmHoldFirstPatch) {
                        window.__dgmHoldFirstPatch = false;
                        await new Promise((resolve) => { window.__dgmReleaseFirstPatch = resolve; });
                      }
                      return origFetch(input, init);
                    }
                    if (method === 'POST' && url.includes('/api/plugins/diagrams/projects/') && url.endsWith('/diagrams') && window.__dgmHoldNextPost) {
                      window.__dgmHoldNextPost = false;
                      const res = await origFetch(input, init);
                      await new Promise((resolve) => { window.__dgmReleaseNextPost = resolve; });
                      return res;
                    }
                    if (method === 'GET' && url.includes('/api/plugins/diagrams/projects/') && url.includes('/diagrams') && window.__dgmHoldNextListGet) {
                      window.__dgmHoldNextListGet = false;
                      const res = await origFetch(input, init);
                      await new Promise((resolve) => { window.__dgmReleaseNextListGet = resolve; });
                      return res;
                    }
                    return origFetch(input, init);
                  };
                }
                """
            )
            page.get_by_test_id("diagram-source-editor").fill("flowchart TD\n  V1[Version 1] --> End")
            page.get_by_test_id("diagram-save-btn").click()
            page.wait_for_function("() => window.__dgmReleaseFirstPatch !== null", timeout=5000)

            # Unmount DiagramsView while PATCH v1 is paused pre-send, then remount and save v2!
            page.get_by_role("button", name="# alice-secret").click()
            page.get_by_test_id("diagrams-view").wait_for(state="detached", timeout=5000)
            open_view(page, "Diagrams")
            page.get_by_test_id("diagrams-view").wait_for(timeout=5000)
            page.get_by_test_id("diagrams-list").get_by_text("XSS Diagram").click()
            page.wait_for_function(
                "() => document.querySelector('[data-testid=\"diagram-editor-heading\"]')?.textContent === 'XSS Diagram'",
                timeout=5000,
            )
            page.get_by_test_id("diagram-source-editor").fill("flowchart TD\n  V2[Version 2] --> End")
            page.get_by_test_id("diagram-save-btn").click()
            page.wait_for_timeout(120)
            # v2 MUST wait in module queue behind v1 (only 1 PATCH sent so far!)
            assert page.evaluate("() => window.__dgmPatchBodies.length") == 1
            page.evaluate("() => { window.__dgmReleaseFirstPatch(); }")
            page.wait_for_function(
                "() => (document.querySelector('[data-testid=\"diagrams-status-banner\"]')?.textContent || '').includes('v3')",
                timeout=5000,
            )
            dgm_list_after_seq = api_req(
                base_url,
                f"/api/plugins/diagrams/projects/{project_id}/diagrams",
                alice_token,
            )["diagrams"]
            xss_dgm = next(d for d in dgm_list_after_seq if d["title"] == "XSS Diagram")
            assert "V2[Version 2]" in xss_dgm["source"], f"Expected V2 persisted, got: {xss_dgm['source']!r}"
            assert xss_dgm["version"] == 3

            # 5b) Switch diagram during in-flight PATCH A -> B's editor & draft MUST NOT be overwritten
            page.evaluate("() => { window.__dgmHoldFirstPatch = true; window.__dgmReleaseFirstPatch = null; }")
            page.get_by_test_id("diagram-source-editor").fill("flowchart TD\n  V3[Version 3] --> End")
            page.get_by_test_id("diagram-save-btn").click()
            page.wait_for_function("() => window.__dgmReleaseFirstPatch !== null", timeout=5000)

            page.get_by_test_id("diagrams-list").get_by_text("Arch Diagram").click()
            page.wait_for_function(
                "() => document.querySelector('[data-testid=\"diagram-editor-heading\"]')?.textContent === 'Arch Diagram'",
                timeout=5000,
            )
            page.get_by_test_id("diagram-source-editor").fill("flowchart LR\n  B_Draft --> Keep")
            page.evaluate("() => { window.__dgmReleaseFirstPatch(); }")
            page.wait_for_timeout(200)
            assert page.get_by_test_id("diagram-editor-heading").inner_text() == "Arch Diagram"
            assert page.get_by_test_id("diagram-source-editor").input_value() == "flowchart LR\n  B_Draft --> Keep"

            # 5c) Create form draft preservation AND P1 #2 (pre-submit dirty existing diagram MUST NOT be wiped/switched!)
            page.evaluate("() => { window.__dgmHoldNextPost = true; window.__dgmReleaseNextPost = null; }")
            page.get_by_label("New diagram title").fill("Draft One")
            page.get_by_label("New diagram source").fill("flowchart TD\n  One --> Two")
            page.get_by_role("button", name="Create Diagram", exact=True).click()
            page.wait_for_function("() => window.__dgmReleaseNextPost !== null", timeout=5000)
            page.get_by_label("New diagram title").fill("Draft Two Pending")
            page.evaluate("() => { window.__dgmReleaseNextPost(); }")
            page.wait_for_function(
                "() => (document.querySelector('[data-testid=\"diagrams-list\"]')?.textContent || '').includes('Draft One')",
                timeout=5000,
            )
            assert page.get_by_label("New diagram title").input_value() == "Draft Two Pending"
            assert page.get_by_test_id("diagram-editor-heading").inner_text() == "Arch Diagram", (
                "Creating Draft One switched away from dirty Arch Diagram!"
            )
            assert page.get_by_test_id("diagram-source-editor").input_value() == "flowchart LR\n  B_Draft --> Keep"

            # 5c-ii) P1 #2 (mid-POST edit on clean existing diagram MUST NOT be overwritten when POST resolves!)
            page.get_by_test_id("diagrams-list").get_by_text("Draft One").click()
            page.wait_for_function(
                "() => document.querySelector('[data-testid=\"diagram-editor-heading\"]')?.textContent === 'Draft One'",
                timeout=5000,
            )
            page.evaluate("() => { window.__dgmHoldNextPost = true; window.__dgmReleaseNextPost = null; }")
            page.get_by_label("New diagram title").fill("Mid Post Created")
            page.get_by_label("New diagram source").fill("flowchart TD\n  M1 --> M2")
            page.get_by_role("button", name="Create Diagram", exact=True).click()
            page.wait_for_function("() => window.__dgmReleaseNextPost !== null", timeout=5000)
            page.get_by_test_id("diagram-source-editor").fill("flowchart TD\n  EditedMidPost --> Preserved")
            page.evaluate("() => { window.__dgmReleaseNextPost(); }")
            page.wait_for_function(
                "() => (document.querySelector('[data-testid=\"diagrams-list\"]')?.textContent || '').includes('Mid Post Created')",
                timeout=5000,
            )
            assert page.get_by_test_id("diagram-editor-heading").inner_text() == "Draft One", (
                "Mid-POST creation switched away from newly edited Draft One!"
            )
            assert (
                page.get_by_test_id("diagram-source-editor").input_value()
                == "flowchart TD\n  EditedMidPost --> Preserved"
            )

            # 5d) Stale initial list GET must not wipe newly created diagram
            page.get_by_role("button", name="# alice-secret").click()
            page.get_by_test_id("diagrams-view").wait_for(state="detached", timeout=5000)
            page.evaluate("() => { window.__dgmHoldNextListGet = true; window.__dgmReleaseNextListGet = null; }")
            open_view(page, "Diagrams")
            page.get_by_test_id("diagrams-view").wait_for(timeout=5000)
            page.wait_for_function("() => window.__dgmReleaseNextListGet !== null", timeout=5000)
            page.get_by_label("New diagram title").fill("Race Created")
            page.get_by_label("New diagram source").fill("pie title Split\n  \"A\" : 50\n  \"B\" : 50")
            page.get_by_role("button", name="Create Diagram", exact=True).click()
            page.wait_for_function(
                "() => (document.querySelector('[data-testid=\"diagrams-list\"]')?.textContent || '').includes('Race Created')",
                timeout=5000,
            )
            page.evaluate("() => { window.__dgmReleaseNextListGet(); window.__restoreDgmFetch(); }")
            page.wait_for_timeout(200)
            assert "Race Created" in page.get_by_test_id("diagrams-list").inner_text()

            # 5e) P1 #1 (External edit + local dirty draft + Refresh MUST still trigger 409 version_conflict!)
            page.get_by_test_id("diagrams-list").get_by_text("Arch Diagram").click()
            page.wait_for_function(
                "() => document.querySelector('[data-testid=\"diagram-editor-heading\"]')?.textContent === 'Arch Diagram'",
                timeout=5000,
            )
            dgm_before_ext = api_req(
                base_url,
                f"/api/plugins/diagrams/projects/{project_id}/diagrams",
                alice_token,
            )["diagrams"]
            arch_dgm = next(d for d in dgm_before_ext if d["title"] == "Arch Diagram")
            page.get_by_label("Edit diagram description").fill("Local dirty draft description")
            api_req(
                base_url,
                f"/api/plugins/diagrams/diagrams/{arch_dgm['id']}",
                alice_token,
                method="PATCH",
                body={"description": "External concurrent edit", "expectedVersion": arch_dgm["version"]},
            )
            page.get_by_role("button", name="Refresh", exact=True).click()
            page.wait_for_function(
                f"() => (document.querySelector('[data-testid=\"diagram-item-{arch_dgm['id']}\"]')?.textContent || '').includes('v{arch_dgm['version'] + 1}')",
                timeout=5000,
            )
            assert page.get_by_label("Edit diagram description").input_value() == "Local dirty draft description"
            assert not console_errors, f"Unexpected console errors before intentional diagram 409: {console_errors}"
            page.get_by_test_id("diagram-save-btn").click()
            page.get_by_test_id("diagram-conflict-banner").wait_for(timeout=5000)
            expected_dgm_409 = "Failed to load resource: the server responded with a status of 409 (Conflict)"
            if expected_dgm_409 in console_errors:
                console_errors.remove(expected_dgm_409)
            arch_after_conflict = api_req(
                base_url,
                f"/api/plugins/diagrams/diagrams/{arch_dgm['id']}",
                alice_token,
            )["diagram"]
            assert arch_after_conflict["description"] == "External concurrent edit", (
                f"Dirty draft after Refresh overwrote external edit: {arch_after_conflict}"
            )
            page.get_by_role("button", name="Reload latest", exact=True).click()
            page.get_by_test_id("diagram-conflict-banner").wait_for(state="detached", timeout=5000)
            assert page.get_by_label("Edit diagram description").input_value() == "External concurrent edit"

            # 5f) R2 P1 #1 (Pagination-boundary dirty draft preservation on UI create & external create + save)
            #     AND R2 P2 #2 (Concurrent sort drift on Load more does not miss updated #101 diagram)
            existing_count = api_req(
                base_url,
                f"/api/plugins/diagrams/projects/{project_id}/diagrams?limit=1",
                alice_token,
            )["totalCount"]
            filler_ids: list[str] = []
            try:
                # Seed to exactly 100 total diagrams first for R2 P1 #1 Scenario A & B
                needed_to_100 = max(0, 100 - existing_count)
                for idx in range(needed_to_100):
                    created_filler = api_req(
                        base_url,
                        f"/api/plugins/diagrams/projects/{project_id}/diagrams",
                        alice_token,
                        method="POST",
                        body={
                            "title": f"Paginate Filler {idx}",
                            "format": "mermaid",
                            "source": "flowchart LR\n  P1 --> P2",
                        },
                    )["diagram"]
                    filler_ids.append(created_filler["id"])

                page.get_by_role("button", name="Refresh", exact=True).click()
                page.wait_for_function(
                    "() => document.querySelectorAll('[data-testid^=\"diagram-item-\"]').length === 100",
                    timeout=5000,
                )

                # Select the very last diagram on page 1 (item #100)
                last_item_btn = page.locator('[data-testid^="diagram-item-"]').last
                last_item_testid = last_item_btn.get_attribute("data-testid") or ""
                last_item_id = last_item_testid.removeprefix("diagram-item-")
                last_item_btn.click()
                last_item_title = page.get_by_test_id("diagram-editor-heading").inner_text()

                # Scenario A: dirty draft on item #100 -> create #101 via UI -> draft preserved AND savable!
                page.get_by_test_id("diagram-source-editor").fill("flowchart LR\n  Page1TailA --> Preserved")
                page.get_by_label("New diagram title").fill("Boundary UI Created 101")
                page.get_by_label("New diagram source").fill("flowchart TD\n  New101 --> Done")
                page.get_by_role("button", name="Create Diagram", exact=True).click()
                page.wait_for_function(
                    "() => (document.querySelector('[data-testid=\"diagrams-list\"]')?.textContent || '').includes('Boundary UI Created 101')",
                    timeout=5000,
                )
                page.wait_for_timeout(150)
                assert page.get_by_test_id("diagram-editor-heading").inner_text() == last_item_title, (
                    "R2 P1 #1 Scenario A: UI create at pagination boundary switched away from dirty #100!"
                )
                assert (
                    page.get_by_test_id("diagram-source-editor").input_value()
                    == "flowchart LR\n  Page1TailA --> Preserved"
                )
                page.get_by_test_id("diagram-save-btn").click()
                page.wait_for_function(
                    f"() => (document.querySelector('[data-testid=\"diagrams-status-banner\"]')?.textContent || '').includes('Saved \"{last_item_title}\"')",
                    timeout=5000,
                )
                saved_tail_a = api_req(
                    base_url,
                    f"/api/plugins/diagrams/diagrams/{last_item_id}",
                    alice_token,
                )["diagram"]
                assert "Page1TailA --> Preserved" in saved_tail_a["source"]

                # Clean up the UI-created #101 so we record it for cleanup
                ui_created_list = api_req(
                    base_url,
                    f"/api/plugins/diagrams/projects/{project_id}/diagrams?limit=5",
                    alice_token,
                )["diagrams"]
                ui_created_101 = next(d for d in ui_created_list if d["title"] == "Boundary UI Created 101")
                filler_ids.append(ui_created_101["id"])

                # Scenario B: select new #100 (last on page 1) -> edit dirty draft -> external POST creates #102 -> Refresh -> draft preserved AND savable!
                page.get_by_role("button", name="Refresh", exact=True).click()
                page.wait_for_function(
                    "() => document.querySelectorAll('[data-testid^=\"diagram-item-\"]').length === 100",
                    timeout=5000,
                )
                tail_b_btn = page.locator('[data-testid^="diagram-item-"]').last
                tail_b_id = (tail_b_btn.get_attribute("data-testid") or "").removeprefix("diagram-item-")
                tail_b_btn.click()
                tail_b_title = page.get_by_test_id("diagram-editor-heading").inner_text()
                page.get_by_test_id("diagram-source-editor").fill("flowchart LR\n  Page1TailB --> Preserved")

                ext_102 = api_req(
                    base_url,
                    f"/api/plugins/diagrams/projects/{project_id}/diagrams",
                    alice_token,
                    method="POST",
                    body={
                        "title": "Boundary External 102",
                        "format": "mermaid",
                        "source": "flowchart TD\n  Ext102 --> Done",
                    },
                )["diagram"]
                filler_ids.append(ext_102["id"])

                page.get_by_role("button", name="Refresh", exact=True).click()
                page.wait_for_function(
                    "() => (document.querySelector('[data-testid=\"diagrams-list\"]')?.textContent || '').includes('Boundary External 102')",
                    timeout=5000,
                )
                assert page.get_by_test_id("diagram-editor-heading").inner_text() == tail_b_title, (
                    "R2 P1 #1 Scenario B: external create + Refresh wiped dirty #100!"
                )
                assert (
                    page.get_by_test_id("diagram-source-editor").input_value()
                    == "flowchart LR\n  Page1TailB --> Preserved"
                )
                page.get_by_test_id("diagram-save-btn").click()
                page.wait_for_function(
                    f"() => (document.querySelector('[data-testid=\"diagrams-status-banner\"]')?.textContent || '').includes('Saved \"{tail_b_title}\"')",
                    timeout=5000,
                )
                saved_tail_b = api_req(
                    base_url,
                    f"/api/plugins/diagrams/diagrams/{tail_b_id}",
                    alice_token,
                )["diagram"]
                assert "Page1TailB --> Preserved" in saved_tail_b["source"]

                # R2 P2 #2: Concurrent sort drift before Load more!
                # Refresh so we have 100 items on page 1 and >= 102 total -> PATCH the last item on page 2 so it jumps to position #1 -> click Load more -> ALL items including moved item MUST appear!
                page.get_by_role("button", name="Refresh", exact=True).click()
                page.get_by_test_id("diagrams-load-more").wait_for(timeout=5000)
                assert page.locator('[data-testid^="diagram-item-"]').count() == 100

                all_server_dgms = api_req(
                    base_url,
                    f"/api/plugins/diagrams/projects/{project_id}/diagrams?limit=200&offset=0",
                    alice_token,
                )
                total_now = all_server_dgms["totalCount"]
                assert total_now >= 102
                page2_target = all_server_dgms["diagrams"][-1]
                api_req(
                    base_url,
                    f"/api/plugins/diagrams/diagrams/{page2_target['id']}",
                    alice_token,
                    method="PATCH",
                    body={
                        "title": "Promoted Page2 Target",
                        "expectedVersion": page2_target["version"],
                    },
                )
                page.get_by_test_id("diagrams-load-more").click()
                page.get_by_test_id("diagrams-load-more").wait_for(state="detached", timeout=5000)
                expanded_item_count = page.locator('[data-testid^="diagram-item-"]').count()
                assert expanded_item_count == total_now, (
                    f"R2 P2 #2: Expected all {total_now} items after concurrent-sort Load more, got {expanded_item_count}"
                )
                assert "Promoted Page2 Target" in page.get_by_test_id("diagrams-list").inner_text(), (
                    "R2 P2 #2: Externally promoted page-2 diagram was missed after Load more!"
                )

                # R3 P1 #1: Clean pagination-boundary Refresh spawns GET /diagrams/:id -> hold that v1 GET ->
                # edit & save SAVE --> THIS (v2) -> release stale v1 GET -> rename title & save -> MUST keep SAVE --> THIS!
                page.get_by_role("button", name="Refresh", exact=True).click()
                page.wait_for_function(
                    "() => document.querySelectorAll('[data-testid^=\"diagram-item-\"]').length >= 101",
                    timeout=5000,
                )
                # Reset to 100-item window via remount
                page.get_by_role("button", name="# alice-secret").click()
                page.get_by_test_id("diagrams-view").wait_for(state="detached", timeout=5000)
                open_view(page, "Diagrams")
                page.wait_for_function(
                    "() => document.querySelectorAll('[data-testid^=\"diagram-item-\"]').length === 100",
                    timeout=5000,
                )
                r3_btn = page.locator('[data-testid^="diagram-item-"]').last
                r3_id = (r3_btn.get_attribute("data-testid") or "").removeprefix("diagram-item-")
                r3_btn.click()
                page.evaluate(
                    """
                    () => {
                      const origFetch = window.fetch.bind(window);
                      window.__r3HoldNextGet = true;
                      window.__r3ReleaseGet = null;
                      window.__restoreR3Get = () => { window.fetch = origFetch; };
                      window.fetch = async (input, init) => {
                        const url = typeof input === 'string' ? input : input.url;
                        const method = (init?.method || 'GET').toUpperCase();
                        if (window.__r3HoldNextGet && method === 'GET' && url.includes('/api/plugins/diagrams/diagrams/')) {
                          window.__r3HoldNextGet = false;
                          const res = await origFetch(input, init);
                          await new Promise((resolve) => { window.__r3ReleaseGet = resolve; });
                          return res;
                        }
                        return origFetch(input, init);
                      };
                    }
                    """
                )
                ext_push = api_req(
                    base_url,
                    f"/api/plugins/diagrams/projects/{project_id}/diagrams",
                    alice_token,
                    method="POST",
                    body={
                        "title": "R3 Push External",
                        "format": "mermaid",
                        "source": "flowchart LR\n  Push --> Out",
                    },
                )["diagram"]
                filler_ids.append(ext_push["id"])
                page.get_by_role("button", name="Refresh", exact=True).click()
                page.wait_for_function("() => window.__r3ReleaseGet !== null", timeout=5000)

                page.get_by_test_id("diagram-source-editor").fill("flowchart LR\n  SAVE --> THIS")
                page.get_by_test_id("diagram-save-btn").click()
                page.wait_for_function(
                    "() => (document.querySelector('[data-testid=\"diagrams-status-banner\"]')?.textContent || '').includes('Saved')",
                    timeout=5000,
                )
                page.evaluate("() => { window.__r3ReleaseGet(); window.__restoreR3Get(); }")
                page.wait_for_timeout(150)
                assert page.get_by_test_id("diagram-source-editor").input_value() == "flowchart LR\n  SAVE --> THIS", (
                    "R3 P1 #1: Stale GET /diagrams/:id reverted confirmed SAVE --> THIS!"
                )
                page.get_by_label("Edit diagram title").fill("R3 Renamed After Stale Get")
                page.get_by_test_id("diagram-save-btn").click()
                page.wait_for_function(
                    "() => (document.querySelector('[data-testid=\"diagrams-status-banner\"]')?.textContent || '').includes('R3 Renamed After Stale Get')",
                    timeout=5000,
                )
                r3_final = api_req(
                    base_url,
                    f"/api/plugins/diagrams/diagrams/{r3_id}",
                    alice_token,
                )["diagram"]
                assert "SAVE --> THIS" in r3_final["source"], (
                    f"R3 P1 #1: Confirmed SAVE --> THIS lost after rename: {r3_final}"
                )
            finally:
                for fid in filler_ids:
                    api_req(
                        base_url,
                        f"/api/plugins/diagrams/diagrams/{fid}",
                        alice_token,
                        method="DELETE",
                    )

            # 5f-ii) R3 P1 #2: Save A (hold response after server persists v2) -> switch A -> B -> A ->
            # release PATCH response -> rename only A's title & save -> DB MUST preserve SAVE --> THIS!
            page.get_by_role("button", name="Refresh", exact=True).click()
            page.wait_for_function(
                "() => document.querySelectorAll('[data-testid^=\"diagram-item-\"]').length < 20",
                timeout=5000,
            )
            page.get_by_test_id("diagrams-list").get_by_text("Arch Diagram").click()
            page.wait_for_function(
                "() => document.querySelector('[data-testid=\"diagram-editor-heading\"]')?.textContent === 'Arch Diagram'",
                timeout=5000,
            )
            page.evaluate(
                """
                () => {
                  const origFetch = window.fetch.bind(window);
                  window.__r3HoldPatchResp = true;
                  window.__r3ReleasePatchResp = null;
                  window.__restoreR3PatchResp = () => { window.fetch = origFetch; };
                  window.fetch = async (input, init) => {
                    const url = typeof input === 'string' ? input : input.url;
                    const method = (init?.method || 'GET').toUpperCase();
                    if (window.__r3HoldPatchResp && method === 'PATCH' && url.includes('/api/plugins/diagrams/diagrams/')) {
                      window.__r3HoldPatchResp = false;
                      const res = await origFetch(input, init);
                      await new Promise((resolve) => { window.__r3ReleasePatchResp = resolve; });
                      return res;
                    }
                    return origFetch(input, init);
                  };
                }
                """
            )
            page.get_by_test_id("diagram-source-editor").fill("flowchart LR\n  REOPEN_SAVE --> PRESERVED")
            page.get_by_test_id("diagram-save-btn").click()
            page.wait_for_function("() => window.__r3ReleasePatchResp !== null", timeout=5000)

            # Switch A -> B -> A while PATCH response is held
            page.get_by_test_id("diagrams-list").get_by_text("XSS Diagram").click()
            page.wait_for_function(
                "() => document.querySelector('[data-testid=\"diagram-editor-heading\"]')?.textContent === 'XSS Diagram'",
                timeout=5000,
            )
            page.get_by_test_id("diagrams-list").get_by_text("Arch Diagram").click()
            page.wait_for_function(
                "() => document.querySelector('[data-testid=\"diagram-editor-heading\"]')?.textContent === 'Arch Diagram'",
                timeout=5000,
            )
            page.evaluate("() => { window.__r3ReleasePatchResp(); window.__restoreR3PatchResp(); }")
            page.wait_for_timeout(150)
            assert page.get_by_test_id("diagram-source-editor").input_value() == "flowchart LR\n  REOPEN_SAVE --> PRESERVED", (
                "R3 P1 #2: Reopening A during in-flight save lost REOPEN_SAVE --> PRESERVED!"
            )
            page.get_by_label("Edit diagram title").fill("Arch Diagram Renamed")
            page.get_by_test_id("diagram-save-btn").click()
            page.wait_for_function(
                "() => (document.querySelector('[data-testid=\"diagrams-status-banner\"]')?.textContent || '').includes('Arch Diagram Renamed')",
                timeout=5000,
            )
            arch_after_reopen = api_req(
                base_url,
                f"/api/plugins/diagrams/diagrams/{arch_dgm['id']}",
                alice_token,
            )["diagram"]
            assert arch_after_reopen["title"] == "Arch Diagram Renamed"
            assert "REOPEN_SAVE --> PRESERVED" in arch_after_reopen["source"], (
                f"R3 P1 #2: Confirmed save lost after A->B->A reopen & rename: {arch_after_reopen}"
            )

            # 5f-iii) R4 P1 #1: Save A (hold v2 PATCH response) -> switch A -> B -> A -> external client updates A to v3
            # (source + description) -> Refresh (editor shows v3) -> release stale v2 PATCH -> rename title & save ->
            # MUST preserve external v3 source AND description!
            page.evaluate(
                """
                () => {
                  const origFetch = window.fetch.bind(window);
                  window.__r4HoldPatchResp = true;
                  window.__r4ReleasePatchResp = null;
                  window.__restoreR4PatchResp = () => { window.fetch = origFetch; };
                  window.fetch = async (input, init) => {
                    const url = typeof input === 'string' ? input : input.url;
                    const method = (init?.method || 'GET').toUpperCase();
                    if (window.__r4HoldPatchResp && method === 'PATCH' && url.includes('/api/plugins/diagrams/diagrams/')) {
                      window.__r4HoldPatchResp = false;
                      const res = await origFetch(input, init);
                      await new Promise((resolve) => { window.__r4ReleasePatchResp = resolve; });
                      return res;
                    }
                    return origFetch(input, init);
                  };
                }
                """
            )
            page.get_by_test_id("diagram-source-editor").fill("flowchart LR\n  STALE_V2 --> DRAFT")
            page.get_by_test_id("diagram-save-btn").click()
            page.wait_for_function("() => window.__r4ReleasePatchResp !== null", timeout=5000)

            # Switch A -> B -> A so reopened editor inherits in-flight chain
            page.get_by_test_id("diagrams-list").get_by_text("XSS Diagram").click()
            page.wait_for_function(
                "() => document.querySelector('[data-testid=\"diagram-editor-heading\"]')?.textContent === 'XSS Diagram'",
                timeout=5000,
            )
            page.get_by_test_id("diagrams-list").get_by_text("Arch Diagram Renamed").click()
            page.wait_for_function(
                "() => document.querySelector('[data-testid=\"diagram-editor-heading\"]')?.textContent === 'Arch Diagram Renamed'",
                timeout=5000,
            )

            # External client bumps server to next version with distinct source + description
            server_before_ext = api_req(
                base_url,
                f"/api/plugins/diagrams/diagrams/{arch_dgm['id']}",
                alice_token,
            )["diagram"]
            ext_v3 = api_req(
                base_url,
                f"/api/plugins/diagrams/diagrams/{arch_dgm['id']}",
                alice_token,
                method="PATCH",
                body={
                    "source": "flowchart LR\n  External --> UpdateV3",
                    "description": "External authoritative description",
                    "expectedVersion": server_before_ext["version"],
                },
            )["diagram"]

            page.get_by_role("button", name="Refresh", exact=True).click()
            page.wait_for_function(
                "() => document.querySelector('[data-testid=\"diagram-source-editor\"]')?.value === 'flowchart LR\\n  External --> UpdateV3'",
                timeout=5000,
            )

            # Release stale earlier PATCH response -> MUST NOT overwrite v3 source, description, or list item!
            page.evaluate("() => { window.__r4ReleasePatchResp(); window.__restoreR4PatchResp(); }")
            page.wait_for_timeout(150)
            assert (
                page.get_by_test_id("diagram-source-editor").input_value()
                == "flowchart LR\n  External --> UpdateV3"
            ), "R4 P1 #1: Stale PATCH response overwrote refreshed external v3 source!"

            page.get_by_label("Edit diagram title").fill("Arch Diagram Ext Preserved")
            page.get_by_test_id("diagram-save-btn").click()
            page.wait_for_function(
                "() => (document.querySelector('[data-testid=\"diagrams-status-banner\"]')?.textContent || '').includes('Arch Diagram Ext Preserved')",
                timeout=5000,
            )
            after_r4_p1 = api_req(
                base_url,
                f"/api/plugins/diagrams/diagrams/{arch_dgm['id']}",
                alice_token,
            )["diagram"]
            assert after_r4_p1["version"] == ext_v3["version"] + 1
            assert after_r4_p1["source"] == "flowchart LR\n  External --> UpdateV3", (
                f"R4 P1 #1: External v3 source lost: {after_r4_p1}"
            )
            assert after_r4_p1["description"] == "External authoritative description", (
                f"R4 P1 #1: External v3 description lost: {after_r4_p1}"
            )

            # 5f-iv) R4 P1 #2: Cross-mount save failure (409 conflict, network failure, and edit-during-remount 409)
            # 1. Cross-mount 409 conflict: hold PATCH before sending -> unmount -> remount -> open A -> external bumps ->
            #    release PATCH (409) -> conflict banner + dirty -> Refresh MUST keep draft -> Reload latest loads external!
            expected_dgm_409 = "Failed to load resource: the server responded with a status of 409 (Conflict)"
            page.evaluate(
                """
                () => {
                  const origFetch = window.fetch.bind(window);
                  window.__r4HoldBeforeSend = true;
                  window.__r4ReleaseBeforeSend = null;
                  window.__restoreR4BeforeSend = () => { window.fetch = origFetch; };
                  window.fetch = async (input, init) => {
                    const url = typeof input === 'string' ? input : input.url;
                    const method = (init?.method || 'GET').toUpperCase();
                    if (window.__r4HoldBeforeSend && method === 'PATCH' && url.includes('/api/plugins/diagrams/diagrams/')) {
                      window.__r4HoldBeforeSend = false;
                      await new Promise((resolve) => { window.__r4ReleaseBeforeSend = resolve; });
                      return origFetch(input, init);
                    }
                    return origFetch(input, init);
                  };
                }
                """
            )
            page.get_by_test_id("diagram-source-editor").fill("flowchart LR\n  REMOUNT_409 --> DRAFT")
            page.get_by_test_id("diagram-save-btn").click()
            page.wait_for_function("() => window.__r4ReleaseBeforeSend !== null", timeout=5000)

            page.get_by_role("button", name="# alice-secret").click()
            page.get_by_test_id("diagrams-view").wait_for(state="detached", timeout=5000)
            open_view(page, "Diagrams")
            page.get_by_test_id("diagrams-view").wait_for(timeout=5000)
            page.get_by_test_id("diagrams-list").get_by_text("Arch Diagram Ext Preserved").click()
            page.wait_for_function(
                "() => document.querySelector('[data-testid=\"diagram-source-editor\"]')?.value === 'flowchart LR\\n  REMOUNT_409 --> DRAFT'",
                timeout=5000,
            )

            # External updates A before held PATCH is sent
            api_req(
                base_url,
                f"/api/plugins/diagrams/diagrams/{arch_dgm['id']}",
                alice_token,
                method="PATCH",
                body={
                    "source": "flowchart LR\n  External --> RemountConflict",
                    "expectedVersion": after_r4_p1["version"],
                },
            )
            page.evaluate("() => { window.__r4ReleaseBeforeSend(); window.__restoreR4BeforeSend(); }")
            page.get_by_test_id("diagram-conflict-banner").wait_for(timeout=5000)
            page.get_by_test_id("diagrams-error-banner").wait_for(timeout=5000)
            if expected_dgm_409 in console_errors:
                console_errors.remove(expected_dgm_409)

            # Refresh MUST preserve user's draft after cross-mount 409!
            page.get_by_role("button", name="Refresh", exact=True).click()
            page.wait_for_timeout(200)
            assert (
                page.get_by_test_id("diagram-source-editor").input_value()
                == "flowchart LR\n  REMOUNT_409 --> DRAFT"
            ), "R4 P1 #2: Refresh wiped cross-mount 409 draft!"

            # Clicking Reload latest cleanly accepts external version
            page.get_by_role("button", name="Reload latest", exact=True).click()
            page.wait_for_function(
                "() => document.querySelector('[data-testid=\"diagram-source-editor\"]')?.value === 'flowchart LR\\n  External --> RemountConflict'",
                timeout=5000,
            )

            # 2. Cross-mount network failure: hold PATCH -> unmount -> remount -> open A -> abort PATCH ->
            #    error banner + dirty -> Refresh MUST keep draft!
            page.evaluate(
                """
                () => {
                  const origFetch = window.fetch.bind(window);
                  window.__r4FailNextPatch = true;
                  window.__r4TriggerNetFail = null;
                  window.__restoreR4NetFail = () => { window.fetch = origFetch; };
                  window.fetch = async (input, init) => {
                    const url = typeof input === 'string' ? input : input.url;
                    const method = (init?.method || 'GET').toUpperCase();
                    if (window.__r4FailNextPatch && method === 'PATCH' && url.includes('/api/plugins/diagrams/diagrams/')) {
                      window.__r4FailNextPatch = false;
                      await new Promise((resolve) => { window.__r4TriggerNetFail = resolve; });
                      throw new TypeError('Simulated network outage');
                    }
                    return origFetch(input, init);
                  };
                }
                """
            )
            page.get_by_test_id("diagram-source-editor").fill("flowchart LR\n  REMOUNT_NET --> DRAFT")
            page.get_by_test_id("diagram-save-btn").click()
            page.wait_for_function("() => window.__r4TriggerNetFail !== null", timeout=5000)

            page.get_by_role("button", name="# alice-secret").click()
            page.get_by_test_id("diagrams-view").wait_for(state="detached", timeout=5000)
            open_view(page, "Diagrams")
            page.get_by_test_id("diagrams-view").wait_for(timeout=5000)
            page.get_by_test_id("diagrams-list").get_by_text("Arch Diagram Ext Preserved").click()
            page.wait_for_function(
                "() => document.querySelector('[data-testid=\"diagram-source-editor\"]')?.value === 'flowchart LR\\n  REMOUNT_NET --> DRAFT'",
                timeout=5000,
            )
            page.evaluate("() => { window.__r4TriggerNetFail(); window.__restoreR4NetFail(); }")
            page.get_by_test_id("diagrams-error-banner").wait_for(timeout=5000)
            assert "Simulated network outage" in page.get_by_test_id("diagrams-error-banner").inner_text()
            page.get_by_role("button", name="Refresh", exact=True).click()
            page.wait_for_timeout(200)
            assert (
                page.get_by_test_id("diagram-source-editor").input_value()
                == "flowchart LR\n  REMOUNT_NET --> DRAFT"
            ), "R4 P1 #2: Refresh wiped cross-mount network-failure draft!"

            # 3. Cross-mount 409 while continuing to edit after remount -> newly edited draft preserved across Refresh!
            cur_after_net = api_req(
                base_url,
                f"/api/plugins/diagrams/diagrams/{arch_dgm['id']}",
                alice_token,
            )["diagram"]
            page.evaluate(
                """
                () => {
                  const origFetch = window.fetch.bind(window);
                  window.__r4HoldEditConflict = true;
                  window.__r4ReleaseEditConflict = null;
                  window.__restoreR4EditConflict = () => { window.fetch = origFetch; };
                  window.fetch = async (input, init) => {
                    const url = typeof input === 'string' ? input : input.url;
                    const method = (init?.method || 'GET').toUpperCase();
                    if (window.__r4HoldEditConflict && method === 'PATCH' && url.includes('/api/plugins/diagrams/diagrams/')) {
                      window.__r4HoldEditConflict = false;
                      await new Promise((resolve) => { window.__r4ReleaseEditConflict = resolve; });
                      return origFetch(input, init);
                    }
                    return origFetch(input, init);
                  };
                }
                """
            )
            page.get_by_test_id("diagram-source-editor").fill("flowchart LR\n  REMOUNT_EDIT --> STEP1")
            page.get_by_test_id("diagram-save-btn").click()
            page.wait_for_function("() => window.__r4ReleaseEditConflict !== null", timeout=5000)

            page.get_by_role("button", name="# alice-secret").click()
            page.get_by_test_id("diagrams-view").wait_for(state="detached", timeout=5000)
            open_view(page, "Diagrams")
            page.get_by_test_id("diagrams-view").wait_for(timeout=5000)
            page.get_by_test_id("diagrams-list").get_by_text("Arch Diagram Ext Preserved").click()
            page.wait_for_function(
                "() => document.querySelector('[data-testid=\"diagram-source-editor\"]')?.value === 'flowchart LR\\n  REMOUNT_EDIT --> STEP1'",
                timeout=5000,
            )
            # Continue editing BEFORE held PATCH fails with 409!
            page.get_by_test_id("diagram-source-editor").fill("flowchart LR\n  REMOUNT_EDIT --> STEP2")
            api_req(
                base_url,
                f"/api/plugins/diagrams/diagrams/{arch_dgm['id']}",
                alice_token,
                method="PATCH",
                body={
                    "source": "flowchart LR\n  External --> EditConflict",
                    "expectedVersion": cur_after_net["version"],
                },
            )
            page.evaluate("() => { window.__r4ReleaseEditConflict(); window.__restoreR4EditConflict(); }")
            page.get_by_test_id("diagram-conflict-banner").wait_for(timeout=5000)
            if expected_dgm_409 in console_errors:
                console_errors.remove(expected_dgm_409)
            page.get_by_role("button", name="Refresh", exact=True).click()
            page.wait_for_timeout(200)
            assert (
                page.get_by_test_id("diagram-source-editor").input_value()
                == "flowchart LR\n  REMOUNT_EDIT --> STEP2"
            ), "R4 P1 #2: Continuing to edit during cross-mount 409 lost STEP2 draft!"
            page.get_by_role("button", name="Reload latest", exact=True).click()
            page.wait_for_function(
                "() => document.querySelector('[data-testid=\"diagram-source-editor\"]')?.value === 'flowchart LR\\n  External --> EditConflict'",
                timeout=5000,
            )

            # 5f-v) R5 P1 #1 (twice.py): Consecutive saves op1 (First --> Body) + op2 (Second --> Body) ->
            # switch A -> B -> A -> release op1 response (v2) while holding op2 before send -> Refresh ->
            # rename title -> release op2 (v3) -> save title -> DB MUST keep Second --> Body!
            page.evaluate(
                """
                () => {
                  const origFetch = window.fetch.bind(window);
                  window.__r5PatchCount = 0;
                  window.__r5ReleaseOp1Resp = null;
                  window.__r5ReleaseOp2Send = null;
                  window.__r5Op2Done = false;
                  window.__restoreR5Twice = () => { window.fetch = origFetch; };
                  window.fetch = async (input, init) => {
                    const url = typeof input === 'string' ? input : input.url;
                    const method = (init?.method || 'GET').toUpperCase();
                    if (method === 'PATCH' && url.includes('/api/plugins/diagrams/diagrams/')) {
                      window.__r5PatchCount += 1;
                      if (window.__r5PatchCount === 1) {
                        const res = await origFetch(input, init);
                        await new Promise((resolve) => { window.__r5ReleaseOp1Resp = resolve; });
                        return res;
                      }
                      if (window.__r5PatchCount === 2) {
                        await new Promise((resolve) => { window.__r5ReleaseOp2Send = resolve; });
                        const res = await origFetch(input, init);
                        window.__r5Op2Done = true;
                        return res;
                      }
                    }
                    return origFetch(input, init);
                  };
                }
                """
            )
            page.get_by_test_id("diagram-source-editor").fill("flowchart LR\n  First --> Body")
            page.get_by_test_id("diagram-save-btn").click()
            page.wait_for_function("() => window.__r5ReleaseOp1Resp !== null", timeout=5000)

            page.get_by_test_id("diagram-source-editor").fill("flowchart LR\n  Second --> Body")
            page.get_by_test_id("diagram-save-btn").click()

            # Switch A -> B -> A while op1 & op2 are pending
            page.get_by_test_id("diagrams-list").get_by_text("XSS Diagram").click()
            page.wait_for_function(
                "() => document.querySelector('[data-testid=\"diagram-editor-heading\"]')?.textContent === 'XSS Diagram'",
                timeout=5000,
            )
            page.get_by_test_id("diagrams-list").get_by_text("Arch Diagram Ext Preserved").click()
            page.wait_for_function(
                "() => document.querySelector('[data-testid=\"diagram-source-editor\"]')?.value === 'flowchart LR\\n  Second --> Body'",
                timeout=5000,
            )

            # Release op1 response -> op2 enters send gate
            page.evaluate("() => { window.__r5ReleaseOp1Resp(); }")
            page.wait_for_function("() => window.__r5ReleaseOp2Send !== null", timeout=5000)

            # Refresh while op2 is held before sending -> MUST NOT clobber Second --> Body!
            page.get_by_role("button", name="Refresh", exact=True).click()
            page.wait_for_timeout(200)
            assert (
                page.get_by_test_id("diagram-source-editor").input_value()
                == "flowchart LR\n  Second --> Body"
            ), "R5 P1 #1: Refresh clobbered pending op2 Second --> Body with op1 First --> Body!"

            # Rename title only, release op2, then save title -> DB MUST keep Second --> Body!
            page.get_by_label("Edit diagram title").fill("Arch Diagram Twice Safe")
            page.evaluate("() => { window.__r5ReleaseOp2Send(); window.__restoreR5Twice(); }")
            page.wait_for_function("() => window.__r5Op2Done === true", timeout=5000)
            page.wait_for_timeout(150)
            page.get_by_test_id("diagram-save-btn").click()
            page.wait_for_function(
                "() => (document.querySelector('[data-testid=\"diagrams-status-banner\"]')?.textContent || '').includes('Arch Diagram Twice Safe')",
                timeout=5000,
            )
            r5_twice_db = api_req(
                base_url,
                f"/api/plugins/diagrams/diagrams/{arch_dgm['id']}",
                alice_token,
            )["diagram"]
            assert r5_twice_db["title"] == "Arch Diagram Twice Safe"
            assert r5_twice_db["source"] == "flowchart LR\n  Second --> Body", (
                f"R5 P1 #1: Consecutive save lost Second --> Body: {r5_twice_db}"
            )

            # 5f-vi) R5 P1 #2 (other.py): Save A (hold before send) -> switch to B -> external bumps A ->
            # release A's PATCH (409) -> B MUST have 0 errors -> switch back to A -> recovers draft & conflict
            # across Refresh AND B -> A again!
            page.evaluate(
                """
                () => {
                  const origFetch = window.fetch.bind(window);
                  window.__r5OtherHold = true;
                  window.__r5OtherRelease = null;
                  window.__restoreR5Other = () => { window.fetch = origFetch; };
                  window.fetch = async (input, init) => {
                    const url = typeof input === 'string' ? input : input.url;
                    const method = (init?.method || 'GET').toUpperCase();
                    if (window.__r5OtherHold && method === 'PATCH' && url.includes('/api/plugins/diagrams/diagrams/')) {
                      window.__r5OtherHold = false;
                      await new Promise((resolve) => { window.__r5OtherRelease = resolve; });
                      return origFetch(input, init);
                    }
                    return origFetch(input, init);
                  };
                }
                """
            )
            page.get_by_test_id("diagram-source-editor").fill("flowchart LR\n  OTHER_SWITCH --> DRAFT")
            page.get_by_test_id("diagram-save-btn").click()
            page.wait_for_function("() => window.__r5OtherRelease !== null", timeout=5000)

            # Switch to B while component stays mounted
            page.get_by_test_id("diagrams-list").get_by_text("XSS Diagram").click()
            page.wait_for_function(
                "() => document.querySelector('[data-testid=\"diagram-editor-heading\"]')?.textContent === 'XSS Diagram'",
                timeout=5000,
            )
            api_req(
                base_url,
                f"/api/plugins/diagrams/diagrams/{arch_dgm['id']}",
                alice_token,
                method="PATCH",
                body={
                    "source": "flowchart LR\n  External --> OtherConflict",
                    "expectedVersion": r5_twice_db["version"],
                },
            )
            page.evaluate("() => { window.__r5OtherRelease(); window.__restoreR5Other(); }")
            page.wait_for_timeout(200)
            if expected_dgm_409 in console_errors:
                console_errors.remove(expected_dgm_409)
            # Diagram B MUST NOT be polluted by A's conflict banner!
            assert page.get_by_test_id("diagrams-error-banner").count() == 0, (
                "R5 P1 #2: Diagram A's save error polluted Diagram B!"
            )
            assert page.get_by_test_id("diagram-conflict-banner").count() == 0, (
                "R5 P1 #2: Diagram A's conflict banner polluted Diagram B!"
            )

            # Switch back to A -> recovers OTHER_SWITCH --> DRAFT + conflict banner across Refresh & B->A!
            page.get_by_test_id("diagrams-list").get_by_text("Arch Diagram Twice Safe").click()
            page.get_by_test_id("diagram-conflict-banner").wait_for(timeout=5000)
            assert (
                page.get_by_test_id("diagram-source-editor").input_value()
                == "flowchart LR\n  OTHER_SWITCH --> DRAFT"
            )
            page.get_by_role("button", name="Refresh", exact=True).click()
            page.wait_for_timeout(200)
            assert (
                page.get_by_test_id("diagram-source-editor").input_value()
                == "flowchart LR\n  OTHER_SWITCH --> DRAFT"
            )
            page.get_by_test_id("diagrams-list").get_by_text("XSS Diagram").click()
            page.get_by_test_id("diagrams-list").get_by_text("Arch Diagram Twice Safe").click()
            page.get_by_test_id("diagram-conflict-banner").wait_for(timeout=5000)
            assert (
                page.get_by_test_id("diagram-source-editor").input_value()
                == "flowchart LR\n  OTHER_SWITCH --> DRAFT"
            )
            page.get_by_role("button", name="Reload latest", exact=True).click()
            page.wait_for_function(
                "() => document.querySelector('[data-testid=\"diagram-source-editor\"]')?.value === 'flowchart LR\\n  External --> OtherConflict'",
                timeout=5000,
            )

            # 5f-vii) R5 P2 #1 (initial.py): Cross-mount save_succeeded interleaving with initial list GET
            # MUST still show full totalCount, all list items, and default editor with updated vN!
            page.evaluate(
                """
                () => {
                  const origFetch = window.fetch.bind(window);
                  window.__r5InitHoldPatch = true;
                  window.__r5InitReleasePatch = null;
                  window.__r5InitHoldGet = false;
                  window.__r5InitReleaseGet = null;
                  window.__r5InitPatchDone = false;
                  window.__restoreR5Init = () => { window.fetch = origFetch; };
                  window.fetch = async (input, init) => {
                    const url = typeof input === 'string' ? input : input.url;
                    const method = (init?.method || 'GET').toUpperCase();
                    if (window.__r5InitHoldPatch && method === 'PATCH' && url.includes('/api/plugins/diagrams/diagrams/')) {
                      window.__r5InitHoldPatch = false;
                      await new Promise((resolve) => { window.__r5InitReleasePatch = resolve; });
                      const res = await origFetch(input, init);
                      window.__r5InitPatchDone = true;
                      return res;
                    }
                    if (window.__r5InitHoldGet && method === 'GET' && url.includes('/diagrams?')) {
                      window.__r5InitHoldGet = false;
                      const res = await origFetch(input, init);
                      await new Promise((resolve) => { window.__r5InitReleaseGet = resolve; });
                      return res;
                    }
                    return origFetch(input, init);
                  };
                }
                """
            )
            page.get_by_test_id("diagram-source-editor").fill("flowchart LR\n  INITIAL_RACE --> OK")
            page.get_by_test_id("diagram-save-btn").click()
            page.wait_for_function("() => window.__r5InitReleasePatch !== null", timeout=5000)

            page.get_by_role("button", name="# alice-secret").click()
            page.get_by_test_id("diagrams-view").wait_for(state="detached", timeout=5000)
            page.evaluate("() => { window.__r5InitHoldGet = true; }")
            open_view(page, "Diagrams")
            page.wait_for_function("() => window.__r5InitReleaseGet !== null", timeout=5000)

            # Release PATCH first (cross-mount save_succeeded while initial GET is still held), then release initial GET!
            page.evaluate("() => { window.__r5InitReleasePatch(); }")
            page.wait_for_function("() => window.__r5InitPatchDone === true", timeout=5000)
            page.wait_for_timeout(100)
            page.evaluate("() => { window.__r5InitReleaseGet(); window.__restoreR5Init(); }")
            page.get_by_test_id("diagram-editor-heading").wait_for(timeout=5000)
            assert page.locator('[data-testid^="diagram-item-"]').count() >= 2, (
                "R5 P2 #1: Cross-mount save_succeeded dropped initial list items!"
            )
            assert "0 diagram(s)" not in page.get_by_test_id("diagrams-view").inner_text(), (
                "R5 P2 #1: Cross-mount save_succeeded left totalCount at 0!"
            )

            # 5f-viii) R6 P1 #1 (active / active-net / retry): Failure while A is selected -> switch B -> A ->
            # MUST restore failed draft & alert, B stays unpolluted; retry failure also persists across B -> A!
            page.get_by_test_id("diagrams-list").get_by_text("Arch Diagram Twice Safe").click()
            page.wait_for_function(
                "() => document.querySelector('[data-testid=\"diagram-editor-heading\"]')?.textContent === 'Arch Diagram Twice Safe'",
                timeout=5000,
            )
            r6_srv = api_req(
                base_url,
                f"/api/plugins/diagrams/diagrams/{arch_dgm['id']}",
                alice_token,
            )["diagram"]
            api_req(
                base_url,
                f"/api/plugins/diagrams/diagrams/{arch_dgm['id']}",
                alice_token,
                method="PATCH",
                body={
                    "source": "flowchart LR\n  External --> Active409",
                    "expectedVersion": r6_srv["version"],
                },
            )
            page.get_by_test_id("diagram-source-editor").fill("flowchart LR\n  ACTIVE_409 --> TRY1")
            page.get_by_test_id("diagram-save-btn").click()
            page.get_by_test_id("diagram-conflict-banner").wait_for(timeout=5000)
            if expected_dgm_409 in console_errors:
                console_errors.remove(expected_dgm_409)
            # Switch A -> B -> A while keeping component mounted
            page.get_by_test_id("diagrams-list").get_by_text("XSS Diagram").click()
            assert page.get_by_test_id("diagrams-error-banner").count() == 0
            page.get_by_test_id("diagrams-list").get_by_text("Arch Diagram Twice Safe").click()
            page.get_by_test_id("diagram-conflict-banner").wait_for(timeout=5000)
            assert (
                page.get_by_test_id("diagram-source-editor").input_value()
                == "flowchart LR\n  ACTIVE_409 --> TRY1"
            ), "R6 P1 #1: Active 409 draft lost on A->B->A switch!"
            # Edit to TRY2 and fail again -> switch A -> B -> A MUST keep TRY2!
            page.get_by_test_id("diagram-source-editor").fill("flowchart LR\n  ACTIVE_409 --> TRY2")
            page.get_by_test_id("diagram-save-btn").click()
            page.wait_for_timeout(200)
            if expected_dgm_409 in console_errors:
                console_errors.remove(expected_dgm_409)
            page.get_by_test_id("diagrams-list").get_by_text("XSS Diagram").click()
            page.get_by_test_id("diagrams-list").get_by_text("Arch Diagram Twice Safe").click()
            page.get_by_test_id("diagram-conflict-banner").wait_for(timeout=5000)
            assert (
                page.get_by_test_id("diagram-source-editor").input_value()
                == "flowchart LR\n  ACTIVE_409 --> TRY2"
            ), "R6 P1 #1: Retry 409 draft TRY2 lost on A->B->A switch!"
            page.get_by_role("button", name="Reload latest", exact=True).click()
            page.wait_for_function(
                "() => document.querySelector('[data-testid=\"diagram-source-editor\"]')?.value === 'flowchart LR\\n  External --> Active409'",
                timeout=5000,
            )

            # 5f-ix) R6 P2 #2 (queued-net.py): op1 fails with network error, op2 succeeds -> clears superseded error banner!
            page.evaluate(
                """
                () => {
                  const origFetch = window.fetch.bind(window);
                  window.__r6NetCount = 0;
                  window.__r6ReleaseNetFail = null;
                  window.__restoreR6Net = () => { window.fetch = origFetch; };
                  window.fetch = async (input, init) => {
                    const url = typeof input === 'string' ? input : input.url;
                    const method = (init?.method || 'GET').toUpperCase();
                    if (method === 'PATCH' && url.includes('/api/plugins/diagrams/diagrams/')) {
                      window.__r6NetCount += 1;
                      if (window.__r6NetCount === 1) {
                        await new Promise((resolve) => { window.__r6ReleaseNetFail = resolve; });
                        throw new TypeError('Simulated queued failure');
                      }
                    }
                    return origFetch(input, init);
                  };
                }
                """
            )
            page.get_by_test_id("diagram-source-editor").fill("flowchart LR\n  QUEUED_OP1 --> FAIL")
            page.get_by_test_id("diagram-save-btn").click()
            page.wait_for_function("() => window.__r6ReleaseNetFail !== null", timeout=5000)
            page.get_by_test_id("diagram-source-editor").fill("flowchart LR\n  QUEUED_OP2 --> OK")
            page.get_by_test_id("diagram-save-btn").click()
            page.evaluate("() => { window.__r6ReleaseNetFail(); window.__restoreR6Net(); }")
            page.wait_for_function(
                "() => (document.querySelector('[data-testid=\"diagrams-status-banner\"]')?.textContent || '').includes('Saved')",
                timeout=5000,
            )
            assert page.get_by_test_id("diagrams-error-banner").count() == 0, (
                "R6 P2 #2: Superseded op1 network error banner survived op2 success!"
            )

            # 5f-x) R6 P2 #3 (filter.py): Format filter switch to D2 interleaved with in-flight PATCH
            # MUST settle on D2 filter results (0 Mermaid items), never stall on old Mermaid list!
            page.evaluate(
                """
                () => {
                  const origFetch = window.fetch.bind(window);
                  window.__r6FilterHoldPatch = true;
                  window.__r6FilterReleasePatch = null;
                  window.__r6FilterHoldGet = true;
                  window.__r6FilterReleaseGet = null;
                  window.__r6FilterPatchDone = false;
                  window.__restoreR6Filter = () => { window.fetch = origFetch; };
                  window.fetch = async (input, init) => {
                    const url = typeof input === 'string' ? input : input.url;
                    const method = (init?.method || 'GET').toUpperCase();
                    if (window.__r6FilterHoldPatch && method === 'PATCH' && url.includes('/api/plugins/diagrams/diagrams/')) {
                      window.__r6FilterHoldPatch = false;
                      await new Promise((resolve) => { window.__r6FilterReleasePatch = resolve; });
                      const res = await origFetch(input, init);
                      window.__r6FilterPatchDone = true;
                      return res;
                    }
                    if (window.__r6FilterHoldGet && method === 'GET' && url.includes('format=d2')) {
                      window.__r6FilterHoldGet = false;
                      const res = await origFetch(input, init);
                      await new Promise((resolve) => { window.__r6FilterReleaseGet = resolve; });
                      return res;
                    }
                    return origFetch(input, init);
                  };
                }
                """
            )
            page.get_by_test_id("diagram-source-editor").fill("flowchart LR\n  FILTER_RACE --> OK")
            page.get_by_test_id("diagram-save-btn").click()
            page.wait_for_function("() => window.__r6FilterReleasePatch !== null", timeout=5000)
            page.get_by_label("Filter diagram format").select_option("d2")
            page.wait_for_function("() => window.__r6FilterReleaseGet !== null", timeout=5000)
            page.evaluate("() => { window.__r6FilterReleasePatch(); }")
            page.wait_for_function("() => window.__r6FilterPatchDone === true", timeout=5000)
            page.evaluate("() => { window.__r6FilterReleaseGet(); window.__restoreR6Filter(); }")
            page.wait_for_function(
                "() => (document.querySelector('[data-testid=\"diagrams-view\"]')?.textContent || '').includes('0 diagram(s)') && document.querySelectorAll('[data-testid^=\"diagram-item-\"]').length === 0",
                timeout=5000,
            )
            # Restore filter back to All formats for subsequent checks
            page.get_by_label("Filter diagram format").select_option("")
            page.wait_for_function(
                "() => document.querySelectorAll('[data-testid^=\"diagram-item-\"]').length >= 2",
                timeout=5000,
            )

            # 5f-xi) R7 P1 #1 (edit-retry) & R7 P2 #1 (discard):
            # - Editing further while retry 409 is in flight + switching to B before 409 settles MUST preserve THIRD --> KEEP.
            # - Clicking Reload latest while retry 409 is in flight MUST NOT let the late 409 reactivate discarded draft.
            page.get_by_test_id("diagrams-list").get_by_text("Arch Diagram Twice Safe").click()
            page.wait_for_function(
                "() => document.querySelector('[data-testid=\"diagram-editor-heading\"]')?.textContent === 'Arch Diagram Twice Safe'",
                timeout=5000,
            )
            r7_srv = api_req(
                base_url,
                f"/api/plugins/diagrams/diagrams/{arch_dgm['id']}",
                alice_token,
            )["diagram"]
            api_req(
                base_url,
                f"/api/plugins/diagrams/diagrams/{arch_dgm['id']}",
                alice_token,
                method="PATCH",
                body={
                    "source": "flowchart LR\n  External --> R7Base",
                    "expectedVersion": r7_srv["version"],
                },
            )
            page.get_by_test_id("diagram-source-editor").fill("flowchart LR\n  R7_TRY --> ONE")
            page.get_by_test_id("diagram-save-btn").click()
            page.get_by_test_id("diagram-conflict-banner").wait_for(timeout=5000)
            if expected_dgm_409 in console_errors:
                console_errors.remove(expected_dgm_409)

            # Hold retry 409 response while editing further to THIRD --> KEEP and switching to B
            page.evaluate(
                """
                () => {
                  const origFetch = window.fetch.bind(window);
                  window.__r7HoldRetryCount = 2;
                  window.__r7ReleaseRetry = null;
                  window.__restoreR7Fetch = () => { window.fetch = origFetch; };
                  window.fetch = async (input, init) => {
                    const url = typeof input === 'string' ? input : input.url;
                    const method = (init?.method || 'GET').toUpperCase();
                    if (window.__r7HoldRetryCount > 0 && method === 'PATCH' && url.includes('/api/plugins/diagrams/diagrams/')) {
                      window.__r7HoldRetryCount -= 1;
                      const res = await origFetch(input, init);
                      await new Promise((resolve) => { window.__r7ReleaseRetry = resolve; });
                      return res;
                    }
                    return origFetch(input, init);
                  };
                }
                """
            )
            page.get_by_test_id("diagram-source-editor").fill("flowchart LR\n  SECOND --> TRY")
            page.get_by_test_id("diagram-save-btn").click()
            page.wait_for_function("() => window.__r7ReleaseRetry !== null", timeout=5000)
            page.get_by_test_id("diagram-source-editor").fill("flowchart LR\n  THIRD --> KEEP")
            page.get_by_test_id("diagrams-list").get_by_text("XSS Diagram").click()
            page.evaluate("() => { const r = window.__r7ReleaseRetry; window.__r7ReleaseRetry = null; r(); }")
            page.wait_for_function(
                "() => document.querySelector('[data-testid=\"diagram-save-btn\"]')?.textContent === 'Save Diagram'",
                timeout=5000,
            )
            if expected_dgm_409 in console_errors:
                console_errors.remove(expected_dgm_409)
            assert page.get_by_test_id("diagrams-error-banner").count() == 0, (
                "R7 P1 #1: B was polluted by A's retry 409!"
            )
            page.get_by_test_id("diagrams-list").get_by_text("Arch Diagram Twice Safe").click()
            page.get_by_test_id("diagram-conflict-banner").wait_for(timeout=5000)
            assert (
                page.get_by_test_id("diagram-source-editor").input_value()
                == "flowchart LR\n  THIRD --> KEEP"
            ), "R7 P1 #1: Late 409 while on B overwrote newer THIRD --> KEEP draft!"

            # Now test R7 P2 #1 (discard): retry again (held), click Reload latest, release late 409 -> stays External --> R7Base!
            page.get_by_test_id("diagram-source-editor").fill("flowchart LR\n  DISCARD --> ME")
            page.get_by_test_id("diagram-save-btn").click()
            page.wait_for_function("() => window.__r7ReleaseRetry !== null", timeout=5000)
            page.get_by_role("button", name="Reload latest", exact=True).click()
            page.wait_for_function(
                "() => (document.querySelector('[data-testid=\"diagram-source-editor\"]')?.value || '').includes('External --> R7Base')",
                timeout=5000,
            )
            page.evaluate("() => { const r = window.__r7ReleaseRetry; window.__r7ReleaseRetry = null; window.__restoreR7Fetch(); r(); }")
            page.wait_for_function(
                "() => document.querySelector('[data-testid=\"diagram-save-btn\"]')?.textContent === 'Save Diagram'",
                timeout=5000,
            )
            if expected_dgm_409 in console_errors:
                console_errors.remove(expected_dgm_409)
            page.wait_for_timeout(150)
            assert "External --> R7Base" in page.get_by_test_id("diagram-source-editor").input_value(), (
                "R7 P2 #1: Late 409 after Reload latest reactivated discarded draft!"
            )
            assert page.get_by_test_id("diagram-conflict-banner").count() == 0
            page.get_by_test_id("diagrams-list").get_by_text("XSS Diagram").click()
            page.get_by_test_id("diagrams-list").get_by_text("Arch Diagram Twice Safe").click()
            assert "External --> R7Base" in page.get_by_test_id("diagram-source-editor").input_value(), (
                "R7 P2 #1: Reopening after Reload latest restored discarded draft!"
            )

            # 5f-xii) R7 P2 #2 (format): Saving a Mermaid diagram as D2 under Mermaid filter MUST update
            # filtered count & list immediately without manual Refresh!
            page.get_by_label("Filter diagram format").select_option("mermaid")
            page.wait_for_function(
                "() => document.querySelectorAll('[data-testid^=\"diagram-item-\"]').length >= 2",
                timeout=5000,
            )
            before_mermaid_items = page.locator('[data-testid^="diagram-item-"]').count()
            page.get_by_test_id("diagrams-list").get_by_text("Arch Diagram Twice Safe").click()
            page.get_by_label("Edit diagram format").select_option("d2")
            page.get_by_test_id("diagram-source-editor").fill("A -> B")
            page.get_by_test_id("diagram-save-btn").click()
            page.get_by_test_id("diagrams-status-banner").wait_for(timeout=5000)
            page.wait_for_function(
                f"() => document.querySelector('[data-testid=\"diagrams-count\"]')?.textContent === '{before_mermaid_items - 1} diagram(s)' && document.querySelectorAll('[data-testid^=\"diagram-item-\"]').length === {before_mermaid_items - 1}",
                timeout=5000,
            )
            # Restore Arch Diagram back to mermaid & filter back to All formats
            expected_dgm_503 = "Failed to load resource: the server responded with a status of 503 (Service Unavailable)"
            console_errors[:] = [e for e in console_errors if e != expected_dgm_503]
            page.get_by_label("Filter diagram format").select_option("")
            page.wait_for_function(
                f"() => document.querySelectorAll('[data-testid^=\"diagram-item-\"]').length === {before_mermaid_items}",
                timeout=5000,
            )
            page.get_by_test_id("diagrams-list").get_by_text("Arch Diagram Twice Safe").click()
            page.get_by_label("Edit diagram format").select_option("mermaid")
            page.get_by_test_id("diagram-source-editor").fill("flowchart LR\n  Restored --> Mermaid")
            page.get_by_test_id("diagram-save-btn").click()
            page.get_by_test_id("diagrams-status-banner").wait_for(timeout=5000)
            console_errors[:] = [e for e in console_errors if e != expected_dgm_503]

            # 5f-xiii) R8 P1 (newer & undo-rename): Editing to Intermediate while PATCH is in flight,
            # then reverting to SAVE --> THIS after PATCH ack, clicking A directly and switching B -> A
            # MUST NOT resurrect Intermediate --> Draft!
            page.evaluate(
                """
                () => {
                  const origFetch = window.fetch.bind(window);
                  window.__r8HoldPatch = true;
                  window.__r8ReleasePatch = null;
                  window.__r8PatchDone = false;
                  window.__restoreR8Undo = () => { window.fetch = origFetch; };
                  window.fetch = async (input, init) => {
                    const url = typeof input === 'string' ? input : input.url;
                    const method = (init?.method || 'GET').toUpperCase();
                    if (window.__r8HoldPatch && method === 'PATCH' && url.includes('/api/plugins/diagrams/diagrams/')) {
                      window.__r8HoldPatch = false;
                      const res = await origFetch(input, init);
                      await new Promise((resolve) => { window.__r8ReleasePatch = resolve; });
                      window.__r8PatchDone = true;
                      return res;
                    }
                    return origFetch(input, init);
                  };
                }
                """
            )
            page.get_by_test_id("diagram-source-editor").fill("flowchart LR\n  SAVE --> THIS")
            page.get_by_test_id("diagram-save-btn").click()
            page.wait_for_function("() => window.__r8ReleasePatch !== null", timeout=5000)
            page.get_by_test_id("diagram-source-editor").fill("flowchart LR\n  Intermediate --> Draft")
            page.evaluate("() => { window.__r8ReleasePatch(); window.__restoreR8Undo(); }")
            page.wait_for_function("() => window.__r8PatchDone === true", timeout=5000)
            page.wait_for_timeout(150)
            # Revert intermediate edit back to SAVE --> THIS after PATCH ack
            page.get_by_test_id("diagram-source-editor").fill("flowchart LR\n  SAVE --> THIS")
            # Clicking already-selected A AND switching B -> A must keep SAVE --> THIS!
            page.get_by_test_id("diagrams-list").get_by_text("Arch Diagram Twice Safe").click()
            assert page.get_by_test_id("diagram-source-editor").input_value() == "flowchart LR\n  SAVE --> THIS", (
                "R8 P1: Clicking already-selected diagram reverted post-ack edit to Intermediate!"
            )
            page.get_by_test_id("diagrams-list").get_by_text("XSS Diagram").click()
            page.get_by_test_id("diagrams-list").get_by_text("Arch Diagram Twice Safe").click()
            assert page.get_by_test_id("diagram-source-editor").input_value() == "flowchart LR\n  SAVE --> THIS", (
                "R8 P1: Switching B -> A reverted post-ack edit to Intermediate!"
            )
            page.get_by_label("Edit diagram title").fill("Arch Diagram R8 Safe")
            page.get_by_test_id("diagram-save-btn").click()
            page.get_by_test_id("diagrams-status-banner").wait_for(timeout=5000)
            r8_db = api_req(
                base_url,
                f"/api/plugins/diagrams/diagrams/{arch_dgm['id']}",
                alice_token,
            )["diagram"]
            assert r8_db["source"] == "flowchart LR\n  SAVE --> THIS", (
                f"R8 P1: Stale Intermediate draft leaked into DB: {r8_db}"
            )
            # Restore original title for downstream assertions
            page.get_by_label("Edit diagram title").fill("Arch Diagram Twice Safe")
            page.get_by_test_id("diagram-save-btn").click()
            page.get_by_test_id("diagrams-status-banner").wait_for(timeout=5000)

            # 5f-xiv) R8 P2 (initial-filter & initial-enter): Cross-mount format-changing save settling
            # during remount initial/filter GETs MUST invalidate stale GETs and converge for BOTH
            # leaving (mermaid) and entering (d2) active filters!
            for target_filter in ("mermaid", "d2"):
                # Ensure Arch Diagram starts as mermaid before each sub-scenario
                page.get_by_label("Filter diagram format").select_option("")
                page.wait_for_function(
                    "() => document.querySelectorAll('[data-testid^=\"diagram-item-\"]').length >= 2",
                    timeout=5000,
                )
                r8p2_total = page.locator('[data-testid^="diagram-item-"]').count()
                page.get_by_test_id("diagrams-list").get_by_text("Arch Diagram Twice Safe").click()
                page.evaluate(
                    """
                    () => {
                      const origFetch = window.fetch.bind(window);
                      window.__r8fHoldPatch = true;
                      window.__r8fReleasePatch = null;
                      window.__r8fHoldGets = false;
                      window.__r8fHeldGets = [];
                      window.__r8fPatchDone = false;
                      window.__restoreR8f = () => { window.fetch = origFetch; };
                      window.fetch = async (input, init) => {
                        const url = typeof input === 'string' ? input : input.url;
                        const method = (init?.method || 'GET').toUpperCase();
                        if (window.__r8fHoldPatch && method === 'PATCH' && url.includes('/api/plugins/diagrams/diagrams/')) {
                          window.__r8fHoldPatch = false;
                          await new Promise((resolve) => { window.__r8fReleasePatch = resolve; });
                          const res = await origFetch(input, init);
                          window.__r8fPatchDone = true;
                          return res;
                        }
                        if (window.__r8fHoldGets && method === 'GET' && url.includes('/diagrams?')) {
                          const res = await origFetch(input, init);
                          await new Promise((resolve) => { window.__r8fHeldGets.push(resolve); });
                          return res;
                        }
                        return origFetch(input, init);
                      };
                    }
                    """
                )
                page.get_by_label("Edit diagram format").select_option("d2")
                page.get_by_test_id("diagram-source-editor").fill("A -> B")
                page.get_by_test_id("diagram-save-btn").click()
                page.wait_for_function("() => window.__r8fReleasePatch !== null", timeout=5000)

                # Unmount Diagrams -> Remount with initial + filter GETs held
                page.get_by_role("button", name="# alice-secret").click()
                page.get_by_test_id("diagrams-view").wait_for(state="detached", timeout=5000)
                page.evaluate("() => { window.__r8fHoldGets = true; }")
                open_view(page, "Diagrams")
                page.wait_for_function("() => window.__r8fHeldGets.length >= 1", timeout=5000)
                page.get_by_label("Filter diagram format").select_option(target_filter)
                page.wait_for_function("() => window.__r8fHeldGets.length >= 2", timeout=5000)

                # Release PATCH (format: mermaid -> d2), then stop holding future GETs and release the 2 stale GETs
                page.evaluate("() => { window.__r8fReleasePatch(); }")
                page.wait_for_function("() => window.__r8fPatchDone === true", timeout=5000)
                page.evaluate(
                    """
                    () => {
                      window.__r8fHoldGets = false;
                      const pending = window.__r8fHeldGets.splice(0);
                      window.__restoreR8f();
                      for (const fn of pending) fn();
                    }
                    """
                )
                expected_count = (r8p2_total - 1) if target_filter == "mermaid" else 1
                page.wait_for_function(
                    f"() => document.querySelector('[data-testid=\"diagrams-count\"]')?.textContent === '{expected_count} diagram(s)' && document.querySelectorAll('[data-testid^=\"diagram-item-\"]').length === {expected_count}",
                    timeout=5000,
                )
                if target_filter == "mermaid":
                    assert "d2 ·" not in page.get_by_test_id("diagrams-list").inner_text(), (
                        "R8 P2: D2 diagram leaked into Mermaid filtered list!"
                    )
                else:
                    assert "Arch Diagram Twice Safe" in page.get_by_test_id("diagrams-list").inner_text(), (
                        "R8 P2: Newly converted D2 diagram missing from D2 filtered list!"
                    )

                # Restore Arch Diagram back to mermaid for next sub-scenario / downstream checks
                page.get_by_label("Filter diagram format").select_option("")
                page.wait_for_function(
                    f"() => document.querySelectorAll('[data-testid^=\"diagram-item-\"]').length === {r8p2_total}",
                    timeout=5000,
                )
                page.get_by_test_id("diagrams-list").get_by_text("Arch Diagram Twice Safe").click()
                page.get_by_label("Edit diagram format").select_option("mermaid")
                page.get_by_test_id("diagram-source-editor").fill("flowchart LR\n  Restored --> R8P2")
                page.get_by_test_id("diagram-save-btn").click()
                page.get_by_test_id("diagrams-status-banner").wait_for(timeout=5000)
                console_errors[:] = [e for e in console_errors if e != expected_dgm_503]

            # 5g) R2 P2 #1 (XML-illegal control char rejected + DiagramPreview onError decode fallback & recovery)
            #     AND R2 P2 #4 (Nested loop/alt sequence SVG getBBox() non-overlapping header geometry)
            page.get_by_role("button", name="Refresh", exact=True).click()
            page.wait_for_function(
                "() => document.querySelectorAll('[data-testid^=\"diagram-item-\"]').length < 20",
                timeout=5000,
            )
            assert not console_errors, f"Unexpected console errors before R2 P2 #1 check: {console_errors}"
            page.get_by_test_id("diagram-source-editor").fill('flowchart TD\n  A["bad\x07ctrl"] --> B')
            page.get_by_test_id("diagram-studio-error").wait_for(timeout=5000)
            assert "illegal XML" in page.get_by_test_id("diagram-studio-error").inner_text()
            if expected_dgm_400 in console_errors:
                console_errors.remove(expected_dgm_400)

            # Also verify client-side <img> onError decode fallback when a malformed SVG payload arrives, then recover cleanly
            page.evaluate(
                """
                () => {
                  const origFetch = window.fetch.bind(window);
                  window.__dgmInjectBrokenSvg = true;
                  window.__restoreBrokenSvgFetch = () => { window.fetch = origFetch; };
                  window.fetch = async (input, init) => {
                    const url = typeof input === 'string' ? input : input.url;
                    if (window.__dgmInjectBrokenSvg && url.includes('/api/plugins/diagrams/render')) {
                      window.__dgmInjectBrokenSvg = false;
                      return new Response(
                        JSON.stringify({ format: 'mermaid', svg: '<svg xmlns="http://www.w3.org/2000/svg"><broken', cached: false }),
                        { status: 200, headers: { 'content-type': 'application/json' } }
                      );
                    }
                    return origFetch(input, init);
                  };
                }
                """
            )
            page.get_by_test_id("diagram-source-editor").fill("flowchart TD\n  TriggerBroken --> Fallback")
            page.wait_for_function(
                "() => (document.querySelector('[data-testid=\"diagram-studio-error\"]')?.textContent || '').toLowerCase().includes('decode')",
                timeout=5000,
            )
            assert "TriggerBroken --> Fallback" in page.get_by_test_id("diagram-studio-error").inner_text()
            page.evaluate("() => { window.__restoreBrokenSvgFetch(); }")

            # Recover cleanly with nested loop/alt sequence diagram and verify real Chromium SVG getBBox() non-overlap
            nested_seq_src = "sequenceDiagram\n  loop retry\n    alt valid\n      A->>B: send\n    else invalid\n      B-->>A: reject\n    end\n  end"
            page.get_by_test_id("diagram-source-editor").fill(nested_seq_src)
            page.wait_for_function(
                """
                () => {
                  const err = document.querySelector('[data-testid="diagram-studio-error"]');
                  const img = document.querySelector('[data-testid="diagram-studio-image"]');
                  return !err && Boolean(img && img.src.startsWith('blob:') && img.complete && img.naturalWidth > 0);
                }
                """,
                timeout=8000,
            )
            nested_rendered = api_req(
                base_url,
                "/api/plugins/diagrams/render",
                alice_token,
                method="POST",
                body={"format": "mermaid", "source": nested_seq_src},
            )
            bbox_check = page.evaluate(
                """
                (svgText) => {
                  const host = document.createElement('div');
                  host.style.position = 'fixed';
                  host.style.left = '-9999px';
                  host.innerHTML = svgText;
                  document.body.appendChild(host);
                  try {
                    const texts = Array.from(host.querySelectorAll('svg text'));
                    const boxOf = (label) => {
                      const el = texts.find((t) => (t.textContent || '').trim() === label);
                      if (!el) return null;
                      const b = el.getBBox();
                      return { x: b.x, y: b.y, w: b.width, h: b.height };
                    };
                    return {
                      loop: boxOf('loop'),
                      retry: boxOf('[retry]'),
                      alt: boxOf('alt'),
                      valid: boxOf('[valid]'),
                    };
                  } finally {
                    host.remove();
                  }
                }
                """,
                nested_rendered["svg"],
            )
            assert bbox_check["loop"] and bbox_check["alt"] and bbox_check["retry"] and bbox_check["valid"]
            assert bbox_check["alt"]["y"] >= bbox_check["loop"]["y"] + bbox_check["loop"]["h"], (
                f"R2 P2 #4: Nested alt header overlaps loop header: {bbox_check}"
            )
            assert bbox_check["valid"]["y"] >= bbox_check["retry"]["y"] + bbox_check["retry"]["h"], (
                f"R2 P2 #4: Nested [valid] overlaps [retry]: {bbox_check}"
            )

            # 6. Cross-org isolation over real HTTP (Bob in Org B gets 404 on Alice's project & diagram)
            bob_login_req = urllib.request.Request(
                f"{base_url}/api/core/auth/login",
                data=json.dumps({"username": "bob", "password": "alicepass"}).encode("utf-8"),
                headers={"content-type": "application/json"},
                method="POST",
            )
            with urllib.request.urlopen(bob_login_req) as bob_login_resp:
                bob_token_dgm = json.loads(bob_login_resp.read().decode("utf-8"))["token"]
            for foreign_path in [
                f"/api/plugins/diagrams/projects/{project_id}/diagrams",
                f"/api/plugins/diagrams/diagrams/{xss_dgm['id']}",
            ]:
                foreign_req = urllib.request.Request(
                    f"{base_url}{foreign_path}",
                    headers={"authorization": f"Bearer {bob_token_dgm}"},
                    method="GET",
                )
                try:
                    urllib.request.urlopen(foreign_req)
                    raise AssertionError(f"Expected 404 for Bob on {foreign_path}")
                except urllib.error.HTTPError as http_err:
                    assert http_err.code == 404, f"Expected 404 for Bob, got {http_err.code}"

            # 7. Inline Chat markdown.codeBlocks rendering (mermaid, mmd + semicolon syntax, and CommonMark container/fence safety)
            page.get_by_role("button", name="# alice-secret").click()
            page.get_by_test_id("diagrams-view").wait_for(state="detached", timeout=5000)
            alice_channels = api_req(base_url, f"/api/core/projects/{project_id}/channels", alice_token)
            alice_secret_ch = next(c for c in alice_channels if c["name"] == "alice-secret")
            api_req(
                base_url,
                f"/api/core/conversations/channel/{alice_secret_ch['id']}/messages",
                alice_token,
                method="POST",
                body={
                    "body": "Inline diagram check:\n```mermaid\nflowchart LR\n  Chat[Chat] --> Slot[CodeBlock Slot]\n```"
                },
            )
            api_req(
                base_url,
                f"/api/core/conversations/channel/{alice_secret_ch['id']}/messages",
                alice_token,
                method="POST",
                body={
                    "body": (
                        "MMD alias check:\r\n```mmd\r\ngraph TD; A-->B\r\n```\r\n"
                        "\t```d2\r\n\ta -> b\r\n\t```\r\n"
                        "- ~~~~md\r\n  ~~~d2\r\n  A -> B\r\n  ~~~\r\n  ~~~~\r\n"
                        "1. ~~~~md\r\n   ~~~d2\r\n   A -> B\r\n   ~~~\r\n   ~~~~\r\n"
                        "````markdown\r\n```d2\r\na -> b\r\n```"
                    )
                },
            )
            page.wait_for_function(
                """
                () => {
                  const imgs = Array.from(document.querySelectorAll('[data-testid="chat-diagram-mermaid-image"]'));
                  return imgs.length >= 2 && imgs.every((img) => img.src.startsWith('blob:') && img.complete && img.naturalWidth > 0);
                }
                """,
                timeout=8000,
            )
            assert page.locator('[data-testid="chat-diagram-block-d2"]').count() == 0, (
                "Tab-indented, list-contained, or unclosed outer fence D2 example was wrongly rendered as a diagram!"
            )
            print("[e2e] M3 Batch 5 PASSED: Diagrams plugin SQLite persistence across reload, XSS sandboxing, XML/onError fallback & recovery, nested sequence getBBox non-overlap, zoom/modal preview, consecutive/remount/switch/create-dirty/pagination-boundary/external-409/stale-GET races, concurrent-sort Load more, org isolation, and inline Chat markdown.codeBlocks (mermaid/mmd/CommonMark list+fence safety)")

            # M3 Batch 6: @agentx/plugin-mcp-bridge (Tool catalog, CLI setup commands, policy toggle + HTTP RPC enforcement, remount persistence, org isolation, and compiled single-binary `agentx mcp` stdio bridge)
            open_view(page, "MCP")
            page.get_by_test_id("mcp-bridge-view").wait_for(timeout=5000)
            for tool_name in ["get_post", "search_post", "get_attachment"]:
                page.get_by_test_id(f"mcp-tool-row-{tool_name}").wait_for(timeout=5000)
            page.get_by_test_id("mcp-external-disabled-badge").wait_for(timeout=5000)
            stdio_cmd_text = page.get_by_test_id("mcp-setup-stdio").inner_text()
            assert "agentx mcp" in stdio_cmd_text and project_id in stdio_cmd_text, (
                f"Unexpected MCP setup command: {stdio_cmd_text!r}"
            )
            assert "claude mcp add" in page.get_by_test_id("mcp-setup-claude").inner_text()
            assert "codex mcp add" in page.get_by_test_id("mcp-setup-codex").inner_text()

            # Disable `search_post` via UI -> verify UI status, HTTP RPC tools/list & tools/call enforcement
            page.get_by_test_id("mcp-tool-toggle-search_post").click()
            page.wait_for_function(
                "() => document.querySelector('[data-testid=\"mcp-tool-status-search_post\"]')?.textContent?.trim() === 'Disabled'",
                timeout=5000,
            )
            mcp_list_after_disable = api_req(
                base_url,
                f"/api/plugins/mcp-bridge/projects/{project_id}/rpc",
                alice_token,
                method="POST",
                body={"jsonrpc": "2.0", "id": 1, "method": "tools/list"},
            )
            listed_names = [t["name"] for t in mcp_list_after_disable["result"]["tools"]]
            assert "get_post" in listed_names and "get_attachment" in listed_names
            assert "search_post" not in listed_names, f"Disabled search_post still listed: {listed_names}"
            denied_call = api_req(
                base_url,
                f"/api/plugins/mcp-bridge/projects/{project_id}/rpc",
                alice_token,
                method="POST",
                body={
                    "jsonrpc": "2.0",
                    "id": 2,
                    "method": "tools/call",
                    "params": {"name": "search_post", "arguments": {"post_id": "thr_x", "query": "a"}},
                },
            )
            assert denied_call["error"]["code"] == -32602

            # Unmount and remount MCP view -> disabled policy persists in SQLite
            page.get_by_role("button", name="# alice-secret").click()
            page.get_by_test_id("mcp-bridge-view").wait_for(state="detached", timeout=5000)
            open_view(page, "MCP")
            page.get_by_test_id("mcp-bridge-view").wait_for(timeout=5000)
            page.wait_for_function(
                "() => document.querySelector('[data-testid=\"mcp-tool-status-search_post\"]')?.textContent?.trim() === 'Disabled'",
                timeout=5000,
            )

            # Re-enable `search_post`
            page.get_by_test_id("mcp-tool-toggle-search_post").click()
            page.wait_for_function(
                "() => document.querySelector('[data-testid=\"mcp-tool-status-search_post\"]')?.textContent?.trim() === 'Enabled'",
                timeout=5000,
            )

            # R2 P1 #1: Per-Agent MCP Policy toggle on real Kernel -> HTTP 200 + scoped tools/list enforcement
            agent_select = page.get_by_test_id("mcp-agent-select")
            agent_select.wait_for(timeout=5000)
            target_agent_id = page.evaluate(
                """
                () => {
                  const sel = document.querySelector('[data-testid="mcp-agent-select"]');
                  if (!sel) return "";
                  const opt = Array.from(sel.options).find((o) => o.value);
                  return opt ? opt.value : "";
                }
                """
            )
            assert target_agent_id, "Expected at least one agent option in mcp-agent-select"
            agent_select.select_option(target_agent_id)
            agent_toggle = page.get_by_test_id("mcp-agent-tool-toggle-search_post")
            agent_toggle.wait_for(timeout=5000)
            agent_toggle.click()
            page.wait_for_function(
                "() => (document.querySelector('[data-testid=\"mcp-agent-tool-toggle-search_post\"]')?.textContent || '').includes('blocked')",
                timeout=5000,
            )
            agent_scoped_list = api_req(
                base_url,
                f"/api/plugins/mcp-bridge/projects/{project_id}/rpc?agentId={target_agent_id}",
                alice_token,
                method="POST",
                body={"jsonrpc": "2.0", "id": 31, "method": "tools/list"},
            )
            agent_scoped_names = [t["name"] for t in agent_scoped_list["result"]["tools"]]
            assert "search_post" not in agent_scoped_names, (
                f"Agent-blocked search_post still listed: {agent_scoped_names}"
            )
            # Re-enable for agent
            agent_toggle.click()
            page.wait_for_function(
                "() => (document.querySelector('[data-testid=\"mcp-agent-tool-toggle-search_post\"]')?.textContent || '').includes('allowed')",
                timeout=5000,
            )

            # R1 P1 #3: Cross-mount consecutive policy toggle race -> BOTH search_post and get_post stay disabled!
            page.evaluate(
                """
                () => {
                  const origFetch = window.fetch.bind(window);
                  window.__mcpHoldFirstPatch = true;
                  window.__mcpReleasePatch = null;
                  window.__mcpPatchDoneCount = 0;
                  window.__restoreMcpFetch = () => { window.fetch = origFetch; };
                  window.fetch = async (input, init) => {
                    const url = typeof input === 'string' ? input : input.url;
                    const method = (init?.method || (typeof input !== 'string' ? input.method : 'GET') || 'GET').toUpperCase();
                    if (method === 'PATCH' && url.includes('/policy/tools')) {
                      if (window.__mcpHoldFirstPatch) {
                        window.__mcpHoldFirstPatch = false;
                        await new Promise((resolve) => { window.__mcpReleasePatch = resolve; });
                      }
                      const resp = await origFetch(input, init);
                      window.__mcpPatchDoneCount += 1;
                      return resp;
                    }
                    return origFetch(input, init);
                  };
                }
                """
            )
            page.get_by_test_id("mcp-tool-toggle-search_post").click()
            page.wait_for_function("() => window.__mcpReleasePatch !== null", timeout=5000)
            # Unmount MCP view while first PATCH is in flight, then remount
            page.get_by_role("button", name="# alice-secret").click()
            page.get_by_test_id("mcp-bridge-view").wait_for(state="detached", timeout=5000)
            open_view(page, "MCP")
            page.get_by_test_id("mcp-bridge-view").wait_for(timeout=5000)
            page.get_by_test_id("mcp-tool-toggle-get_post").wait_for(timeout=5000)
            # Release first PATCH -> remounted view MUST sync search_post to Disabled automatically!
            page.evaluate("() => window.__mcpReleasePatch()")
            page.wait_for_function("() => window.__mcpPatchDoneCount === 1", timeout=5000)
            page.wait_for_function(
                "() => document.querySelector('[data-testid=\"mcp-tool-status-search_post\"]')?.textContent?.trim() === 'Disabled'",
                timeout=5000,
            )
            # Now disable get_post -> BOTH search_post and get_post MUST be disabled!
            page.get_by_test_id("mcp-tool-toggle-get_post").click()
            page.wait_for_function("() => window.__mcpPatchDoneCount === 2", timeout=5000)
            page.wait_for_function(
                "() => document.querySelector('[data-testid=\"mcp-tool-status-get_post\"]')?.textContent?.trim() === 'Disabled'",
                timeout=5000,
            )
            page.evaluate("() => window.__restoreMcpFetch()")
            both_disabled_ov = api_req(
                base_url,
                f"/api/plugins/mcp-bridge/projects/{project_id}/overview",
                alice_token,
            )
            assert set(both_disabled_ov["projectPolicy"]["disabledTools"]) == {"get_post", "search_post"}, (
                f"Cross-mount toggle clobbered policy: {both_disabled_ov['projectPolicy']}"
            )
            rpc_both = api_req(
                base_url,
                f"/api/plugins/mcp-bridge/projects/{project_id}/rpc",
                alice_token,
                method="POST",
                body={"jsonrpc": "2.0", "id": 32, "method": "tools/list"},
            )
            rpc_both_names = [t["name"] for t in rpc_both["result"]["tools"]]
            assert "search_post" not in rpc_both_names and "get_post" not in rpc_both_names, (
                f"Cross-mount disabled tools leaked back into tools/list: {rpc_both_names}"
            )
            # Restore both tools for subsequent CLI check
            page.get_by_test_id("mcp-tool-toggle-search_post").click()
            page.wait_for_function(
                "() => document.querySelector('[data-testid=\"mcp-tool-status-search_post\"]')?.textContent?.trim() === 'Enabled'",
                timeout=5000,
            )
            page.get_by_test_id("mcp-tool-toggle-get_post").click()
            page.wait_for_function(
                "() => document.querySelector('[data-testid=\"mcp-tool-status-get_post\"]')?.textContent?.trim() === 'Enabled'",
                timeout=5000,
            )

            # Cross-org isolation: Bob gets 404 on Alice's MCP overview & RPC
            for foreign_mcp_path, method in [
                (f"/api/plugins/mcp-bridge/projects/{project_id}/overview", "GET"),
                (f"/api/plugins/mcp-bridge/projects/{project_id}/rpc", "POST"),
            ]:
                req_data = json.dumps({"jsonrpc": "2.0", "id": 1, "method": "ping"}).encode("utf-8") if method == "POST" else None
                req_headers = {"authorization": f"Bearer {bob_token_dgm}"}
                if req_data is not None:
                    req_headers["content-type"] = "application/json"
                foreign_req = urllib.request.Request(
                    f"{base_url}{foreign_mcp_path}",
                    data=req_data,
                    headers=req_headers,
                    method=method,
                )
                try:
                    urllib.request.urlopen(foreign_req)
                    raise AssertionError(f"Expected 404 for Bob on {foreign_mcp_path}")
                except urllib.error.HTTPError as http_err:
                    assert http_err.code == 404, f"Expected 404 for Bob on MCP, got {http_err.code}"

            # Compiled single-binary `dist/agentx mcp` stdio JSON-RPC 2.0 check
            stdio_input = (
                json.dumps({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": "2025-11-25"}})
                + "\n"
                + json.dumps({"jsonrpc": "2.0", "method": "notifications/initialized"})
                + "\n"
                + json.dumps({"jsonrpc": "2.0", "id": 2, "method": "tools/list"})
                + "\n"
            )
            mcp_cli_res = subprocess.run(
                [BINARY, "mcp", "--db", db_path, "--data-dir", tmp_dir, "--project", project_id],
                input=stdio_input,
                capture_output=True,
                text=True,
                timeout=15,
                cwd="/tmp",
            )
            assert mcp_cli_res.returncode == 0, f"agentx mcp failed: {mcp_cli_res.stderr}"
            mcp_lines = [ln for ln in mcp_cli_res.stdout.splitlines() if ln.strip()]
            assert len(mcp_lines) == 2, f"Expected 2 pure JSON-RPC responses on stdout, got: {mcp_lines!r}"
            cli_msgs = [json.loads(ln) for ln in mcp_lines]
            assert cli_msgs[0]["result"]["serverInfo"]["name"] == "agentx"
            cli_tool_names = [t["name"] for t in cli_msgs[1]["result"]["tools"]]
            assert {"get_post", "search_post", "get_attachment"}.issubset(set(cli_tool_names)), (
                f"Missing built-in MCP tools in compiled binary stdio output: {cli_tool_names}"
            )
            print("[e2e] M3 Batch 6 PASSED: MCP Bridge UI slot, tool catalog, CLI setup commands, policy toggle + HTTP RPC enforcement, remount persistence, org isolation, and compiled single-binary `agentx mcp` stdio JSON-RPC 2.0")

            # M3 Batch 8: Plugin Installer CLI + Kernel Plugin Management/Config API + Web Plugins Panel + External Web Module Loader
            # 1. Dynamically loaded external plugin UI slot (`nav.projectViews`) via `/api/plugins/e2e-ext-widget/web/entry.js`
            page.get_by_role("button", name="Ext Widget", exact=True).wait_for(timeout=8000)
            page.get_by_role("button", name="Ext Widget", exact=True).click()
            page.get_by_test_id("ext-widget-page").wait_for(timeout=5000)
            assert "External Widget Loaded" in page.get_by_test_id("ext-widget-page").inner_text()

            # 2. Open `# Settings` -> Plugins Management Panel + external `settings.sections` UI slot
            open_settings_view(page)
            page.get_by_test_id("plugins-settings-view").wait_for(timeout=5000)
            ext_card = page.get_by_test_id("plugin-card-e2e-ext-widget")
            ext_card.wait_for(timeout=5000)
            assert "local" in ext_card.inner_text() and "active" in ext_card.inner_text()
            page.get_by_test_id("settings-section-ext-widget-section").wait_for(timeout=5000)
            assert "External Settings Active" in page.get_by_test_id("ext-widget-settings-body").inner_text()

            # 3. Auto-generated configJsonSchema form -> save org-scoped config (including typed integer enum & explicit empty-string enum) -> persists across reload
            ext_card.get_by_role("button", name="Configure", exact=True).click()
            cfg_form = page.get_by_test_id("plugin-config-form-e2e-ext-widget")
            cfg_form.wait_for(timeout=5000)
            cfg_form.get_by_label("Greeting").fill("Hello Batch 8")
            cfg_form.get_by_label("Retries").fill("3")
            cfg_form.get_by_label("Rank").select_option("2")
            cfg_form.get_by_label("EmptyValue").select_option(index=2)
            assert cfg_form.get_by_label("EmptyValue").evaluate("el => el.selectedIndex") == 2
            cfg_form.get_by_label("Enable Feature").check()
            cfg_form.get_by_role("button", name="Save Config", exact=True).click()
            cfg_form.get_by_text("Configuration saved").wait_for(timeout=5000)
            assert "Hello Batch 8" in cfg_form.inner_text()
            assert '"rank":2' in cfg_form.inner_text()
            assert '"emptyValue":""' in cfg_form.inner_text()

            # 3b. R1 P2 #3: Scoped `@test/demo` plugin Disable / Enable / Configure works via Web UI
            scoped_card = page.get_by_test_id("plugin-card-@test/demo")
            scoped_card.wait_for(timeout=5000)
            scoped_card.get_by_role("button", name="Configure", exact=True).click()
            scoped_form = page.get_by_test_id("plugin-config-form-@test/demo")
            scoped_form.wait_for(timeout=5000)
            scoped_form.get_by_label("Greeting").fill("Scoped OK")
            scoped_form.get_by_role("button", name="Save Config", exact=True).click()
            scoped_form.get_by_text("Configuration saved").wait_for(timeout=5000)
            scoped_card.get_by_role("button", name="Disable", exact=True).click()
            page.wait_for_function(
                "() => (document.querySelector('[data-testid=\"plugin-card-@test/demo\"]')?.textContent || '').includes('stopped')",
                timeout=5000,
            )
            scoped_card.get_by_role("button", name="Enable", exact=True).click()
            page.wait_for_function(
                "() => (document.querySelector('[data-testid=\"plugin-card-@test/demo\"]')?.textContent || '').includes('active')",
                timeout=5000,
            )

            # 3c. R1 P1 #6 & P2 #4: Failed Global GET clears Org draft, disables Save, preserves Global DB, Retry recovers, and slow PUT during scope switch never locks Saving...
            api_req(
                base_url,
                "/api/core/plugins/e2e-ext-widget/config",
                alice_token,
                method="PUT",
                body={"scopeType": "global", "config": {"greeting": "GLOBAL_SAFE", "retries": 5}},
            )
            page.evaluate(
                """
                () => {
                  const origFetch = window.fetch.bind(window);
                  window.__cfgFailGlobalGet = true;
                  window.__cfgHoldPut = false;
                  window.__cfgPutRelease = null;
                  window.__restoreCfgFetch = () => { window.fetch = origFetch; };
                  window.fetch = async (input, init) => {
                    const url = typeof input === 'string' ? input : input.url;
                    const method = (init?.method || (typeof input !== 'string' ? input.method : 'GET') || 'GET').toUpperCase();
                    if (method === 'GET' && url.includes('/api/core/plugins/e2e-ext-widget/config') && url.includes('scopeType=global') && window.__cfgFailGlobalGet) {
                      window.__cfgFailGlobalGet = false;
                      return new Response(JSON.stringify({ error: 'simulated 503' }), { status: 503, headers: { 'content-type': 'application/json' } });
                    }
                    if (method === 'PUT' && url.includes('/api/core/plugins/e2e-ext-widget/config') && window.__cfgHoldPut) {
                      window.__cfgHoldPut = false;
                      await new Promise((resolve) => { window.__cfgPutRelease = resolve; });
                    }
                    return origFetch(input, init);
                  };
                }
                """
            )
            ext_card.get_by_role("button", name="Configure", exact=True).click()
            cfg_form = page.get_by_test_id("plugin-config-form-e2e-ext-widget")
            cfg_form.wait_for(timeout=5000)
            page.wait_for_function(
                "() => document.querySelector('[data-testid=\"plugin-config-form-e2e-ext-widget\"] input[aria-label=\"Greeting\"]')?.value === 'Hello Batch 8'",
                timeout=5000,
            )
            cfg_form.get_by_label("Config scope for e2e-ext-widget").select_option("global")
            cfg_form.get_by_role("alert").wait_for(timeout=5000)
            assert cfg_form.get_by_label("Greeting").input_value() == "", "Org draft leaked after failed Global GET!"
            assert cfg_form.get_by_role("button", name="Save Config", exact=True).is_disabled(), "Save Config stayed enabled after failed GET!"
            # Retry recovers Global config cleanly
            cfg_form.get_by_role("button", name="Retry", exact=True).click()
            page.wait_for_function(
                "() => document.querySelector('[data-testid=\"plugin-config-form-e2e-ext-widget\"] input[aria-label=\"Greeting\"]')?.value === 'GLOBAL_SAFE'",
                timeout=5000,
            )
            # Verify Global DB was untouched
            global_cfg_check = api_req(base_url, "/api/core/plugins/e2e-ext-widget/config?scopeType=global", alice_token)["config"]
            assert global_cfg_check == {"greeting": "GLOBAL_SAFE", "retries": 5}, f"Global config corrupted: {global_cfg_check}"

            # R2 P2 #4: Editing while PUT is in flight preserves newer edit after old PUT settles
            cfg_form.get_by_label("Config scope for e2e-ext-widget").select_option("org")
            page.wait_for_function(
                "() => document.querySelector('[data-testid=\"plugin-config-form-e2e-ext-widget\"] input[aria-label=\"Greeting\"]')?.value === 'Hello Batch 8'",
                timeout=5000,
            )
            page.evaluate("() => { window.__cfgHoldPut = true; window.__cfgPutRelease = null; }")
            cfg_form.get_by_role("button", name="Save Config", exact=True).click()
            page.wait_for_function("() => window.__cfgPutRelease !== null", timeout=5000)
            cfg_form.get_by_label("Greeting").fill("SECOND_IN_FLIGHT")
            page.evaluate("() => { window.__cfgPutRelease(); }")
            page.wait_for_timeout(150)
            assert cfg_form.get_by_label("Greeting").input_value() == "SECOND_IN_FLIGHT", (
                "Stale PUT response clobbered edit made during save!"
            )

            # Slow PUT on Org, switch to Global mid-PUT, release PUT -> Save Config MUST NOT stay stuck on Saving...
            cfg_form.get_by_label("Greeting").fill("Hello Batch 8")
            page.evaluate("() => { window.__cfgHoldPut = true; window.__cfgPutRelease = null; }")
            cfg_form.get_by_role("button", name="Save Config", exact=True).click()
            page.wait_for_function("() => window.__cfgPutRelease !== null", timeout=5000)
            cfg_form.get_by_label("Config scope for e2e-ext-widget").select_option("global")
            page.wait_for_function(
                "() => document.querySelector('[data-testid=\"plugin-config-form-e2e-ext-widget\"] input[aria-label=\"Greeting\"]')?.value === 'GLOBAL_SAFE'",
                timeout=5000,
            )
            page.evaluate("() => { window.__cfgPutRelease(); window.__restoreCfgFetch(); }")
            page.wait_for_timeout(150)
            save_btn = cfg_form.get_by_role("button", name="Save Config", exact=True)
            assert save_btn.is_visible() and save_btn.is_enabled(), "Save Config button stayed stuck on Saving...!"

            # R3 P1 #6 & R4 P1 #2: Delayed Org PUT #1 -> switch to Global -> save Global independently -> switch back to Org
            # -> Org GET waits for PUT #1 before becoming editable -> restores FIRST_DELAYED -> editing ONLY retries=2 preserves FIRST_DELAYED in DB!
            # Also covers Close & reopen form while PUT is in flight editing a different field.
            held_org_puts = []
            captured_org_id = ""

            def hold_org_put(route):
                nonlocal captured_org_id
                if route.request.method == "PUT":
                    body = json.loads(route.request.post_data or "{}")
                    if body.get("scopeType") == "org":
                        captured_org_id = body.get("scopeId", "")
                        held_org_puts.append(route)
                        return
                route.continue_()

            page.route("**/api/core/plugins/e2e-ext-widget/config*", hold_org_put)
            try:
                cfg_form.get_by_label("Config scope for e2e-ext-widget").select_option("org")
                page.wait_for_function(
                    "() => document.querySelector('[data-testid=\"plugin-config-form-e2e-ext-widget\"] input[aria-label=\"Greeting\"]')?.value === 'Hello Batch 8'",
                    timeout=5000,
                )
                cfg_form.get_by_label("Greeting").fill("FIRST_DELAYED")
                cfg_form.get_by_label("Retries").fill("1")
                cfg_form.get_by_role("button", name="Save Config", exact=True).click()
                page.wait_for_timeout(150)
                assert len(held_org_puts) == 1, f"Expected 1 held Org PUT, got {len(held_org_puts)}"

                # Independent Global save succeeds immediately while Org PUT #1 is still held
                cfg_form.get_by_label("Config scope for e2e-ext-widget").select_option("global")
                page.wait_for_function(
                    "() => document.querySelector('[data-testid=\"plugin-config-form-e2e-ext-widget\"] input[aria-label=\"Greeting\"]')?.value === 'GLOBAL_SAFE'",
                    timeout=5000,
                )
                cfg_form.get_by_label("Greeting").fill("GLOBAL_CONCURRENT")
                cfg_form.get_by_role("button", name="Save Config", exact=True).click()
                cfg_form.get_by_text("Configuration saved").wait_for(timeout=5000)
                assert api_req(base_url, "/api/core/plugins/e2e-ext-widget/config?scopeType=global", alice_token)["config"]["greeting"] == "GLOBAL_CONCURRENT"

                # Return to Org while PUT #1 is still pending -> MUST wait for PUT #1 instead of loading stale fields
                cfg_form.get_by_label("Config scope for e2e-ext-widget").select_option("org")
                page.wait_for_timeout(150)
                assert cfg_form.get_by_role("button", name="Save Config", exact=True).is_disabled(), (
                    "Org form became editable with stale pre-write config while PUT #1 was still in flight!"
                )

                # Release PUT #1 -> Org GET runs after PUT #1 and restores FIRST_DELAYED / 1
                held_org_puts.pop(0).continue_()
                page.wait_for_function(
                    "() => document.querySelector('[data-testid=\"plugin-config-form-e2e-ext-widget\"] input[aria-label=\"Greeting\"]')?.value === 'FIRST_DELAYED'",
                    timeout=5000,
                )
                assert cfg_form.get_by_label("Retries").input_value() == "1"

                # Edit ONLY Retries -> 2 (do NOT touch Greeting) -> Save -> DB MUST preserve greeting='FIRST_DELAYED' AND retries=2
                cfg_form.get_by_label("Retries").fill("2")
                cfg_form.get_by_role("button", name="Save Config", exact=True).click()
                deadline_put2 = time.time() + 5
                while len(held_org_puts) == 0 and time.time() < deadline_put2:
                    page.wait_for_timeout(50)
                assert len(held_org_puts) == 1
                held_org_puts.pop(0).continue_()
                cfg_form.get_by_text("Configuration saved").wait_for(timeout=5000)
                org_db_cfg = api_req(
                    base_url,
                    f"/api/core/plugins/e2e-ext-widget/config?scopeType=org&scopeId={captured_org_id}",
                    alice_token,
                )["config"]
                assert org_db_cfg["greeting"] == "FIRST_DELAYED" and org_db_cfg["retries"] == 2, (
                    f"Multi-field update lost saved greeting across scope switch: {org_db_cfg}"
                )

                # Close & reopen form while PUT is in flight -> edit ONLY Retries=3 -> MUST preserve greeting='REMOUNT_FIRST'
                cfg_form.get_by_label("Greeting").fill("REMOUNT_FIRST")
                cfg_form.get_by_role("button", name="Save Config", exact=True).click()
                page.wait_for_timeout(150)
                assert len(held_org_puts) == 1
                cfg_form.get_by_role("button", name="Close", exact=True).click()
                ext_card.get_by_role("button", name="Configure", exact=True).click()
                cfg_form = page.get_by_test_id("plugin-config-form-e2e-ext-widget")
                cfg_form.wait_for(timeout=5000)
                page.wait_for_timeout(150)
                assert cfg_form.get_by_role("button", name="Save Config", exact=True).is_disabled(), (
                    "Reopened form became editable with stale pre-write config!"
                )
                held_org_puts.pop(0).continue_()
                page.wait_for_function(
                    "() => document.querySelector('[data-testid=\"plugin-config-form-e2e-ext-widget\"] input[aria-label=\"Greeting\"]')?.value === 'REMOUNT_FIRST'",
                    timeout=5000,
                )
                cfg_form.get_by_label("Retries").fill("3")
                cfg_form.get_by_role("button", name="Save Config", exact=True).click()
                deadline_put3 = time.time() + 5
                while len(held_org_puts) == 0 and time.time() < deadline_put3:
                    page.wait_for_timeout(50)
                assert len(held_org_puts) == 1
                held_org_puts.pop(0).continue_()
                cfg_form.get_by_text("Configuration saved").wait_for(timeout=5000)
                org_db_cfg2 = api_req(
                    base_url,
                    f"/api/core/plugins/e2e-ext-widget/config?scopeType=org&scopeId={captured_org_id}",
                    alice_token,
                )["config"]
                assert org_db_cfg2["greeting"] == "REMOUNT_FIRST" and org_db_cfg2["retries"] == 3, (
                    f"Multi-field update lost saved greeting across Close/reopen: {org_db_cfg2}"
                )
            finally:
                page.unroute("**/api/core/plugins/e2e-ext-widget/config*", hold_org_put)

            # Restore Org greeting to "Hello Batch 8" for reload assertion below
            cfg_form.get_by_label("Greeting").fill("Hello Batch 8")
            cfg_form.get_by_role("button", name="Save Config", exact=True).click()
            cfg_form.get_by_text("Configuration saved").wait_for(timeout=5000)

            page.reload(wait_until="networkidle")
            open_settings_view(page)
            page.get_by_test_id("plugin-card-e2e-ext-widget").wait_for(timeout=5000)
            page.get_by_test_id("plugin-card-e2e-ext-widget").get_by_role("button", name="Configure", exact=True).click()
            cfg_form_reloaded = page.get_by_test_id("plugin-config-form-e2e-ext-widget")
            cfg_form_reloaded.wait_for(timeout=5000)
            page.wait_for_function(
                "() => document.querySelector('[data-testid=\"plugin-config-form-e2e-ext-widget\"] input[aria-label=\"Greeting\"]')?.value === 'Hello Batch 8'",
                timeout=5000,
            )

            # 4. R1 P2 #5: Same-version web/entry.js edit + Reload mounts fresh Widget V2, then Disable revokes deferred async registration
            installed_entry = os.path.join(tmp_dir, "plugins", "e2e-ext-widget", "web", "entry.js")
            with open(installed_entry, "r", encoding="utf-8") as f:
                orig_entry_code = f.read()
            with open(installed_entry, "w", encoding="utf-8") as f:
                f.write(orig_entry_code.replace('"Ext Widget"', '"Widget V2"'))
            mounts_before = page.evaluate("() => window.__extMounts")
            ext_card_live = page.get_by_test_id("plugin-card-e2e-ext-widget")
            ext_card_live.get_by_role("button", name="Reload", exact=True).click()
            page.get_by_role("button", name="Widget V2", exact=True).wait_for(timeout=8000)
            assert page.evaluate("() => window.__extMounts") == mounts_before + 1
            assert page.get_by_role("button", name="Ext Widget", exact=True).count() == 0

            ext_card_live.get_by_role("button", name="Disable", exact=True).click()
            page.wait_for_function(
                "() => (document.querySelector('[data-testid=\"plugin-card-e2e-ext-widget\"]')?.textContent || '').includes('stopped')",
                timeout=5000,
            )
            page.get_by_role("button", name="Widget V2", exact=True).wait_for(state="detached", timeout=5000)
            page.get_by_test_id("settings-section-ext-widget-section").wait_for(state="detached", timeout=5000)
            # Fire deferred async task AND direct stashed host call AFTER disable -> MUST NOT register slots!
            page.evaluate(
                """
                () => {
                  window.__extFinishLateTask?.();
                  window.__extLastHost?.registerSlot('settings.sections', { id: 'late-direct', label: 'Late', component: () => null });
                }
                """
            )
            page.wait_for_timeout(150)
            assert page.get_by_role("button", name="Deferred Late", exact=True).count() == 0
            assert page.get_by_test_id("settings-section-late-direct").count() == 0

            # 5. R1 P2 #6: WS disconnect -> API enable during outage -> WS reconnect automatically syncs plugin & remounts Widget V2
            ws_count_before = page.evaluate("() => window.__testSockets.length")
            page.evaluate("() => window.__testSockets.at(-1).close()")
            page.wait_for_timeout(40)
            api_req(base_url, "/api/core/plugins/e2e-ext-widget/enable", alice_token, method="POST")
            page.wait_for_function(
                f"() => window.__testSockets.length > {ws_count_before} && window.__testSockets.at(-1).readyState === 1",
                timeout=8000,
            )
            page.get_by_role("button", name="Widget V2", exact=True).wait_for(timeout=8000)
            page.get_by_test_id("settings-section-ext-widget-section").wait_for(timeout=8000)

            # 5a. R3 P2 #3: Online client stays WS-OPEN while out-of-band HTTP disable/enable runs with slow active listener -> Widget V2 automatically syncs without page reload
            api_req(base_url, "/api/core/plugins/e2e-ext-widget/disable", alice_token, method="POST")
            page.get_by_role("button", name="Widget V2", exact=True).wait_for(state="detached", timeout=5000)
            api_req(base_url, "/api/core/plugins/e2e-ext-widget/enable", alice_token, method="POST")
            page.get_by_role("button", name="Widget V2", exact=True).wait_for(timeout=8000)
            assert page.evaluate("() => window.__testSockets.at(-1).readyState === 1"), "WS disconnected unexpectedly!"

            # 5b. R1 P2 #6: Disabling built-in Roadmap hides its nav immediately AND across page reload, then Enable restores it
            roadmap_card = page.get_by_test_id("plugin-card-roadmap")
            roadmap_card.get_by_role("button", name="Disable", exact=True).click()
            page.locator("aside").get_by_role("button", name="Roadmap", exact=True).wait_for(state="detached", timeout=5000)
            page.reload(wait_until="networkidle")
            page.get_by_role("button", name="Sign Out").wait_for(timeout=5000)
            assert page.get_by_role("button", name="Roadmap", exact=True).count() == 0, "Disabled built-in Roadmap reappeared after reload!"
            open_settings_view(page)
            page.get_by_test_id("plugin-card-roadmap").get_by_role("button", name="Enable", exact=True).click()
            page.locator("aside").get_by_role("button", name="Roadmap", exact=True).wait_for(timeout=5000)

            # 6. Secondary-org owner Bob receives 403 on instance-wide plugin disable
            bob_disable_req = urllib.request.Request(
                f"{base_url}/api/core/plugins/e2e-ext-widget/disable",
                data=b"",
                headers={"authorization": f"Bearer {bob_token_dgm}"},
                method="POST",
            )
            try:
                urllib.request.urlopen(bob_disable_req)
                raise AssertionError("Expected 403 for secondary-org owner Bob disabling global plugin")
            except urllib.error.HTTPError as http_err:
                assert http_err.code == 403, f"Expected 403 for Bob plugin disable, got {http_err.code}"

            print("[e2e] M3 Batch 8 PASSED: CLI `agentx plugin install`, external ESM web/entry.js dynamic slot loading & live disable/enable teardown, auto configJsonSchema persistence across reload, and primary-org RBAC")

            browser.close()

        assert not page_errors, f"Page errors: {page_errors}"
        assert not console_errors, f"Console errors: {console_errors}"
        print("[e2e] ALL ROUND-2 SINGLE-BINARY CHROMIUM E2E CHECKS PASSED (0 console/page errors)!")
    finally:
        proc.send_signal(signal.SIGTERM)
        try:
            code = proc.wait(timeout=5)
            print(f"[e2e] single binary exited cleanly with code {code}")
            assert code == 0, f"Single binary exited with unexpected code {code}"
        except subprocess.TimeoutExpired:
            proc.kill()
            raise RuntimeError("Single binary did not exit cleanly on SIGTERM")

    verify_migrate_v1_e2e()


def verify_migrate_v1_e2e() -> None:
    """M3 Batch 9 E2E: full compiled `agentx migrate-v1` (20 v1 migrations + 4 plugins + attachments) -> compiled `agentx start` -> Chromium login & UI + `agentx mcp` get_attachment."""
    import base64
    import shutil

    repo_root = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
    migrations_dir = os.path.join(repo_root, "legacy", "internal", "store", "sqlite", "migrations")
    tmp_dir = tempfile.mkdtemp(prefix="agentx-v2-b9-e2e-")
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

    proc = None
    try:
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

        # 4) Boot compiled single binary on migrated DB and verify in real Chromium browser
        port = find_free_port()
        base_url = f"http://127.0.0.1:{port}"
        proc = subprocess.Popen(
            [BINARY, "start", "--host", "127.0.0.1", "--port", str(port), "--data-dir", v2_data_dir],
            cwd=tmp_dir,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
        )
        deadline = time.time() + 15
        while time.time() < deadline:
            try:
                with urllib.request.urlopen(f"{base_url}/api/core/auth/status", timeout=1) as resp:
                    status_json = json.loads(resp.read().decode("utf-8"))
                    assert status_json["needsSetup"] is False, "Migrated DB unexpectedly requested setup!"
                    break
            except Exception:
                time.sleep(0.15)
        else:
            raise RuntimeError("Migrated AgentX server did not start within 15s")

        page_errors = []
        console_errors = []
        with sync_playwright() as p:
            browser = p.chromium.launch()
            page = browser.new_page()
            page.on("pageerror", lambda err: page_errors.append(str(err)))
            page.on("console", lambda msg: console_errors.append(msg.text) if msg.type == "error" else None)

            page.goto(base_url, wait_until="networkidle")
            page.get_by_text("AgentX v2 Sign In").wait_for(timeout=8000)
            page.locator('input[name="username"]').fill("v1admin")
            page.locator('input[name="password"]').fill("MigratePass123!")
            page.get_by_role("button", name="Sign In").click()
            page.get_by_role("button", name="Sign Out").wait_for(timeout=8000)

            # Verify migrated forum channel, thread, and messages
            page.get_by_role("button", name="Forum: rfc-forum").click()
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
            page.get_by_text("Claude").first.wait_for(timeout=5000)

            # Verify Notifications (migrated webhook disabled on Channels tab, secret never rendered)
            open_view(page, "Notifications")
            page.get_by_test_id("notifications-tab-channels").wait_for(timeout=5000)
            page.get_by_test_id("notifications-tab-channels").click()
            page.get_by_text("Migrated Webhook").wait_for(timeout=5000)
            page.get_by_text("https://hooks.example.com/v1").wait_for(timeout=5000)
            assert "wh_secret_e2e" not in page.content(), "Webhook secret leaked to browser DOM!"

            browser.close()

        assert not page_errors, f"Migrate-v1 E2E page errors: {page_errors}"
        assert not console_errors, f"Migrate-v1 E2E console errors: {console_errors}"
        print("[e2e] M3 Batch 9 PASSED: single-binary `agentx migrate-v1` (20 v1 migrations + 4 plugins + attachments) -> `agentx mcp` get_attachment + Chromium login, thread, Roadmap, Schedules, Metrics, Notifications")
    finally:
        if proc is not None:
            proc.send_signal(signal.SIGTERM)
            try:
                code = proc.wait(timeout=5)
                assert code == 0, f"Migrated single binary exited with unexpected code {code}"
            except subprocess.TimeoutExpired:
                proc.kill()
                raise RuntimeError("Migrated single binary did not exit cleanly on SIGTERM")
        shutil.rmtree(tmp_dir, ignore_errors=True)


if __name__ == "__main__":
    main()
