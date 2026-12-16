from actions import button, press
from playwright.sync_api import expect
from ui import navigate, open_view, wait_until


def run(s):
    page = s.page
    open_view(page, "Tasks")
    page.get_by_label("Task name").fill("Initial")
    page.get_by_label("Task kind").select_option("agent_prompt")
    page.get_by_label("Target channel").select_option(s.dual_ch["id"])
    page.get_by_label("Target agent").select_option(s.bot1["id"])
    page.get_by_label("Cron schedule").fill("0 9 * * *")
    page.get_by_label("Task prompt").fill("old prompt")
    press(s, button(page, "Add schedule"))
    press(s, button(page, "Edit Initial"))
    dialog = page.get_by_role("dialog", name="Edit Scheduled Task")
    dialog.get_by_label("Edit task name").fill("Digest")
    dialog.get_by_label("Edit task prompt").fill("summarize changes")
    dialog.get_by_label("Edit target agent").select_option(s.bot2["id"])
    press(s, button(dialog, "Save schedule"))
    expect(dialog).to_be_hidden()
    page.reload()
    open_view(page, "Tasks")
    press(s, button(page, "Run Digest now"))
    path = f"conversations/channel/{s.dual_ch['id']}/messages"
    wait_until(lambda: len(s.api(path)) >= 2, desc="scheduled prompt completion")
    prompt, answer = s.api(path)
    assert prompt["senderType"] == "system" and answer["senderId"] == s.bot2["id"]
    navigate(page, "# dual-agents")
    expect(page.get_by_text("Fake reply: summarize changes")).to_be_visible()
    expect(page.get_by_text("old prompt")).to_have_count(0)
