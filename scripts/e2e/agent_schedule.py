from actions import button, press
from playwright.sync_api import expect
from ui import navigate, open_view, wait_until


def run(s):
    forum = s.new_channel("scheduled-posts", [s.bot1, s.bot2], "forum")
    s.reload()
    open_view(s.page, "Tasks")
    field = lambda name: s.page.get_by_label(name, exact=True)
    field("Task name").fill("daily post")
    field("Task kind").select_option("forum_post")
    field("Target channel").select_option(forum["id"])
    field("Target agent").select_option(s.bot2["id"])
    field("Cron schedule").fill("0 9 * * *")
    field("Post title template").fill("Automated digest")
    field("Task prompt").fill("daily report")
    field("Notify on completion").uncheck()
    field("Fresh context").check()
    press(s, button(s.page, "Add schedule"))
    press(s, button(s.page, "Run daily post now"))
    path = f"channels/{forum['id']}/threads"
    wait_until(lambda: len(s.api(path)) == 1, desc="scheduled forum post")
    post = s.api(path)[0]
    assert post["title"] == "Automated digest"
    history = f"conversations/thread/{post['id']}/messages"
    wait_until(lambda: len(s.api(history)) >= 2, desc="scheduled completion")
    prompt, answer = s.api(history)
    assert prompt["senderType"] == "system" and answer["senderId"] == s.bot2["id"]
    assert answer["metadata"]["suppressNotifications"]
    navigate(s.page, "Forum: scheduled-posts")
    press(s, s.page.get_by_label("Threads").get_by_text("Automated digest"))
    expect(s.page.get_by_text("Fake reply: daily report")).to_be_visible()
    expect(button(s.page, "Retry")).to_have_count(0)
    expect(button(s.page, "Open referenced message")).to_have_count(0)
