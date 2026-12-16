from ui import expect_no_horizontal_overflow, open_mobile_nav, wait_until


def run(s):
    page = s.page
    # 9. Mobile Plugin views (Metrics, Tasks, Roadmap, Diagrams)
    for view_name in ("Metrics", "Tasks", "Roadmap"):
        nav = open_mobile_nav(page)
        nav.get_by_role("button", name=view_name, exact=True).first.click()
        wait_until(lambda: page.get_by_test_id("mobile-nav-drawer").count() == 0, timeout_s=4.0, desc=f"drawer closed for {view_name}")
        page.wait_for_timeout(300)
        expect_no_horizontal_overflow(page, f"mobile-plugin-{view_name.lower()}")

    nav = open_mobile_nav(page)
    tools_btn = nav.get_by_role("button", name="Tools", exact=True).first
    if tools_btn.is_visible():
        tools_btn.click()
    nav.get_by_role("button", name="Diagrams", exact=True).first.click()
    wait_until(lambda: page.get_by_test_id("mobile-nav-drawer").count() == 0, timeout_s=4.0, desc="drawer closed for Diagrams")
    page.wait_for_timeout(300)
    expect_no_horizontal_overflow(page, "mobile-plugin-diagrams")
