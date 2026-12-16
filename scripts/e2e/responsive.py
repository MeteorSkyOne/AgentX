def run(s):
    page = s.page
    # 6. Mobile (390x844) responsive shell + MobileNavDrawer + Sheet
    page.set_viewport_size({"width": 390, "height": 844})
    page.get_by_test_id("mobile-shell").wait_for(timeout=5000)
    page.get_by_label("Navigation").click()
    page.get_by_test_id("mobile-nav-drawer").wait_for(timeout=5000)
    page.get_by_test_id("mobile-nav-drawer").get_by_role("button", name="# alice-secret", exact=True).click()
    page.get_by_test_id("mobile-nav-drawer").wait_for(state="detached", timeout=5000)
    page.get_by_label("Toggle Terminal Dock").click()
    page.get_by_test_id("terminal-dock-body").wait_for(timeout=5000)
    page.get_by_label("Close sheet").wait_for(timeout=5000)
    page.get_by_label("Close sheet").click()
    page.set_viewport_size({"width": 1440, "height": 900})
    page.get_by_test_id("desktop-shell").wait_for(timeout=5000)
