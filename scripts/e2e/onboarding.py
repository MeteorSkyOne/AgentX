from actions import button, press, send
from playwright.sync_api import expect
from ui import expect_no_horizontal_overflow, open_mobile_nav


def run(s):
    page, base_url, setup_token = s.page, s.base_url, s.setup_token
    # 1. Viewport meta & Initial Setup on mobile (390x844)
    resp = page.goto(base_url, wait_until="networkidle")
    assert resp is not None and resp.status == 200
    viewport_meta = page.evaluate(
        """() => document.querySelector('meta[name="viewport"]')?.getAttribute('content') || ''"""
    )
    assert "viewport-fit=cover" in viewport_meta, f"Missing viewport-fit=cover: {viewport_meta}"

    page.get_by_text("AgentX v2 Initial Setup").wait_for(timeout=5000)
    expect_no_horizontal_overflow(page, "initial-setup")
    page.locator('input[name="setupToken"]').fill(setup_token)
    page.locator('input[name="orgName"]').fill("Mobile Org")
    page.locator('input[name="displayName"]').fill("Mobile Admin")
    page.locator('input[name="username"]').fill("admin")
    page.locator('input[name="password"]').fill("mobilepass123")
    page.get_by_role("button", name="Create Admin & Start").click()

    page.get_by_test_id("mobile-shell").wait_for(timeout=8000)
    assert page.get_by_test_id("desktop-shell").count() == 0
    expect_no_horizontal_overflow(page, "post-setup-empty")

    token = page.evaluate("() => localStorage.getItem('agentx_v2_token')")
    assert token

    press(s, button(open_mobile_nav(page), "Create project"))
    dialog = page.get_by_role("dialog", name="Create project")
    dialog.get_by_label("Project name").fill("First project")
    dialog.get_by_label("Workspace path").fill(s.alice_ws_path)
    press(s, button(dialog, "Create project"))
    expect(dialog).to_be_hidden()
    drawer = page.get_by_test_id("mobile-nav-drawer")
    if not drawer.is_visible():
        open_mobile_nav(page)
    press(s, button(drawer, "Create channel"))
    channel = page.get_by_role("dialog", name="Create channel")
    channel.get_by_label("Channel name").fill("welcome")
    press(s, button(channel, "Create channel"))
    with page.expect_response(lambda r: r.request.method == "POST" and r.url.endswith("/messages")) as saved:
        send(s, "**First mobile message**")
    assert saved.value.ok
    # Plain text is also visible in the Suspense fallback. Reloading there
    # interrupts the first lazy Markdown import on WebKit.
    message = page.get_by_test_id("message-body").locator("strong")
    expect(message).to_be_visible()
    expect(message).to_have_text("First mobile message")
    s.reload()
    expect(message).to_be_visible()
    expect(message).to_have_text("First mobile message")
