from playwright.sync_api import expect
from ui import expect_in_viewport, expect_no_horizontal_overflow, term_send, term_text, wait_until


def check_keyboard(page, dock):
    # Headless browsers have no OS keyboard. Keep the layout viewport unchanged.
    keys = dock.get_by_test_id("terminal-mobile-keys")
    rows = dock.locator(".xterm-rows > div")
    term_send(page, "seq 100")
    wait_until(lambda: "100" in term_text(page).splitlines(), desc="output at bottom of terminal")
    full_rows = rows.count()
    full_bottom = keys.evaluate("el => el.getBoundingClientRect().bottom")
    page.evaluate("""() => {
        const viewport = window.visualViewport;
        Object.defineProperty(viewport, 'height', {configurable: true, value: viewport.height - 320});
        viewport.dispatchEvent(new Event('resize'));
    }""")
    wait_until(lambda: rows.count() < full_rows, desc="xterm fits above keyboard")
    # covers[mobile]: plugins/terminal/src/web/TerminalView.tsx plugins/terminal/src/web/terminalViewport.ts
    assert keys.evaluate("el => Math.abs(el.getBoundingClientRect().bottom - visualViewport.height) <= 1")
    # Verify the PTY actually receives the new row count and the prompt is visible.
    expect(dock.locator(".xterm-helper-textarea")).to_be_focused()
    page.keyboard.insert_text("printf 'ROWS='; stty size")
    page.keyboard.press("Enter")
    wait_until(lambda: f"ROWS={rows.count()} " in term_text(page), desc="PTY matches xterm rows")
    # covers[mobile]: plugins/terminal/src/web/TerminalPane.tsx
    assert rows.last.evaluate("""el => {
        const output = el.closest('section');
        const bottom = output.getBoundingClientRect().bottom - parseFloat(getComputedStyle(output).paddingBottom);
        return el.getBoundingClientRect().bottom <= bottom + 1;
    }""")
    page.evaluate("""() => {
        Object.defineProperty(visualViewport, 'offsetTop', {configurable: true, value: 90});
        visualViewport.dispatchEvent(new Event('scroll'));
    }""")
    assert keys.evaluate("el => Math.abs(el.getBoundingClientRect().bottom - visualViewport.height - 90) <= 1")
    page.evaluate("""() => {
        delete visualViewport.height;
        delete visualViewport.offsetTop;
        visualViewport.dispatchEvent(new Event('resize'));
    }""")
    expect(rows).to_have_count(full_rows)
    assert abs(keys.evaluate("el => el.getBoundingClientRect().bottom") - full_bottom) <= 1


def run(s):
    page = s.page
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
    expect(term_dock.get_by_test_id("terminal-status")).to_have_text("connected")
    check_keyboard(page, term_dock)

    # Run a real shell command in PTY & use mobile Ctrl+C key
    term_dock.get_by_test_id("terminal-output").click()
    page.keyboard.insert_text("echo MOBILE_TERM_E2E_OK")
    page.keyboard.press("Enter")
    wait_until(lambda: "MOBILE_TERM_E2E_OK" in term_text(page), timeout_s=8.0, desc="terminal echo output")
    mobile_keys.get_by_role("button", name="Send Ctrl+C").click()
    expect_no_horizontal_overflow(page, "mobile-terminal-sheet")
    page.get_by_role("button", name="Close sheet").click()
    wait_until(lambda: page.get_by_test_id("terminal-dock").count() == 0, timeout_s=4.0, desc="terminal dock closed")
