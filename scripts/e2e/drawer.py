from ui import (
    expect_all_visible_buttons_in_viewport,
    expect_in_viewport,
    expect_no_horizontal_overflow,
    open_mobile_nav,
    wait_until,
)


def run(s):
    page = s.page
    # 4. Mobile nav drawer with dense/long names, fixed header/footer, light mode, Project settings & Create channel
    nav = open_mobile_nav(page)
    expect_in_viewport(nav.get_by_test_id("mobile-nav-header"), "drawer-header")
    expect_in_viewport(nav.get_by_role("button", name="Close navigation"), "drawer-close-btn")
    expect_in_viewport(nav.get_by_test_id("mobile-nav-footer"), "drawer-footer")
    expect_all_visible_buttons_in_viewport(page, '[data-testid="mobile-nav-drawer"]', "drawer-all-buttons")

    # Toggle to light mode & verify scroll keeps header and footer fixed
    nav.get_by_role("button", name="Switch to light mode").click()
    wait_until(
        lambda: not page.evaluate("() => document.documentElement.classList.contains('dark')"),
        timeout_s=4.0,
        desc="light theme applied",
    )
    nav_scroll_vp = nav.get_by_test_id("mobile-nav-scroll").locator('[data-slot="scroll-area-viewport"]')
    scroll_metrics = nav_scroll_vp.evaluate("el => ({ sh: el.scrollHeight, ch: el.clientHeight })")
    assert scroll_metrics["sh"] > scroll_metrics["ch"], f"Drawer should scroll with dense items: {scroll_metrics}"
    nav_scroll_vp.evaluate("el => { el.scrollTop = el.scrollHeight; }")
    assert nav_scroll_vp.evaluate("el => el.scrollTop") > 0
    expect_in_viewport(nav.get_by_test_id("mobile-nav-header"), "drawer-header-after-scroll")
    expect_in_viewport(nav.get_by_role("button", name="Close navigation"), "drawer-close-after-scroll")
    expect_in_viewport(nav.get_by_test_id("mobile-nav-footer"), "drawer-footer-after-scroll")
    expect_in_viewport(nav.get_by_role("button", name="Account settings"), "drawer-footer-settings")
    expect_in_viewport(nav.get_by_role("button", name="Switch to dark mode"), "drawer-footer-theme")
    expect_in_viewport(nav.get_by_role("button", name="Sign Out"), "drawer-footer-signout")
    nav.get_by_role("button", name="Switch to dark mode").click()

    # Project settings from drawer -> closes drawer and opens Project settings dialog
    nav.get_by_role("button", name="Project settings").click()
    wait_until(lambda: page.get_by_test_id("mobile-nav-drawer").count() == 0, timeout_s=4.0, desc="drawer closed for project settings")
    prj_dialog = page.get_by_role("dialog", name="Project settings")
    prj_dialog.wait_for(timeout=4000)
    expect_no_horizontal_overflow(page, "mobile-project-settings")
    prj_dialog.get_by_role("button", name="Cancel").click()
    wait_until(lambda: page.get_by_role("dialog", name="Project settings").count() == 0, timeout_s=4.0, desc="project settings closed")

    # Create channel from mobile drawer -> closes drawer automatically
    nav = open_mobile_nav(page)
    nav.get_by_role("button", name="Create channel").click()
    ch_dialog = page.get_by_role("dialog", name="Create channel")
    ch_dialog.wait_for(timeout=4000)
    ch_dialog.get_by_label("Channel name").fill("mobile-created-ch")
    ch_dialog.get_by_role("button", name="Create channel", exact=True).click()
    wait_until(lambda: page.get_by_role("dialog", name="Create channel").count() == 0, timeout_s=5.0, desc="channel dialog closed")
    wait_until(lambda: page.get_by_test_id("mobile-nav-drawer").count() == 0, timeout_s=5.0, desc="drawer closed after channel create")
    expect_no_horizontal_overflow(page, "mobile-after-channel-create")
