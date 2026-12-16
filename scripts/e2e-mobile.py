#!/usr/bin/env python3
"""
Comprehensive Mobile End-to-End Chromium Playwright test suite against the compiled single binary (`dist/agentx`).

Covers:
  1. Mobile viewport meta (`viewport-fit=cover`) + Initial Setup on 390x844 mobile viewport.
  2. Mobile chat messaging, long scrollable history keeping composer pinned, and raw markdown copy.
  3. Wide markdown stress (long inline code, scrollable fenced code block, wide table) with zero page overflow.
  4. Mobile navigation drawer with dense/long project & channel names, light/dark toggle, Project settings, and Create channel.
  5. Forum channel post list (no Radix ScrollArea horizontal blowout) + Forum thread secondary bar & uncrowded header.
  6. Mobile full-screen sheets (Members, Agent Config, Account Settings) with zero overflow.
  7. Mobile Workspace Files overlay (tree -> Monaco edit/save -> collapsed header -> back to tree -> close)
     AND direct chat file-link navigation jumping straight into the mobile editor at line:col.
  8. Mobile Terminal dock sheet (no duplicate close buttons, real shell command, mobile touch-key bar).
  9. Mobile plugin views (Metrics, Tasks, Roadmap, Diagrams) with zero overflow.
 10. Narrow Android viewport (360x740) overflow verification across chat, forum thread, and nav drawer.
 11. Live Desktop (1280x800) <-> Mobile (390x844) browser mode switching with zero errors.
"""

import json
import os
import re
import shutil
import signal
import socket
import sqlite3
import subprocess
import tempfile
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
        raw = resp.read().decode("utf-8")
        return json.loads(raw) if raw else None


def expect_no_horizontal_overflow(page, label: str) -> None:
    metrics = page.evaluate(
        """() => ({
          body: document.body.scrollWidth,
          doc: document.documentElement.scrollWidth,
          viewport: document.documentElement.clientWidth,
        })"""
    )
    assert max(metrics["body"], metrics["doc"]) <= metrics["viewport"] + 1, (
        f"[{label}] Horizontal overflow detected: {metrics}"
    )


def expect_all_visible_buttons_in_viewport(page, container_selector: str, label: str) -> None:
    offenders = page.evaluate(
        """(sel) => {
          const root = document.querySelector(sel);
          if (!root) return [{ error: `Missing container: ${sel}` }];
          const vw = document.documentElement.clientWidth;
          const out = [];
          for (const btn of root.querySelectorAll('button')) {
            const style = getComputedStyle(btn);
            if (style.display === 'none' || style.visibility === 'hidden') continue;
            const r = btn.getBoundingClientRect();
            if (r.width === 0 || r.height === 0) continue;
            if (r.left < -1 || r.right > vw + 1) {
              out.push({
                label: btn.getAttribute('aria-label') || btn.textContent?.trim() || '',
                left: Math.round(r.left),
                right: Math.round(r.right),
                vw,
              });
            }
          }
          return out;
        }""",
        container_selector,
    )
    assert offenders == [], f"[{label}] Buttons overflow viewport in {container_selector}: {offenders}"


def expect_in_viewport(locator, label: str) -> None:
    box = locator.bounding_box()
    assert box is not None, f"[{label}] Element has no bounding box"
    vp = locator.page.viewport_size
    assert vp is not None
    assert box["x"] >= -1 and box["y"] >= -1, f"[{label}] Element starts outside viewport: {box}"
    assert box["x"] + box["width"] <= vp["width"] + 1, f"[{label}] Element overflows right edge: {box} vs {vp}"
    assert box["y"] + box["height"] <= vp["height"] + 1, f"[{label}] Element overflows bottom edge: {box} vs {vp}"


def open_mobile_nav(page):
    page.get_by_role("button", name="Navigation").click()
    nav = page.get_by_test_id("mobile-nav-drawer")
    nav.wait_for(timeout=5000)
    return nav


def ws_monaco_wait(page, scope_selector: str = '[data-testid="workspace-files-view"]') -> None:
    page.locator(f"{scope_selector} .monaco-editor .view-lines").wait_for(timeout=10000)
    page.wait_for_timeout(120)


def ws_monaco_text(page, scope_selector: str = '[data-testid="workspace-files-view"]') -> str:
    return page.evaluate(
        """(sel) => {
          const lines = Array.from(document.querySelectorAll(`${sel} .monaco-editor .view-line`));
          lines.sort((a, b) => (parseFloat(a.style.top || '0') || 0) - (parseFloat(b.style.top || '0') || 0));
          return lines.map((el) => (el.textContent || '').replace(/\\u00a0/g, ' ')).join('\\n');
        }""",
        scope_selector,
    )


def ws_monaco_fill(page, text: str, scope_selector: str = '[data-testid="workspace-files-view"]') -> None:
    view_lines = page.locator(f"{scope_selector} .monaco-editor .view-lines")
    view_lines.wait_for(timeout=10000)
    view_lines.click()
    page.keyboard.press("Control+a")
    page.keyboard.press("Backspace")
    if text:
        page.keyboard.insert_text(text)
    page.wait_for_timeout(100)


