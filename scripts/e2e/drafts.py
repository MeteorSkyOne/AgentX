from actions import button, composer, press, row, send
from playwright.sync_api import expect
from ui import navigate


def run(s):
    send(s, "quote this")
    press(s, button(row(s, "quote this"), "Reply"))
    composer(s).fill("unsent local note")
    s.page.locator("input[type=file]").first.set_input_files(
        [
            {"name": "draft.txt", "mimeType": "text/plain", "buffer": b"saved text"},
            {"name": "discard.txt", "mimeType": "text/plain", "buffer": b"discard"},
        ]
    )
    press(s, button(s.page, "Remove attachment").last)
    expect(s.page.get_by_text("discard.txt")).to_have_count(0)
    navigate(s.page, "# dual-agents")
    expect(composer(s)).to_have_value("")
    expect(button(s.page, "Remove attachment")).to_have_count(0)
    expect(button(s.page, "Cancel reply")).to_have_count(0)
    composer(s).fill("secondary draft")
    navigate(s.page, "# alice-secret")
    expect(composer(s)).to_have_value("unsent local note")
    expect(button(s.page, "Remove attachment")).to_have_count(1)
    expect(button(s.page, "Cancel reply")).to_have_count(1)
    press(s, button(s.page, "Send"))
    expect(button(s.page, "Open referenced message")).to_be_visible()
    expect(button(s.page, "Cancel reply")).to_have_count(0)
    messages = s.api(f"conversations/channel/{s.channel['id']}/messages")
    assert messages[-1]["replyToId"] == messages[0]["id"]
    assert [a["filename"] for a in messages[-1]["attachments"]] == ["draft.txt"]
    navigate(s.page, "# dual-agents")
    expect(composer(s)).to_have_value("secondary draft")
