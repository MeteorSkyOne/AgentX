from actions import button, press, row, send, solo
from playwright.sync_api import expect


def run(s):
    path = solo(s)
    send(s, "[ask] wait for cancel")
    s.page.locator("[data-question-id]").wait_for()
    send(s, "do not deliver")
    expect(s.page.locator("[data-queue-id]")).to_have_count(1)
    s.page.once("dialog", lambda d: d.accept())
    press(s, button(row(s, "do not deliver"), "Delete message"))
    expect(s.page.locator("[data-queue-id]")).to_have_count(0)
    send(s, "also cancel")
    expect(s.page.locator("[data-queue-id]")).to_have_count(1)
    send(s, "/stop")
    expect(s.page.locator("[data-question-id]")).to_have_count(0)
    expect(s.page.locator("[data-queue-id]")).to_have_count(0)
    send(s, "new after stop")
    expect(row(s, "Fake reply: new after stop")).to_be_visible()
    assert [m["body"] for m in s.api(path) if m["senderType"] == "agent"] == ["Fake reply: new after stop"]
