from actions import expect_saved_reply
from ui import answer_question_option, api_req, navigate


def run(s):
    alice_token = s.alice_token
    base_url = s.base_url
    bot1 = s.bot1
    page = s.page
    project_id = s.project_id
    # P1 #8: WebSocket disconnect -> missed InputRequest -> automatic reconnect recovers card!
    ws_ch = api_req(
        base_url,
        f"/api/core/projects/{project_id}/channels",
        alice_token,
        method="POST",
        body={"name": "ws-reconnect", "type": "text"},
    )
    api_req(
        base_url,
        f"/api/core/channels/{ws_ch['id']}/members",
        alice_token,
        method="PUT",
        body={"members": [{"agentId": bot1["id"]}]},
    )
    page.reload(wait_until="networkidle")
    navigate(page, "# ws-reconnect")
    page.wait_for_timeout(200)

    # Close active WS client-side to force reconnect window, immediately send [ask] via API
    page.evaluate("() => { for (const s of window.__testSockets) { try { s.close(4000, 'sim_drop'); } catch {} } }")
    api_req(
        base_url,
        f"/api/core/conversations/channel/{ws_ch['id']}/messages",
        alice_token,
        method="POST",
        body={"body": "[ask] missed-while-offline"},
    )
    # Without manual page reload, automatic WS reconnect must recover the pending question!
    page.get_by_text("missed-while-offline", exact=True).wait_for(timeout=5000)
    answer_question_option(page, "proceed")
    expect_saved_reply(s, "Fake received answer: proceed")

    # P1 #4 (R3) Reverse reconnect: question visible -> disconnect WS -> cancel via HTTP -> auto-reconnect clears both buttons!
    composer = page.get_by_label("Message", exact=True)
    composer.fill("[ask] cancel-while-offline")
    page.get_by_role("button", name="Send").click()
    page.get_by_text("cancel-while-offline", exact=True).wait_for(timeout=5000)
    page.locator(f'button[aria-label="Cancel {bot1["id"]}"]').wait_for(timeout=5000)

    page.evaluate("() => { for (const s of window.__testSockets) { try { s.close(4000, 'sim_drop_2'); } catch {} } }")
    api_req(
        base_url,
        f"/api/core/conversations/channel/{ws_ch['id']}/cancel",
        alice_token,
        method="POST",
        body={},
    )
    page.get_by_text("cancel-while-offline", exact=True).wait_for(
        state="detached", timeout=5000
    )
    page.locator(f'button[aria-label="Cancel {bot1["id"]}"]').wait_for(
        state="detached", timeout=5000
    )
    assert page.get_by_role("button", name="proceed").count() == 0
