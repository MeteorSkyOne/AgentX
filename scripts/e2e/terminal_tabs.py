from actions import button, press
from playwright.sync_api import expect
from ui import term_send, term_text, wait_until


def run(s):
    page = s.page
    press(s, button(page, "Toggle Terminal Dock"))
    dock = page.get_by_test_id("terminal-dock")
    status = dock.get_by_test_id("terminal-status")
    press(s, button(dock, "+ New Terminal"))
    expect(status).to_have_text("connected")
    term_send(page, "echo READY''123; sleep 30")
    wait_until(lambda: "READY123" in term_text(page), desc="running command")
    press(s, button(dock, "Send Ctrl+C" if s.mobile else "Ctrl+C"))
    term_send(page, "echo STOPPED''123")
    wait_until(lambda: "STOPPED123" in term_text(page), desc="prompt after interrupt")
    press(s, button(dock, "+ New Terminal"))
    tabs = dock.locator('[data-testid^="terminal-tab-"]')
    expect(tabs).to_have_count(2)
    expect(status).to_have_text("connected")
    press(s, button(dock, "Rename Terminal 1"))
    page.locator("#term-rename-input").fill("Shell One")
    press(s, button(page.get_by_role("dialog", name="Rename terminal"), "Save"))
    expect(tabs.first).to_contain_text("Shell One")
    press(s, tabs.last)
    expect(status).to_have_text("connected")
    term_send(page, "exit 7")
    expect(status).to_have_text("exited (7)")
    press(s, button(dock, "Close Terminal 2"))
    expect(tabs).to_have_count(1)
    expect(status).to_have_text("connected")
    wait_until(lambda: "STOPPED123" in term_text(page), desc="original PTY replay")
    press(s, button(dock, "Close Shell One"))
    expect(tabs).to_have_count(0)
