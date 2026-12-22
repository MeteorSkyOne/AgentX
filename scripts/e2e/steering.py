from actions import button, expect_saved_reply, press, provider_channel, send
from playwright.sync_api import expect


def run(s):
    path = provider_channel(s, "codex")
    send(s, "hold this turn")
    expect(s.page.get_by_text("streaming answer", exact=True)).to_be_visible()
    send(s, "insert this instruction")
    queued = s.page.locator("[data-queue-id]")
    press(s, button(queued, "Steer into current turn"))
    expect(queued).to_have_count(0)
    reply = "streaming answer received insert this instruction"
    expect_saved_reply(s, reply)
    expect(s.page.get_by_text(reply, exact=True)).to_be_visible()
    expect(button(s.page, "Retry")).to_have_count(1)
    assert [m["senderType"] for m in s.api(path)] == ["user", "user", "agent"]
