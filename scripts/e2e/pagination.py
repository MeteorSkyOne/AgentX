from playwright.sync_api import expect
from ui import api_req, navigate


def run(s):
    alice_token = s.alice_token
    base_url = s.base_url
    page = s.page
    project_id = s.project_id
    # P1 #9 + Tail-first lazy scroll pagination: 105 messages -> initial load fetches ONLY latest 30,
    # auto-scrolls to bottom, scrolling up loads older pages on demand with preserved scroll anchor,
    # and sending #106 appends in-place with ZERO refetch storm and ZERO pagination gap.
    pag_ch = api_req(
        base_url,
        f"/api/core/projects/{project_id}/channels",
        alice_token,
        method="POST",
        body={"name": "pagination", "type": "text"},
    )
    for i in range(1, 106):
        api_req(
            base_url,
            f"/api/core/conversations/channel/{pag_ch['id']}/messages",
            alice_token,
            method="POST",
            body={"body": f"PAG-MSG-{i}"},
        )

    pag_msg_gets = []

    def on_pag_request(req):
        if req.method == "GET" and f"/api/core/conversations/channel/{pag_ch['id']}/messages" in req.url:
            pag_msg_gets.append(req.url)

    page.on("request", on_pag_request)
    try:
        page.reload(wait_until="networkidle")
        navigate(page, "# pagination")
        page.get_by_text("PAG-MSG-105", exact=True).wait_for(timeout=5000)
        page.get_by_text("PAG-MSG-76", exact=True).wait_for(timeout=5000)
        # Only latest 30 messages loaded initially (single GET, older history not mounted yet)
        assert len(pag_msg_gets) == 1, f"Expected 1 initial GET for tail 30, got {len(pag_msg_gets)}: {pag_msg_gets}"
        assert page.get_by_text("PAG-MSG-75", exact=True).count() == 0, "Expected PAG-MSG-75 not yet rendered on initial tail load"

        # Verify container auto-scrolled to latest message at the bottom
        scroll_box = page.get_by_test_id("chat-scroll-container")
        style = scroll_box.evaluate("""el => {
            const css = getComputedStyle(el);
            return {width: css.scrollbarWidth, colors: css.scrollbarColor};
        }""")
        # covers: packages/web-core/src/components/chat/MessagePane.tsx
        assert style["width"] == "thin" and style["colors"].endswith("rgba(0, 0, 0, 0)"), style
        init_metrics = scroll_box.evaluate(
            "el => ({ top: el.scrollTop, height: el.scrollHeight, client: el.clientHeight })"
        )
        assert init_metrics["height"] > init_metrics["client"], f"Expected scrollable 30-msg list: {init_metrics}"
        assert init_metrics["height"] - init_metrics["top"] - init_metrics["client"] <= 120, (
            f"Expected initial auto-scroll to bottom: {init_metrics}"
        )

        # Scroll back to top -> automatically loads earlier page (46..75) and preserves scroll anchor!
        scroll_box.evaluate("el => { el.scrollTop = 0; }")
        page.get_by_text("PAG-MSG-75", exact=True).wait_for(timeout=5000)
        page.get_by_text("PAG-MSG-46", exact=True).wait_for(timeout=5000)
        after_prepend_top = scroll_box.evaluate("el => el.scrollTop")
        assert after_prepend_top > 100, f"Expected scroll anchor preserved after prepend, got scrollTop={after_prepend_top}"

        # A pointer click first scrolls the button into view, triggering automatic pagination
        # before it can be clicked. Activate it by keyboard and wait for each page boundary.
        earlier = page.get_by_role("button", name="Load earlier messages")
        for oldest in (16, 1):
            expect(earlier).to_be_enabled()
            earlier.evaluate("el => el.focus({preventScroll: true})")
            page.keyboard.press("Enter")
            expect(page.get_by_text(f"PAG-MSG-{oldest}", exact=True)).to_be_visible()
        page.get_by_text("PAG-MSG-6", exact=True).wait_for(timeout=5000)
        expect(earlier).to_have_count(0)
        expect(scroll_box.locator("[data-message-id]")).to_have_count(105)
        assert len(pag_msg_gets) == 4, f"Expected four pages for 105 messages, got {pag_msg_gets}"

        # Now send #106 -> appends in-place with ZERO extra GET refetches and ZERO gap!
        gets_before_send = len(pag_msg_gets)
        composer = page.get_by_label("Message", exact=True)
        composer.fill("PAG-MSG-106")
        page.get_by_role("button", name="Send").click()
        page.get_by_text("PAG-MSG-106", exact=True).wait_for(timeout=5000)
        page.wait_for_timeout(200)
        assert len(pag_msg_gets) == gets_before_send, (
            f"Expected 0 extra GET refetches after send, got {len(pag_msg_gets) - gets_before_send}"
        )
        assert page.get_by_text("PAG-MSG-1", exact=True).is_visible()
        assert page.get_by_text("PAG-MSG-5", exact=True).is_visible()
        assert page.get_by_text("PAG-MSG-6", exact=True).is_visible(), "Gap detected: PAG-MSG-6 disappeared!"
        assert page.get_by_text("PAG-MSG-75", exact=True).is_visible()
        assert page.get_by_text("PAG-MSG-76", exact=True).is_visible()
    finally:
        page.remove_listener("request", on_pag_request)
