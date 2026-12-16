from actions import provider_channel, row, send
from playwright.sync_api import expect
from ui import answer_question_option


def run(s):
    path = provider_channel(s, "agy")
    for option, result in (("Deny", "deny"), ("Allow", "accept")):
        send(s, "read docs " + option)
        card = s.page.locator("[data-question-id]")
        expect(card).to_have_count(1)
        answer_question_option(s.page, option)
        expect(row(s, "Decision: " + result)).to_be_visible()
        expect(card).to_have_count(0)
    assert [m["body"] for m in s.api(path) if m["senderType"] == "agent"] == ["Decision: deny", "Decision: accept"]
