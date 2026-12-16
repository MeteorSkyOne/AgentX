from actions import button, close_panel, press, send
from playwright.sync_api import expect
from ui import navigate, wait_until


def run(s):
    forum = s.new_channel("team", [s.bot1, s.bot2], "forum")
    path = f"channels/{forum['id']}"
    s.reload()
    navigate(s.page, "Forum: team")
    s.page.get_by_label("Post title").fill("Team post")
    s.page.get_by_label("Post body").fill("@bot1 scope this post")
    press(s, button(s.page, "Create post"))
    expect(button(s.page, "Back to posts")).to_be_visible()
    post = s.api(path + "/threads")[0]
    history = f"conversations/thread/{post['id']}/messages"
    wait_until(lambda: len(s.api(history)) == 2, desc="scoped post answer")
    assert s.api(history)[1]["senderId"] == s.bot1["id"]
    press(s, button(s.page, "Toggle Members"))
    panel = s.page.get_by_test_id("members-panel")
    expect(panel.get_by_label("Include Bot1")).to_be_checked()
    expect(panel.get_by_label("Include Bot2")).not_to_be_checked()
    press(s, panel.get_by_label("Include Bot2"))
    press(s, button(panel, "Save members"))
    expect(button(panel, "Save members")).to_have_count(0)
    close_panel(s, "Toggle Members")
    s.api(path + "/members", {"members": [{"agentId": s.bot2["id"]}]}, "PUT")
    send(s, "only remaining agent")
    wait_until(lambda: len(s.api(history)) >= 4, desc="reply from remaining member")
    replies = [m["senderId"] for m in s.api(history) if m["senderType"] == "agent"]
    assert replies == [s.bot1["id"], s.bot2["id"]]
