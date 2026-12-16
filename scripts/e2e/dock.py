from ui import expect_in_viewport, expect_no_horizontal_overflow, term_text, wait_until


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

    # Run a real shell command in PTY & use mobile Ctrl+C key
    term_dock.get_by_test_id("terminal-output").click()
    page.keyboard.insert_text("echo MOBILE_TERM_E2E_OK")
    page.keyboard.press("Enter")
    wait_until(lambda: "MOBILE_TERM_E2E_OK" in term_text(page), timeout_s=8.0, desc="terminal echo output")
    mobile_keys.get_by_role("button", name="Send Ctrl+C").click()
    expect_no_horizontal_overflow(page, "mobile-terminal-sheet")
    page.get_by_role("button", name="Close sheet").click()
    wait_until(lambda: page.get_by_test_id("terminal-dock").count() == 0, timeout_s=4.0, desc="terminal dock closed")
