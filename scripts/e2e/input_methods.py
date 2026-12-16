from actions import button, composer, press
from playwright.sync_api import expect


def run(s):
    box = composer(s)
    box.fill("  ")
    expect(button(s.page, "Send")).to_be_disabled()
    box.fill("中文输入")
    # Simulate the composition event boundary, not an actual device keyboard.
    box.dispatch_event("compositionstart")
    box.dispatch_event("keydown", {"key": "Enter", "code": "Enter", "isComposing": True})
    expect(box).to_have_value("中文输入")
    box.dispatch_event("compositionend")
    s.page.wait_for_timeout(60)  # WebKit's post-composition Enter guard lasts 40ms.
    box.press("Shift+Enter")
    box.press_sequentially("second line")
    expect(box).to_have_value("中文输入\nsecond line")
    if s.mobile:
        # Shrink the visible height as a software keyboard would.
        s.page.set_viewport_size({"width": 390, "height": 440})
        expect(box).to_be_in_viewport()
        expect(button(s.page, "Send")).to_be_in_viewport()
    press(s, button(s.page, "Send"))
    expect(box).to_have_value("")
    expect(s.page.get_by_test_id("message-body")).to_contain_text("second line")
    messages = s.api(f"conversations/channel/{s.channel['id']}/messages")
    assert [m["body"] for m in messages] == ["中文输入\nsecond line"]
