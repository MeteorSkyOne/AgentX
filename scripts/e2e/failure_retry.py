from actions import button, expect_saved_reply, press, provider_channel, send
from playwright.sync_api import expect


def run(s):
    path = provider_channel(s, "codex")
    send(s, "fail once")
    expect(button(s.page, "Retry")).to_be_visible()
    s.reload()
    expect(s.page.get_by_text("partial answer", exact=True)).to_be_visible()
    expect(s.page.get_by_text("deliberate provider error", exact=False).first).to_be_visible()
    original, failed = s.api(path)
    assert failed["metadata"]["error"] and failed["replyToId"] == original["id"]
    press(s, button(s.page, "Retry"))
    expect_saved_reply(s, "streaming answer")
    expect(s.page.get_by_text("streaming answer", exact=True)).to_be_visible()
    expect(button(s.page, "Retry")).to_be_visible()
    previous, recovered = s.api(path)
    assert original["id"] == previous["id"] == recovered["replyToId"]
    assert recovered["id"] != failed["id"] and not recovered["metadata"].get("error")
    expect(s.page.get_by_text("partial answer", exact=True)).to_have_count(0)
