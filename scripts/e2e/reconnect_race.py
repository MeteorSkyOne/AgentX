import threading
import time

from actions import expect_saved_reply
from ui import answer_question_option, api_req, navigate


def run(s):
    alice_token = s.alice_token
    base_url = s.base_url
    bot1 = s.bot1
    bot2 = s.bot2
    page = s.page
    project_id = s.project_id
    # P1 #2 (R4): Multi-agent WS reconnect with 250ms delayed snapshot (Scenario A & Scenario B)
    multi_ch = api_req(
        base_url,
        f"/api/core/projects/{project_id}/channels",
        alice_token,
        method="POST",
        body={"name": "ws-multi-reconnect", "type": "text"},
    )
    api_req(
        base_url,
        f"/api/core/channels/{multi_ch['id']}/members",
        alice_token,
        method="PUT",
        body={"members": [{"agentId": bot1["id"]}, {"agentId": bot2["id"]}]},
    )
    page.reload(wait_until="networkidle")
    navigate(page, "# ws-multi-reconnect")
    page.wait_for_timeout(200)

    snapshot_ctrl: dict[str, object] = {
        "delay": False,
        "on_first_hit": None,
        "triggered": False,
    }

    def handle_delayed_snapshot(route):
        if not snapshot_ctrl["delay"]:
            route.continue_()
            return
        fetched = route.fetch()
        if not snapshot_ctrl["triggered"]:
            snapshot_ctrl["triggered"] = True
            cb = snapshot_ctrl["on_first_hit"]
            if callable(cb):
                threading.Thread(target=cb, daemon=True).start()
        time.sleep(0.25)
        route.fulfill(response=fetched)

    page.route(
        f"**/api/core/conversations/channel/{multi_ch['id']}/active-runs",
        handle_delayed_snapshot,
    )
    page.route(
        f"**/api/core/conversations/channel/{multi_ch['id']}/input-requests",
        handle_delayed_snapshot,
    )

    # Scenario A: offline cancel old question + live new question arrives during 250ms delayed reconnect snapshot
    api_req(
        base_url,
        f"/api/core/conversations/channel/{multi_ch['id']}/messages",
        alice_token,
        method="POST",
        body={"body": "[ask] @bot1 old-q-a"},
    )
    page.locator('[data-testid="question-body"]', has_text="old-q-a").wait_for(timeout=5000)
    page.locator(f'button[aria-label="Cancel {bot1["id"]}"]').wait_for(timeout=5000)

    # Arm delayed snapshot + concurrent live bot2 question, then drop WS and cancel bot1 offline
    snapshot_ctrl["delay"] = True
    snapshot_ctrl["triggered"] = False
    snapshot_ctrl["on_first_hit"] = lambda: api_req(
        base_url,
        f"/api/core/conversations/channel/{multi_ch['id']}/messages",
        alice_token,
        method="POST",
        body={"body": "[ask] @bot2 new-q-a"},
    )
    page.evaluate("() => { for (const s of window.__testSockets) { try { s.close(4000, 'sim_drop_a'); } catch {} } }")
    api_req(
        base_url,
        f"/api/core/conversations/channel/{multi_ch['id']}/cancel",
        alice_token,
        method="POST",
        body={"agentId": bot1["id"]},
    )
    # Wait for live new-q-a AND delayed snapshot completion -> old-q-a MUST be gone, new-q-a MUST remain!
    page.locator('[data-testid="question-body"]', has_text="new-q-a").wait_for(timeout=5000)
    page.locator('[data-testid="question-body"]', has_text="old-q-a").wait_for(state="detached", timeout=5000)
    page.locator(f'button[aria-label="Cancel {bot1["id"]}"]').wait_for(
        state="detached", timeout=5000
    )
    page.wait_for_timeout(350)
    assert page.locator('[data-testid="question-body"]', has_text="old-q-a").count() == 0, "Scenario A: stale old-q-a remained!"
    assert page.locator('[data-testid="question-body"]', has_text="new-q-a").count() == 1, "Scenario A: live new-q-a missing!"
    assert page.get_by_role("button", name="proceed").count() == 1, "Scenario A: expected exactly 1 pending question!"
    assert page.locator(f'button[aria-label="Cancel {bot2["id"]}"]').count() == 1
    snapshot_ctrl["delay"] = False
    answer_question_option(page, "proceed")
    expect_saved_reply(s, "Fake received answer: proceed")

    # Scenario B: offline bot1 asks question + while 250ms reconnect snapshot is in flight, bot2 asks via live WS
    snapshot_ctrl["delay"] = True
    snapshot_ctrl["triggered"] = False
    snapshot_ctrl["on_first_hit"] = lambda: api_req(
        base_url,
        f"/api/core/conversations/channel/{multi_ch['id']}/messages",
        alice_token,
        method="POST",
        body={"body": "[ask] @bot2 live-bot2-b"},
    )
    page.evaluate("() => { for (const s of window.__testSockets) { try { s.close(4000, 'sim_drop_b'); } catch {} } }")
    api_req(
        base_url,
        f"/api/core/conversations/channel/{multi_ch['id']}/messages",
        alice_token,
        method="POST",
        body={"body": "[ask] @bot1 offline-bot1-b"},
    )
    # Wait for BOTH offline bot1 AND live bot2 questions to be rendered simultaneously!
    page.locator('[data-testid="question-body"]', has_text="offline-bot1-b").wait_for(timeout=5000)
    page.locator('[data-testid="question-body"]', has_text="live-bot2-b").wait_for(timeout=5000)
    page.locator(f'button[aria-label="Cancel {bot1["id"]}"]').wait_for(timeout=5000)
    page.locator(f'button[aria-label="Cancel {bot2["id"]}"]').wait_for(timeout=5000)
    page.wait_for_timeout(350)
    assert page.locator('[data-testid="question-body"]', has_text="offline-bot1-b").count() == 1, "Scenario B: bot1 question dropped!"
    assert page.locator('[data-testid="question-body"]', has_text="live-bot2-b").count() == 1, "Scenario B: bot2 question dropped!"
    assert page.get_by_role("button", name="proceed").count() == 2, "Scenario B: expected exactly 2 pending questions!"
    snapshot_ctrl["delay"] = False
    api_req(
        base_url,
        f"/api/core/conversations/channel/{multi_ch['id']}/cancel",
        alice_token,
        method="POST",
        body={},
    )
    page.locator('[data-testid="question-body"]', has_text="offline-bot1-b").wait_for(state="detached", timeout=5000)
    page.locator('[data-testid="question-body"]', has_text="live-bot2-b").wait_for(state="detached", timeout=5000)