def term_text(page, scope_selector: str = '[data-testid="terminal-output"]') -> str:
    return page.evaluate(
        """(sel) => {
          const root = document.querySelector(sel);
          if (!root) return '';
          const rows = root.querySelectorAll('.xterm-rows > div');
          if (rows.length > 0) {
            return Array.from(rows).map((r) => r.textContent || '').join('\\n');
          }
          const acc = root.querySelector('.xterm-accessibility-tree');
          if (acc) return acc.textContent || '';
          return root.textContent || '';
        }""",
        scope_selector,
    )


def wait_until(predicate, timeout_s: float = 10.0, interval_s: float = 0.1, desc: str = "condition"):
    deadline = time.time() + timeout_s
    last_val = None
    while time.time() < deadline:
        last_val = predicate()
        if last_val:
            return last_val
        time.sleep(interval_s)
    raise AssertionError(f"Timed out waiting for {desc} (last={last_val!r})")


def main() -> None:
    if not os.path.exists(BINARY):
        raise RuntimeError(f"Compiled binary not found at {BINARY}. Run `bun run build:web && bun run build:bin` first.")

    port = find_free_port()
    tmp_dir = tempfile.mkdtemp(prefix="agentx-v2-mobile-e2e-")
    ws_dir = os.path.join(tmp_dir, "mobile-ws")
    os.makedirs(os.path.join(ws_dir, "docs"), exist_ok=True)
    with open(os.path.join(ws_dir, "docs", "mobile.md"), "w", encoding="utf-8") as f:
        f.write("mobile project file\n")
    with open(os.path.join(ws_dir, "docs", "mobile-link.ts"), "w", encoding="utf-8") as f:
        f.write("mobile line one\nmobile line two\nlet selectedColumn = 5;\nmobile line four\n")

    db_path = os.path.join(tmp_dir, "agentx.db")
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
        deadline = time.time() + 12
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
            browser = p.chromium.launch(
                headless=True,
                env={
                    **os.environ,
                    "HOME": "/tmp",
                    "XDG_CONFIG_HOME": "/tmp",
                    "XDG_CACHE_HOME": "/tmp",
                },
            )
            context = browser.new_context(
                viewport={"width": 390, "height": 844},
                is_mobile=True,
                has_touch=True,
            )
            context.grant_permissions(["clipboard-read", "clipboard-write"], origin=base_url)

            def offline_route(route):
                parsed = urllib.parse.urlparse(route.request.url)
                if parsed.scheme in ("data", "blob") or parsed.hostname in ("127.0.0.1", "localhost", "::1"):
                    route.continue_()
                else:
                    route.abort()

            context.route("**/*", offline_route)
            page = context.new_page()
            page.on("pageerror", lambda err: page_errors.append(str(err)))
            page.on(
                "console",
                lambda msg: console_errors.append(msg.text) if msg.type == "error" else None,
            )

            # 1. Viewport meta & Initial Setup on mobile (390x844)
            resp = page.goto(base_url, wait_until="networkidle")
            assert resp is not None and resp.status == 200
            viewport_meta = page.evaluate(
                """() => document.querySelector('meta[name="viewport"]')?.getAttribute('content') || ''"""
            )
            assert "viewport-fit=cover" in viewport_meta, f"Missing viewport-fit=cover: {viewport_meta}"

            page.get_by_text("AgentX v2 Initial Setup").wait_for(timeout=5000)
            expect_no_horizontal_overflow(page, "initial-setup")
            page.locator('input[name="setupToken"]').fill(setup_token)
            page.locator('input[name="orgName"]').fill("Mobile Org")
            page.locator('input[name="displayName"]').fill("Mobile Admin")
            page.locator('input[name="username"]').fill("admin")
            page.locator('input[name="password"]').fill("mobilepass123")
            page.get_by_role("button", name="Create Admin & Start").click()

            page.get_by_test_id("mobile-shell").wait_for(timeout=8000)
            assert page.get_by_test_id("desktop-shell").count() == 0
            expect_no_horizontal_overflow(page, "post-setup-empty")

            token = page.evaluate("() => localStorage.getItem('agentx_v2_token')")
            assert token

            # Seed workspace, primary project (with long name!), dense extra projects/channels, fake agent, forum + text channels
            orgs = api_req(base_url, "/api/core/orgs", token)
            org_id = orgs[0]["id"]
            ws = api_req(
                base_url,
                f"/api/core/orgs/{org_id}/workspaces",
                token,
                method="POST",
                body={"name": "Mobile Repo", "path": ws_dir},
            )
            long_project_name = "Mobile-Primary-Project-With-A-Very-Long-Title-For-Overflow-Check"
            prj = api_req(
                base_url,
                f"/api/core/orgs/{org_id}/projects",
                token,
                method="POST",
                body={"name": long_project_name, "workspaceId": ws["id"]},
            )
            agent = api_req(
                base_url,
                f"/api/core/orgs/{org_id}/agents",
                token,
                method="POST",
                body={
                    "name": "Fake Agent",
                    "handle": "fake",
                    "kind": "fake",
                    "configWorkspaceId": ws["id"],
                    "defaultWorkspaceId": ws["id"],
                },
            )
            text_ch = api_req(
                base_url,
                f"/api/core/projects/{prj['id']}/channels",
                token,
                method="POST",
                body={"name": "general-mobile-very-long-channel-name-check", "type": "text"},
            )
            forum_ch = api_req(
                base_url,
                f"/api/core/projects/{prj['id']}/channels",
                token,
                method="POST",
                body={"name": "forum-ideas", "type": "forum"},
            )
            api_req(
                base_url,
                f"/api/core/channels/{text_ch['id']}/members",
                token,
                method="PUT",
                body={"members": [{"agentId": agent["id"]}]},
            )
            api_req(
                base_url,
                f"/api/core/channels/{forum_ch['id']}/members",
                token,
                method="PUT",
                body={"members": [{"agentId": agent["id"]}]},
            )
            # Dense extra projects & channels so the mobile drawer definitely scrolls vertically
            for i in range(6):
                api_req(
                    base_url,
                    f"/api/core/orgs/{org_id}/projects",
                    token,
                    method="POST",
                    body={"name": f"Dense-Project-{i+1}-With-Long-Label-Overflow-Test", "workspaceId": ws["id"]},
                )
            for i in range(8):
                api_req(
                    base_url,
                    f"/api/core/projects/{prj['id']}/channels",
                    token,
                    method="POST",
                    body={"name": f"dense-ch-{i+1}-long-name-overflow-verification", "type": "text"},
                )

            # Reload so mobile shell picks up seeded project + text channel cleanly
            page.reload(wait_until="networkidle")
            page.get_by_test_id("mobile-shell").wait_for(timeout=8000)
            composer = page.get_by_role("textbox", name="Message")
            composer.wait_for(timeout=8000)
            expect_no_horizontal_overflow(page, "mobile-chat-loaded")
            expect_all_visible_buttons_in_viewport(page, '[data-testid="mobile-shell"] > header', "mobile-chat-header")
            print("PASS [1/12]: Mobile setup & initial chat render (390x844)")

            # 2. Messaging, long scrollable message keeping composer pinned, and raw markdown copy
            ping_text = "mobile ping hello **raw markdown**"
            composer.fill(ping_text)
            page.get_by_role("button", name="Send").click()
            messages_pane = page.get_by_label("Messages")
            messages_pane.get_by_text("mobile ping hello", exact=False).first.wait_for(timeout=8000)
            messages_pane.get_by_text("Fake Agent", exact=False).first.wait_for(timeout=10000)
            wait_until(lambda: composer.input_value() == "", timeout_s=5.0, desc="composer cleared")

            # Wait for the saved answer, then verify its automatic trigger is not a quote.
            messages_pane.get_by_role("button", name="Retry", exact=True).wait_for(timeout=10000)
            assert messages_pane.get_by_role("button", name="Open referenced message").count() == 0

            # Copy raw markdown from the user message
            user_row = messages_pane.locator("[data-message-id]").filter(has_text="mobile ping hello").first
            user_row.get_by_role("button", name="Copy message").click()
            user_row.get_by_role("button", name="Message copied").wait_for(timeout=4000)
            copied = page.evaluate("() => navigator.clipboard.readText()")
            assert copied == ping_text, f"Copied markdown mismatch: {copied!r}"

            # Send a 65-line message so message pane overflows vertically while composer stays pinned
            long_msg = "\n".join([f"mobile-scroll-line-{i:02d} " + ("content " * 6) for i in range(1, 66)])
            composer.fill(long_msg)
            page.get_by_role("button", name="Send").click()
            messages_pane.get_by_text("mobile-scroll-line-65", exact=False).first.wait_for(timeout=10000)
            expect_in_viewport(composer, "composer-after-long-msg")
            scroll_container = page.get_by_test_id("chat-scroll-container")
            wait_until(
                lambda: scroll_container.evaluate("el => el.scrollHeight > el.clientHeight"),
                timeout_s=5.0,
                desc="chat scroll container scrollable",
            )
            scroll_container.evaluate("el => { el.scrollTop = 0; }")
            assert scroll_container.evaluate("el => el.scrollTop") == 0
            expect_in_viewport(composer, "composer-at-top-scroll")
            scroll_container.evaluate("el => { el.scrollTop = el.scrollHeight; }")
            expect_in_viewport(composer, "composer-at-bottom-scroll")
            expect_no_horizontal_overflow(page, "mobile-long-scroll")
            print("PASS [2/12]: Mobile messaging, long scroll, composer pinned & copy markdown")

            # 3. Wide markdown stress test (long inline code, fenced code block with horizontal scroll, wide table)
            long_tok = "mobilewide" + ("0123456789abcdef" * 16)
            wide_md = (
                "mobile markdown stress\n\n"
                f"Inline code: `{long_tok}`\n\n"
                "```ts\n"
                f'const value = "{long_tok}";\n'
                "```\n\n"
                "| field | value |\n"
                "| --- | --- |\n"
                f"| token | {long_tok} |\n"
            )
            composer.fill(wide_md)
            page.get_by_role("button", name="Send").click()
            md_body = messages_pane.get_by_test_id("message-body").filter(has_text="mobile markdown stress").first
            md_body.wait_for(timeout=8000)
            body_metrics = md_body.evaluate(
                """el => ({
                  right: el.getBoundingClientRect().right,
                  vw: document.documentElement.clientWidth,
                  overflowX: getComputedStyle(el).overflowX,
                })"""
            )
            assert body_metrics["right"] <= body_metrics["vw"] + 1, f"Wide markdown body overflowed: {body_metrics}"
            code_block = md_body.get_by_test_id("code-block").first
            code_block.wait_for(timeout=5000)
            code_metrics = code_block.evaluate(
                """el => ({
                  overflowX: getComputedStyle(el).overflowX,
                  scrollWidth: el.scrollWidth,
                  clientWidth: el.clientWidth,
                  right: el.getBoundingClientRect().right,
                  vw: document.documentElement.clientWidth,
                })"""
            )
            assert code_metrics["overflowX"] == "auto", f"Code block not horizontally scrollable: {code_metrics}"
            assert code_metrics["scrollWidth"] > code_metrics["clientWidth"], f"Code block didn't overflow internally: {code_metrics}"
            assert code_metrics["right"] <= code_metrics["vw"] + 1, f"Code block overflowed viewport: {code_metrics}"
            code_block.evaluate("el => { el.scrollLeft = el.scrollWidth; }")
            assert code_block.evaluate("el => el.scrollLeft") > 0
            table_metrics = md_body.locator("table").first.evaluate(
                """el => ({
                  right: el.getBoundingClientRect().right,
                  vw: document.documentElement.clientWidth,
                })"""
            )
            assert table_metrics["right"] <= table_metrics["vw"] + 1, f"Markdown table overflowed: {table_metrics}"
            expect_no_horizontal_overflow(page, "mobile-wide-markdown")
            print("PASS [3/12]: Mobile wide markdown stress (inline code, code block scroll, table)")

            # 4. Mobile nav drawer with dense/long names, fixed header/footer, light mode, Project settings & Create channel
            nav = open_mobile_nav(page)
            expect_in_viewport(nav.get_by_test_id("mobile-nav-header"), "drawer-header")
            expect_in_viewport(nav.get_by_role("button", name="Close navigation"), "drawer-close-btn")
            expect_in_viewport(nav.get_by_test_id("mobile-nav-footer"), "drawer-footer")
            expect_all_visible_buttons_in_viewport(page, '[data-testid="mobile-nav-drawer"]', "drawer-all-buttons")

            # Toggle to light mode & verify scroll keeps header and footer fixed
            nav.get_by_role("button", name="Switch to light mode").click()
            wait_until(
                lambda: not page.evaluate("() => document.documentElement.classList.contains('dark')"),
                timeout_s=4.0,
                desc="light theme applied",
            )
            nav_scroll_vp = nav.get_by_test_id("mobile-nav-scroll").locator('[data-slot="scroll-area-viewport"]')
            scroll_metrics = nav_scroll_vp.evaluate("el => ({ sh: el.scrollHeight, ch: el.clientHeight })")
            assert scroll_metrics["sh"] > scroll_metrics["ch"], f"Drawer should scroll with dense items: {scroll_metrics}"
            nav_scroll_vp.evaluate("el => { el.scrollTop = el.scrollHeight; }")
            assert nav_scroll_vp.evaluate("el => el.scrollTop") > 0
            expect_in_viewport(nav.get_by_test_id("mobile-nav-header"), "drawer-header-after-scroll")
            expect_in_viewport(nav.get_by_role("button", name="Close navigation"), "drawer-close-after-scroll")
            expect_in_viewport(nav.get_by_test_id("mobile-nav-footer"), "drawer-footer-after-scroll")
            expect_in_viewport(nav.get_by_role("button", name="Account settings"), "drawer-footer-settings")
            expect_in_viewport(nav.get_by_role("button", name="Switch to dark mode"), "drawer-footer-theme")
            expect_in_viewport(nav.get_by_role("button", name="Sign Out"), "drawer-footer-signout")
            nav.get_by_role("button", name="Switch to dark mode").click()

            # Project settings from drawer -> closes drawer and opens Project settings dialog
            nav.get_by_role("button", name="Project settings").click()
            wait_until(lambda: page.get_by_test_id("mobile-nav-drawer").count() == 0, timeout_s=4.0, desc="drawer closed for project settings")
            prj_dialog = page.get_by_role("dialog", name="Project settings")
            prj_dialog.wait_for(timeout=4000)
            expect_no_horizontal_overflow(page, "mobile-project-settings")
            prj_dialog.get_by_role("button", name="Cancel").click()
            wait_until(lambda: page.get_by_role("dialog", name="Project settings").count() == 0, timeout_s=4.0, desc="project settings closed")

            # Create channel from mobile drawer -> closes drawer automatically
            nav = open_mobile_nav(page)
            nav.get_by_role("button", name="Create channel").click()
            ch_dialog = page.get_by_role("dialog", name="Create channel")
            ch_dialog.wait_for(timeout=4000)
            ch_dialog.get_by_label("Channel name").fill("mobile-created-ch")
            ch_dialog.get_by_role("button", name="Create channel", exact=True).click()
            wait_until(lambda: page.get_by_role("dialog", name="Create channel").count() == 0, timeout_s=5.0, desc="channel dialog closed")
            wait_until(lambda: page.get_by_test_id("mobile-nav-drawer").count() == 0, timeout_s=5.0, desc="drawer closed after channel create")
            expect_no_horizontal_overflow(page, "mobile-after-channel-create")
            print("PASS [4/12]: Mobile nav drawer (long names, scroll, theme, Project settings, Create channel)")

            # 5. Forum channel with long post title + Thread view (header & secondary thread bar!)
            long_post_title = "Very Long Mobile Forum Thread Title To Verify Zero Overflow And Clipping"
            api_req(
                base_url,
                f"/api/core/channels/{forum_ch['id']}/threads",
                token,
                method="POST",
                body={"title": long_post_title, "body": "initial forum post body"},
            )
            nav = open_mobile_nav(page)
            nav.get_by_role("button", name="forum-ideas", exact=False).first.click()
            wait_until(lambda: page.get_by_test_id("mobile-nav-drawer").count() == 0, timeout_s=4.0, desc="drawer closed on forum select")
            threads_section = page.get_by_label("Threads")
            threads_section.wait_for(timeout=6000)
            threads_section.get_by_text(long_post_title, exact=False).wait_for(timeout=6000)
            expect_no_horizontal_overflow(page, "mobile-forum-list")
            expect_all_visible_buttons_in_viewport(page, 'section[aria-label="Threads"]', "mobile-forum-list-buttons")

            # Create a second post via composer on mobile & open it
            new_post_title = "Mobile Created Forum Post With Long Descriptive Heading"
            page.get_by_label("Post title").fill(new_post_title)
            page.get_by_label("Post body").fill("hello from mobile forum composer")
            page.get_by_role("button", name="Create post").click()
            page.get_by_test_id("mobile-thread-bar").wait_for(timeout=8000)
            messages_pane.get_by_text("hello from mobile forum composer", exact=True).first.wait_for(timeout=8000)

            # Verify main header heading is visible and NOT crushed to 0px, and all buttons fit in 390px!
            header_h1 = page.locator('[data-testid="mobile-shell"] > header h1')
            h1_box = header_h1.bounding_box()
            assert h1_box is not None and h1_box["width"] > 40, f"Thread header title crushed: {h1_box}"
            expect_all_visible_buttons_in_viewport(page, '[data-testid="mobile-shell"] > header', "mobile-thread-header")
            expect_all_visible_buttons_in_viewport(page, '[data-testid="mobile-thread-bar"]', "mobile-thread-bar")
            expect_no_horizontal_overflow(page, "mobile-forum-thread")

            # Edit post title via secondary bar
            page.get_by_test_id("mobile-thread-bar").get_by_role("button", name="Edit post").click()
            edit_dlg = page.get_by_role("dialog", name="Edit post")
            edit_dlg.wait_for(timeout=4000)
            edit_dlg.get_by_label("Thread title").fill("Edited Mobile Post Title")
            edit_dlg.get_by_role("button", name="Save post", exact=True).click()
            wait_until(lambda: "Edited Mobile Post Title" in (header_h1.text_content() or ""), timeout_s=5.0, desc="thread title updated")

            # Back to posts button returns to forum list
            page.get_by_role("button", name="Back to posts").click()
            page.get_by_label("Threads").wait_for(timeout=5000)
            expect_no_horizontal_overflow(page, "mobile-back-to-posts")
            print("PASS [5/12]: Mobile forum list (no ScrollArea blowout) & thread secondary action bar")

            # Switch back to general text channel for remaining tests
            nav = open_mobile_nav(page)
            nav.get_by_role("button", name="general-mobile", exact=False).first.click()
            wait_until(lambda: page.get_by_test_id("mobile-nav-drawer").count() == 0, timeout_s=4.0, desc="drawer closed on general select")
            composer.wait_for(timeout=6000)

            # 6. Mobile full-screen sheets: Members, Agent Config, Account Settings
            page.get_by_role("button", name="Toggle Members").click()
            page.get_by_role("heading", name="Members & Context").wait_for(timeout=5000)
            page.get_by_role("dialog").get_by_text("Fake Agent").first.wait_for(timeout=5000)
            expect_in_viewport(page.get_by_role("button", name="Close sheet"), "members-close-btn")
            expect_no_horizontal_overflow(page, "mobile-members-sheet")
            page.get_by_role("button", name="Close sheet").click()
            wait_until(lambda: page.get_by_role("heading", name="Members & Context").count() == 0, timeout_s=4.0, desc="members closed")

            page.get_by_role("button", name="Toggle Agent Config").click()
            page.get_by_role("heading", name="Agent Config").wait_for(timeout=5000)
            page.get_by_role("dialog").get_by_text("Fake Agent").first.wait_for(timeout=5000)
            expect_in_viewport(page.get_by_role("button", name="Close sheet"), "agent-close-btn")
            expect_no_horizontal_overflow(page, "mobile-agent-sheet")
            page.get_by_role("button", name="Close sheet").click()
            wait_until(lambda: page.get_by_role("heading", name="Agent Config").count() == 0, timeout_s=4.0, desc="agent sheet closed")

            nav = open_mobile_nav(page)
            nav.get_by_role("button", name="Account settings").click()
            acct_dlg = page.get_by_role("dialog")
            acct_dlg.get_by_text("Account & Workspace Settings").wait_for(timeout=5000)
            expect_no_horizontal_overflow(page, "mobile-account-settings")
            page.keyboard.press("Escape")
            wait_until(lambda: page.get_by_text("Account & Workspace Settings").count() == 0, timeout_s=4.0, desc="account settings closed")
            print("PASS [6/12]: Mobile Members, Agent Config & Account Settings sheets")

            # 7. Mobile Workspace Files overlay: tree -> Monaco edit/save -> collapsed header -> back to tree -> close
            #    AND direct chat file-link navigation straight to mobile editor at line:col!
            page.get_by_role("button", name="Toggle Workspace Files").click()
            files_view = page.get_by_test_id("workspace-files-view")
            files_view.wait_for(timeout=6000)
            assert page.get_by_role("button", name="Close sheet").count() == 0, "Files overlay should not render duplicate Close sheet header"
            expect_no_horizontal_overflow(page, "mobile-files-tree")

            # Open docs/mobile.md from tree
            files_view.get_by_text("docs", exact=True).click()
            files_view.get_by_text("mobile.md", exact=True).click()
            ws_monaco_wait(page)
            wait_until(lambda: "mobile project file" in ws_monaco_text(page), timeout_s=8.0, desc="mobile.md loaded in monaco")
            expect_no_horizontal_overflow(page, "mobile-files-editor")

            ws_monaco_fill(page, "mobile project file edited")
            files_view.get_by_role("button", name="Save", exact=False).click()
            wait_until(
                lambda: open(os.path.join(ws_dir, "docs", "mobile.md"), encoding="utf-8").read().strip() == "mobile project file edited",
                timeout_s=6.0,
                desc="mobile.md saved to disk",
            )

            # Collapse editor path bar -> File tree button must STILL be accessible
            files_view.get_by_role("button", name="Hide file path bar").click()
            files_view.get_by_role("button", name="File tree").wait_for(timeout=4000)
            files_view.get_by_role("button", name="File tree").click()
            files_view.get_by_text("docs", exact=True).wait_for(timeout=4000)

            # Close overlay back to chat
            files_view.get_by_role("button", name="Close files overlay").click()
            wait_until(lambda: page.get_by_test_id("workspace-files-view").count() == 0, timeout_s=4.0, desc="files overlay closed")

            # Send a message with a workspace file link -> clicking it must jump DIRECTLY to the editor pane on mobile!
            link_target = "docs/mobile-link.ts:3:5"
            composer.fill(f"Open {link_target}.")
            page.get_by_role("button", name="Send").click()
            link_btn = messages_pane.get_by_role("button", name=f"Open {link_target}").last
            link_btn.wait_for(timeout=8000)
            link_btn.click()

            files_view.wait_for(timeout=6000)
            ws_monaco_wait(page)
            wait_until(lambda: "let selectedColumn = 5;" in ws_monaco_text(page), timeout_s=8.0, desc="chat file link opened directly in mobile editor")
            assert files_view.get_by_test_id("ws-selected-file-path").text_content() == "docs/mobile-link.ts"
            expect_no_horizontal_overflow(page, "mobile-files-chat-link")
            files_view.get_by_role("button", name="Close files overlay").click()
            wait_until(lambda: page.get_by_test_id("workspace-files-view").count() == 0, timeout_s=4.0, desc="files overlay closed after link")
            print("PASS [7/12]: Mobile Workspace Files (tree/editor/save/collapsed-back + direct chat link)")

            # 8. Mobile Terminal dock sheet + mobile touch-key bar
            page.get_by_role("button", name="Toggle Terminal Dock").click()
            term_dock = page.get_by_test_id("terminal-dock")
            term_dock.wait_for(timeout=6000)
            # MobileShell shows single Close sheet header, no duplicate Close bottom dock button inside toolbar
            assert page.get_by_role("button", name="Close sheet").count() == 1
            assert term_dock.get_by_role("button", name="Close bottom dock").count() == 0
            term_dock.get_by_role("button", name="+ New Terminal").click()
            term_dock.get_by_test_id("terminal-output").wait_for(timeout=8000)
            mobile_keys = term_dock.get_by_test_id("terminal-mobile-keys")
            mobile_keys.wait_for(timeout=5000)
            assert mobile_keys.is_visible(), "Mobile terminal keys bar should be visible on 390px viewport"
            expect_in_viewport(mobile_keys, "terminal-mobile-keys-bar")

            # Run a real shell command in PTY & use mobile Ctrl+C key
            term_dock.get_by_test_id("terminal-output").click()
            page.keyboard.insert_text("echo MOBILE_TERM_E2E_OK")
            page.keyboard.press("Enter")
            wait_until(lambda: "MOBILE_TERM_E2E_OK" in term_text(page), timeout_s=8.0, desc="terminal echo output")
            mobile_keys.get_by_role("button", name="Send Ctrl+C").click()
            expect_no_horizontal_overflow(page, "mobile-terminal-sheet")
            page.get_by_role("button", name="Close sheet").click()
            wait_until(lambda: page.get_by_test_id("terminal-dock").count() == 0, timeout_s=4.0, desc="terminal dock closed")
            print("PASS [8/12]: Mobile Terminal dock (single close button, PTY echo, mobile touch keys)")

            # 9. Mobile Plugin views (Metrics, Tasks, Roadmap, Diagrams)
            for view_name in ("Metrics", "Tasks", "Roadmap"):
                nav = open_mobile_nav(page)
                nav.get_by_role("button", name=view_name, exact=True).first.click()
                wait_until(lambda: page.get_by_test_id("mobile-nav-drawer").count() == 0, timeout_s=4.0, desc=f"drawer closed for {view_name}")
                page.wait_for_timeout(300)
                expect_no_horizontal_overflow(page, f"mobile-plugin-{view_name.lower()}")

            nav = open_mobile_nav(page)
            tools_btn = nav.get_by_role("button", name="Tools", exact=True).first
            if tools_btn.is_visible():
                tools_btn.click()
            nav.get_by_role("button", name="Diagrams", exact=True).first.click()
            wait_until(lambda: page.get_by_test_id("mobile-nav-drawer").count() == 0, timeout_s=4.0, desc="drawer closed for Diagrams")
            page.wait_for_timeout(300)
            expect_no_horizontal_overflow(page, "mobile-plugin-diagrams")
            print("PASS [9/12]: Mobile plugin views (Metrics, Tasks, Roadmap, Diagrams)")

            # 10. Narrow Android viewport (360x740) stress check across chat, forum thread & drawer
            page.set_viewport_size({"width": 360, "height": 740})
            page.wait_for_timeout(300)
            nav = open_mobile_nav(page)
            expect_in_viewport(nav.get_by_role("button", name="Close navigation"), "android-360-drawer-close")
            expect_all_visible_buttons_in_viewport(page, '[data-testid="mobile-nav-drawer"]', "android-360-drawer")
            nav.get_by_role("button", name="forum-ideas", exact=False).first.click()
            page.get_by_label("Threads").wait_for(timeout=5000)
            expect_no_horizontal_overflow(page, "android-360-forum-list")
            expect_all_visible_buttons_in_viewport(page, 'section[aria-label="Threads"]', "android-360-forum-buttons")
            page.get_by_label("Threads").get_by_text("Edited Mobile Post Title").first.click()
            page.get_by_test_id("mobile-thread-bar").wait_for(timeout=5000)
            h1_360 = page.locator('[data-testid="mobile-shell"] > header h1').bounding_box()
            assert h1_360 is not None and h1_360["width"] > 30, f"360px thread title crushed: {h1_360}"
            expect_all_visible_buttons_in_viewport(page, '[data-testid="mobile-shell"] > header', "android-360-thread-header")
            expect_all_visible_buttons_in_viewport(page, '[data-testid="mobile-thread-bar"]', "android-360-thread-bar")
            expect_no_horizontal_overflow(page, "android-360-thread")
            print("PASS [10/12]: Narrow Android (360x740) layout & button bounds verified")

            # 11. Live Desktop (1280x800) <-> Mobile (390x844) browser mode switching
            ctx2 = browser.new_context(viewport={"width": 1280, "height": 800})
            ctx2.route("**/*", offline_route)
            ctx2.add_init_script(f"localStorage.setItem('agentx_v2_token', {json.dumps(token)});")
            page2 = ctx2.new_page()
            page2.on("pageerror", lambda err: page_errors.append(f"[switch] {err}"))
            page2.on(
                "console",
                lambda msg: console_errors.append(f"[switch] {msg.text}") if msg.type == "error" else None,
            )
            page2.goto(base_url, wait_until="networkidle")
            page2.get_by_test_id("desktop-shell").wait_for(timeout=8000)
            assert page2.get_by_test_id("mobile-shell").count() == 0

            # Switch desktop browser -> mobile mode (390x844)
            page2.set_viewport_size({"width": 390, "height": 844})
            page2.get_by_test_id("mobile-shell").wait_for(timeout=5000)
            assert page2.get_by_test_id("desktop-shell").count() == 0
            expect_no_horizontal_overflow(page2, "desktop-to-mobile-switch")
            expect_all_visible_buttons_in_viewport(page2, '[data-testid="mobile-shell"] > header', "desktop-to-mobile-header")

            # Switch mobile -> desktop (1280x800)
            page2.set_viewport_size({"width": 1280, "height": 800})
            page2.get_by_test_id("desktop-shell").wait_for(timeout=5000)
            assert page2.get_by_test_id("mobile-shell").count() == 0
            ctx2.close()
            print("PASS [11/12]: Live Desktop (1280x800) <-> Mobile (390x844) switching verified")

            # 12. Message footer metrics parity (Working / TTFT / TPS / Context) + scrollable Tool Call body & Details JSON
            long_tool_out = "\n".join([f"tool-scroll-line-{i:03d}: " + ("x" * 30) for i in range(1, 85)])
            rich_meta = {
                "metrics": {
                    "ttft_ms": 40_000,
                    "tps": 55.7,
                    "duration_ms": 338_000,
                },
                "context_usage": {
                    "total_tokens": 186_000,
                    "context_window_tokens": 1_000_000,
                    "used_percent": 18,
                },
                "process": [
                    {
                        "type": "tool_call",
                        "toolName": "Bash",
                        "toolCallId": "call_e2e_scroll",
                        "status": "completed",
                        "input": {
                            "command": "seq 1 84",
                            **{f"arg_{k:02d}": f"value_{k:02d}_" + ("z" * 40) for k in range(1, 28)},
                        },
                    },
                    {
                        "type": "tool_result",
                        "toolName": "Bash",
                        "toolCallId": "call_e2e_scroll",
                        "status": "completed",
                        "output": long_tool_out,
                    },
                ],
            }
            now_ms = int(time.time() * 1000) + 10_000
            conn = sqlite3.connect(db_path)
            conn.execute(
                """INSERT INTO messages
                   (id, org_id, conversation_type, conversation_id, sender_type, sender_id, kind, body, content_json, metadata_json, reply_to_id, created_at, updated_at)
                   VALUES (?, ?, 'channel', ?, 'agent', ?, 'text', ?, NULL, ?, NULL, ?, ?)""",
                (
                    "msg_e2e_metrics_scroll",
                    org_id,
                    text_ch["id"],
                    agent["id"],
                    "Metrics and scrollable tool-call verification reply",
                    json.dumps(rich_meta),
                    now_ms,
                    now_ms,
                ),
            )
            conn.commit()
            conn.close()

            page.set_viewport_size({"width": 390, "height": 844})
            nav = open_mobile_nav(page)
            nav.get_by_role("button", name="general-mobile", exact=False).first.click()
            wait_until(lambda: page.get_by_test_id("mobile-nav-drawer").count() == 0, timeout_s=4.0, desc="drawer closed for metrics check")
            page.reload(wait_until="networkidle")
            page.get_by_test_id("mobile-shell").wait_for(timeout=8000)
            metrics_row = page.locator('[data-message-id="msg_e2e_metrics_scroll"]')
            metrics_row.wait_for(timeout=8000)
            for expected_stat in ("Working 5m 38s", "TTFT 40s", "TPS 55.7", "Context 186k/1m (18%)"):
                metrics_row.get_by_text(expected_stat, exact=True).wait_for(timeout=5000)

            # Expand Process -> Tools -> Bash and verify BOTH tool output body AND Details JSON actually scroll!
            metrics_row.get_by_text("Process", exact=True).click()
            metrics_row.get_by_text("Tools", exact=True).click()
            metrics_row.locator("button").filter(has_text="Bash").last.click()
            metrics_row.get_by_text("tool-scroll-line-001", exact=False).first.wait_for(timeout=6000)

            body_vp = metrics_row.locator('[data-slot="scroll-area-viewport"]').filter(has_text="tool-scroll-line-001").first
            body_scroll = body_vp.evaluate(
                """el => {
                  const before = el.scrollTop;
                  el.scrollTop = el.scrollHeight;
                  return { sh: el.scrollHeight, ch: el.clientHeight, before, after: el.scrollTop };
                }"""
            )
            assert body_scroll["sh"] > body_scroll["ch"] and body_scroll["after"] > 0, (
                f"Tool call body ScrollArea did not scroll: {body_scroll}"
            )

            metrics_row.locator("summary").filter(has_text="Details").click()
            details_vp = metrics_row.locator("details [data-slot='scroll-area-viewport']").first
            details_vp.wait_for(timeout=4000)
            details_scroll = details_vp.evaluate(
                """el => {
                  el.scrollTop = el.scrollHeight;
                  el.scrollLeft = el.scrollWidth;
                  return {
                    sh: el.scrollHeight,
                    ch: el.clientHeight,
                    sw: el.scrollWidth,
                    cw: el.clientWidth,
                    top: el.scrollTop,
                    left: el.scrollLeft,
                  };
                }"""
            )
            assert (
                details_scroll["sh"] > details_scroll["ch"]
                and details_scroll["top"] > 0
                and details_scroll["sw"] > details_scroll["cw"]
                and details_scroll["left"] > 0
            ), f"Tool call Details ScrollArea did not scroll both axes: {details_scroll}"
            expect_no_horizontal_overflow(page, "mobile-tool-call-scroll")
            print("PASS [12/12]: Message footer metrics parity & scrollable Tool Call body/Details verified")

            assert page_errors == [], f"Uncaught page errors: {page_errors}"
            assert console_errors == [], f"Console errors: {console_errors}"

            context.close()
            browser.close()
            print("\nALL 12 MOBILE E2E SCENARIOS PASSED WITH ZERO ERRORS!")
    finally:
        proc.send_signal(signal.SIGTERM)
        try:
            proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            proc.kill()
        shutil.rmtree(tmp_dir, ignore_errors=True)


if __name__ == "__main__":
    main()
