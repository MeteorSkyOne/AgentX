from ui import (
    expect_all_visible_buttons_in_viewport,
    expect_in_viewport,
    expect_no_horizontal_overflow,
    open_mobile_nav,
)


def run(s):
    s.api("channels/"+s.forum_ch["id"]+"/threads", {"title":"Edited Mobile Post Title"})
    page = s.page
    # 10. Narrow Android viewport (360x740) stress check across chat, forum thread & drawer
    page.set_viewport_size({"width": 360, "height": 740})
    page.wait_for_timeout(300)
    nav = open_mobile_nav(page)
    expect_in_viewport(nav.get_by_role("button", name="Close navigation"), "android-360-drawer-close")
    expect_all_visible_buttons_in_viewport(page, '[data-testid="mobile-nav-drawer"]', "android-360-drawer")
    nav.get_by_role("button", name="forum-ideas", exact=False).first.click()
    page.get_by_label("Threads").wait_for(timeout=5000)
    expect_no_horizontal_overflow(page, "android-360-forum-list")
    expect_all_visible_buttons_in_viewport(page, 'section[aria-label="Threads"]', "android-360-forum-buttons")
    page.get_by_label("Threads").get_by_text("Edited Mobile Post Title").first.click()
    page.get_by_test_id("mobile-thread-bar").wait_for(timeout=5000)
    h1_360 = page.locator('[data-testid="mobile-shell"] > header h1').bounding_box()
    assert h1_360 is not None and h1_360["width"] > 30, f"360px thread title crushed: {h1_360}"
    expect_all_visible_buttons_in_viewport(page, '[data-testid="mobile-shell"] > header', "android-360-thread-header")
    expect_all_visible_buttons_in_viewport(page, '[data-testid="mobile-thread-bar"]', "android-360-thread-bar")
    expect_no_horizontal_overflow(page, "android-360-thread")
