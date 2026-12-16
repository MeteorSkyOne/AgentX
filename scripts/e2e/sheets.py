from ui import (
    expect_in_viewport,
    expect_no_horizontal_overflow,
    open_mobile_nav,
    wait_until,
)


def run(s):
    page = s.page
    # 6. Mobile full-screen sheets: Members, Agent Config, Account Settings
    page.get_by_role("button", name="Toggle Members").click()
    page.get_by_role("heading", name="Members & Context").wait_for(timeout=5000)
    page.get_by_role("dialog").get_by_text("Fake Agent").first.wait_for(timeout=5000)
    expect_in_viewport(page.get_by_role("button", name="Close sheet"), "members-close-btn")
    expect_no_horizontal_overflow(page, "mobile-members-sheet")
    page.get_by_role("button", name="Close sheet").click()
    wait_until(lambda: page.get_by_role("heading", name="Members & Context").count() == 0, timeout_s=4.0, desc="members closed")

    page.get_by_role("button", name="Toggle Agent Config").click()
    page.get_by_role("heading", name="Agent Config").wait_for(timeout=5000)
    page.get_by_role("dialog").get_by_text("Fake Agent").first.wait_for(timeout=5000)
    expect_in_viewport(page.get_by_role("button", name="Close sheet"), "agent-close-btn")
    expect_no_horizontal_overflow(page, "mobile-agent-sheet")
    page.get_by_role("button", name="Close sheet").click()
    wait_until(lambda: page.get_by_role("heading", name="Agent Config").count() == 0, timeout_s=4.0, desc="agent sheet closed")

    nav = open_mobile_nav(page)
    nav.get_by_role("button", name="Account settings").click()
    acct_dlg = page.get_by_role("dialog")
    acct_dlg.get_by_text("Account & Workspace Settings").wait_for(timeout=5000)
    expect_no_horizontal_overflow(page, "mobile-account-settings")
    page.keyboard.press("Escape")
    wait_until(lambda: page.get_by_text("Account & Workspace Settings").count() == 0, timeout_s=4.0, desc="account settings closed")
