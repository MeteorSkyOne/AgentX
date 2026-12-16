import json

from ui import expect_all_visible_buttons_in_viewport, expect_no_horizontal_overflow


def run(s):
    base_url = s.base_url
    browser = s.browser
    console_errors = s.console_errors
    offline_route = s.offline_route
    page_errors = s.page_errors
    token = s.token
    # 11. Live Desktop (1280x800) <-> Mobile (390x844) browser mode switching
    ctx2 = browser.new_context(viewport={"width": 1280, "height": 800})
    ctx2.route("**/*", offline_route)
    ctx2.add_init_script(f"localStorage.setItem('agentx_v2_token', {json.dumps(token)});")
    page2 = ctx2.new_page()
    page2.on("pageerror", lambda err: page_errors.append(f"[switch] {err}"))
    page2.on(
        "console",
        lambda msg: console_errors.append(f"[switch] {msg.text}") if msg.type == "error" else None,
    )
    page2.goto(base_url, wait_until="networkidle")
    page2.get_by_test_id("desktop-shell").wait_for(timeout=8000)
    assert page2.get_by_test_id("mobile-shell").count() == 0

    # Switch desktop browser -> mobile mode (390x844)
    page2.set_viewport_size({"width": 390, "height": 844})
    page2.get_by_test_id("mobile-shell").wait_for(timeout=5000)
    assert page2.get_by_test_id("desktop-shell").count() == 0
    expect_no_horizontal_overflow(page2, "desktop-to-mobile-switch")
    expect_all_visible_buttons_in_viewport(page2, '[data-testid="mobile-shell"] > header', "desktop-to-mobile-header")

    # Switch mobile -> desktop (1280x800)
    page2.set_viewport_size({"width": 1280, "height": 800})
    page2.get_by_test_id("desktop-shell").wait_for(timeout=5000)
    assert page2.get_by_test_id("mobile-shell").count() == 0
    ctx2.close()
