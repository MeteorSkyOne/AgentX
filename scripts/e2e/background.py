from actions import button, expect_saved_reply, press, provider_channel, send
from playwright.sync_api import expect


def run(s):
    provider_channel(s, "claude")
    send(s, "watch local task")
    task = s.page.locator('[data-task-id="e2e_shell"]')
    expect(task).to_contain_text("Build docs")
    expect_saved_reply(s, "Task started")
    s.reload()
    press(s, button(task, "Show output"))
    expect(task).to_contain_text("background output from local provider")
    press(s, button(task, "Hide output"))
    press(s, button(task, "Open output log modal"))
    modal = s.page.get_by_role("dialog", name="Build docs")
    expect(modal).to_contain_text("background output from local provider")
    press(s, button(modal, "Close"))
    press(s, button(task, "Stop task"))
    expect(task).to_have_count(0)
    s.reload()
    expect(s.page.get_by_text("Task started", exact=True)).to_be_visible()
    expect(task).to_have_count(0)
