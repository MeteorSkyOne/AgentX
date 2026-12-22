from actions import expect_saved_reply
from ui import answer_question_option, navigate


def run(s):
    bot1 = s.bot1
    bot2 = s.bot2
    page = s.page
    s.reload(wait_until="networkidle")
    navigate(page, "# dual-agents")

    composer = page.get_by_label("Message", exact=True)
    composer.fill("[ask] dual question")
    page.get_by_role("button", name="Send").click()
    page.locator(f'button[aria-label="Cancel {bot1["id"]}"]').wait_for(timeout=5000)
    page.locator(f'button[aria-label="Cancel {bot2["id"]}"]').wait_for(timeout=5000)

    # Cancel ONLY bot1
    page.locator(f'button[aria-label="Cancel {bot1["id"]}"]').click()
    page.locator(f'button[aria-label="Cancel {bot1["id"]}"]').wait_for(
        state="detached", timeout=5000
    )
    # bot2 must STILL be active and have its question card!
    assert page.locator(f'button[aria-label="Cancel {bot2["id"]}"]').is_visible()
    answer_question_option(page, "proceed")
    expect_saved_reply(s, "Fake received answer: proceed")
