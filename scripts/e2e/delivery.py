from actions import button, composer, press, row
from playwright.sync_api import expect


def run(s):
    # Simulate a network failure after selecting files. The retry must use the same File.
    path = f"conversations/channel/{s.channel['id']}/messages"
    s.page.route("**/api/core/" + path, lambda route: route.abort("failed"), times=1)
    s.page.locator("input[type=file]").first.set_input_files(
        {"name": "retry.txt", "mimeType": "text/plain", "buffer": b"only one copy"}
    )
    composer(s).fill("restore on failure")
    with s.page.expect_event("requestfailed", predicate=lambda r: r.url.endswith(path)):
        press(s, button(s.page, "Send"))
    expect(composer(s)).to_have_value("restore on failure")
    expect(button(s.page, "Remove attachment")).to_be_visible()
    assert s.api(path) == []
    press(s, button(s.page, "Send"))
    expect(row(s, "restore on failure")).to_be_visible()
    expect(button(s.page, "Remove attachment")).to_have_count(0)
    messages = s.api(path)
    assert len(messages) == 1 and len(messages[0]["attachments"]) == 1
    s.console_errors[:] = [e for e in s.console_errors if "net::ERR_FAILED" not in e]
