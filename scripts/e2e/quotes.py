from actions import button, composer, press, row, send
from playwright.sync_api import expect


def run(s):
    send(s, "mutable source")
    original = row(s, "mutable source")
    press(s, button(original, "Reply"))
    send(s, "quoting user")
    quote = button(row(s, "quoting user"), "Open referenced message")
    expect(quote).to_contain_text("mutable source")
    press(s, button(original, "Reply"))
    composer(s).fill("preserve this draft")
    # Another client edits and deletes the original while this tab is composing.
    path = "messages/" + original.get_attribute("data-message-id")
    s.api(path, {"body": "updated source"}, "PATCH")
    expect(quote).to_contain_text("updated source")
    expect(s.page.get_by_text("updated source", exact=True)).to_have_count(3)
    s.api(path, method="DELETE")
    expect(button(s.page, "Cancel reply")).to_have_count(0)
    expect(composer(s)).to_have_value("preserve this draft")
    expect(s.page.get_by_text("Referenced message deleted")).to_be_visible()
    press(s, button(s.page, "Send"))
    expect(row(s, "preserve this draft")).to_be_visible()
    s.reload()
    expect(s.page.get_by_text("Referenced message deleted")).to_be_visible()
    expect(button(s.page, "Open referenced message")).to_have_count(0)
