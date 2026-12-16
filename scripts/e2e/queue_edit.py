from actions import button, press, row, send, solo
from playwright.sync_api import expect
from ui import answer_question_option


def run(s):
    path = solo(s)
    send(s, "[ask] hold the slot")
    s.page.locator("[data-question-id]").wait_for()
    send(s, "queued original")
    queued = s.page.locator("[data-queue-id]")
    expect(queued).to_contain_text("queued original")
    press(s, button(row(s, "queued original"), "Edit message"))
    s.page.get_by_label("Message body", exact=True).fill("updated in queue")
    press(s, button(s.page, "Save"))
    expect(queued).to_contain_text("updated in queue")
    send(s, "remove pending")
    expect(queued).to_have_count(2)
    press(s, button(queued.filter(has_text="remove pending"), "Remove from queue"))
    expect(queued).to_have_count(1)
    expect(row(s, "remove pending")).to_have_count(0)
    s.reload()
    expect(queued).to_contain_text("updated in queue")
    answer_question_option(s.page)
    expect(row(s, "Fake reply: updated in queue")).to_be_visible()
    expect(queued).to_have_count(0)
    assert [m["body"] for m in s.api(path)] == [
        "[ask] hold the slot",
        "updated in queue",
        "Fake received answer: proceed",
        "Fake reply: updated in queue",
    ]
