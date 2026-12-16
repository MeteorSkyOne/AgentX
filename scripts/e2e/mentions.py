from actions import button, composer, press, row, send
from playwright.sync_api import expect
from ui import navigate, wait_until


def run(s):
    navigate(s.page, "# dual-agents")
    box = composer(s)
    box.fill("@bot")
    menu = s.page.get_by_test_id("composer-mention-menu")
    press(s, menu.get_by_role("button").filter(has_text="Bot2"))
    expect(box).to_have_value("@Bot2 ")
    box.press_sequentially("only this agent")
    press(s, button(s.page, "Send"))
    path = f"conversations/channel/{s.dual_ch['id']}/messages"
    wait_until(lambda: len(s.api(path)) >= 2, desc="mention dispatch")
    first, reply = s.api(path)
    assert first["body"] == "@bot2 only this agent"
    assert reply["senderId"] == s.bot2["id"] and reply["replyToId"] == first["id"]
    expect(button(s.page, "Open referenced message")).to_have_count(0)
    send(s, "/clear @bot2")
    expect(s.page.get_by_test_id("context-separator")).to_be_visible()
    send(s, "@bot1 after context reset")
    expect(row(s, "Fake reply: @Bot1 after context reset")).to_be_visible()
    assert s.api(path)[-1]["senderId"] == s.bot1["id"]
