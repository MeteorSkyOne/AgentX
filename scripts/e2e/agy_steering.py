"""Keep the same foreground run through AGY prompt handoffs."""

from urllib.error import HTTPError

from actions import button, expect_saved_reply, press, provider_channel, send
from playwright.sync_api import expect


def run(s):
    path = provider_channel(s, "agy")
    base = path.removesuffix("messages")
    queued = s.page.locator("[data-queue-id]")
    steer = button(queued, "Steer into current turn")

    def expect_failed_steer(status):
        expect(steer).to_be_visible()
        queue_id = queued.get_attribute("data-queue-id")
        try:
            s.api(f"{base}queue/{queue_id}/steer", {})
        except HTTPError as err:
            assert err.code == status
        else:
            raise AssertionError("Unexpected steering success")

    send(s, "hold for steer")
    expect(s.page.get_by_text("Working", exact=True)).to_be_visible()
    initial = s.api(base + "active-runs")[0]
    send(s, "reject steer")
    expect_failed_steer(400)
    # covers: plugins/runtime-agy/src/prompt-turn.ts
    assert len(s.api(base + "queue")) == 1
    press(s, button(queued, "Remove from queue"))
    expect(queued).to_have_count(0)
    send(s, "first change")
    press(s, steer)
    expect(queued).to_have_count(0)
    # covers: plugins/runtime-agy/src/session.ts plugins/runtime-agy/src/prompt-turn.ts
    expect(s.page.get_by_text("Working / first change", exact=True)).to_be_visible()
    assert s.api(base + "active-runs")[0]["runId"] == initial["runId"]
    send(s, "second change")
    press(s, steer)
    expect_saved_reply(s, "Working / first change / second change")
    # covers: plugins/runtime-agy/src/session.ts plugins/runtime-agy/src/prompt-turn.ts
    assert [m["senderType"] for m in s.api(path)] == ["user", "user", "user", "agent"]

    send(s, "hold for steer")
    expect(s.page.get_by_text("Working", exact=True)).to_be_visible()
    send(s, "lose steer")
    expect_failed_steer(504)
    # covers: plugins/runtime-agy/src/prompt-turn.ts
    expect(queued).to_have_count(0)
    send(s, "resume")
    expect_saved_reply(s, "Session restored")
    assert sum(m["body"] == "lose steer" for m in s.api(path)) == 1
