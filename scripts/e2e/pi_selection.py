from actions import provider_channel, row, send
from playwright.sync_api import expect
from ui import answer_question_option


def run(s):
    path = provider_channel(s, "pi")
    send(s, "create a report")
    card = s.page.locator("[data-question-id]")
    expect(card).to_contain_text("Choose report format")
    answer_question_option(s.page, "Markdown")
    expect(row(s, "Pi selection: Markdown")).to_be_visible()
    expect(card).to_have_count(0)
    assert s.api(path)[-1]["body"] == "Pi selection: Markdown"
