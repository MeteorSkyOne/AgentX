import os
import time

from ui import api_req, navigate, open_view, term_send, term_text


def run(s):
    alice_token = s.alice_token
    alice_ws_path = s.alice_ws_path
    base_url = s.base_url
    page = s.page
    ws_id = s.ws_id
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

    navigate(page, "# alice-secret")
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

    # M-FE6 Terminal Bottom Dock (shell.bottomDocks)
    navigate(page, "# alice-secret")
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
