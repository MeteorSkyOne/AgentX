from ui import (
    api_req,
    expect_all_visible_buttons_in_viewport,
    expect_no_horizontal_overflow,
    open_mobile_nav,
    wait_until,
)


def run(s):
    base_url = s.base_url
    composer = s.composer
    forum_ch = s.forum_ch
    messages_pane = s.messages_pane
    page = s.page
    token = s.token
    # 5. Forum channel with long post title + Thread view (header & secondary thread bar!)
    long_post_title = "Very Long Mobile Forum Thread Title To Verify Zero Overflow And Clipping"
    api_req(
        base_url,
        f"/api/core/channels/{forum_ch['id']}/threads",
        token,
        method="POST",
        body={"title": long_post_title, "body": "initial forum post body"},
    )
    nav = open_mobile_nav(page)
    nav.get_by_role("button", name="forum-ideas", exact=False).first.click()
    wait_until(lambda: page.get_by_test_id("mobile-nav-drawer").count() == 0, timeout_s=4.0, desc="drawer closed on forum select")
    threads_section = page.get_by_label("Threads")
    threads_section.wait_for(timeout=6000)
    threads_section.get_by_text(long_post_title, exact=False).wait_for(timeout=6000)
    expect_no_horizontal_overflow(page, "mobile-forum-list")
    expect_all_visible_buttons_in_viewport(page, 'section[aria-label="Threads"]', "mobile-forum-list-buttons")

    # Create a second post via composer on mobile & open it
    new_post_title = "Mobile Created Forum Post With Long Descriptive Heading"
    page.get_by_label("Post title").fill(new_post_title)
    page.get_by_label("Post body").fill("hello from mobile forum composer")
    page.get_by_role("button", name="Create post").click()
    page.get_by_test_id("mobile-thread-bar").wait_for(timeout=8000)
    messages_pane.get_by_text("hello from mobile forum composer", exact=True).first.wait_for(timeout=8000)

    # Verify main header heading is visible and NOT crushed to 0px, and all buttons fit in 390px!
    header_h1 = page.locator('[data-testid="mobile-shell"] > header h1')
    h1_box = header_h1.bounding_box()
    assert h1_box is not None and h1_box["width"] > 40, f"Thread header title crushed: {h1_box}"
    expect_all_visible_buttons_in_viewport(page, '[data-testid="mobile-shell"] > header', "mobile-thread-header")
    expect_all_visible_buttons_in_viewport(page, '[data-testid="mobile-thread-bar"]', "mobile-thread-bar")
    expect_no_horizontal_overflow(page, "mobile-forum-thread")

    # Edit post title via secondary bar
    page.get_by_test_id("mobile-thread-bar").get_by_role("button", name="Edit post").click()
    edit_dlg = page.get_by_role("dialog", name="Edit post")
    edit_dlg.wait_for(timeout=4000)
    edit_dlg.get_by_label("Thread title").fill("Edited Mobile Post Title")
    edit_dlg.get_by_role("button", name="Save post", exact=True).click()
    wait_until(lambda: "Edited Mobile Post Title" in (header_h1.text_content() or ""), timeout_s=5.0, desc="thread title updated")

    # Back to posts button returns to forum list
    page.get_by_role("button", name="Back to posts").click()
    page.get_by_label("Threads").wait_for(timeout=5000)
    expect_no_horizontal_overflow(page, "mobile-back-to-posts")

    # Switch back to general text channel for remaining tests
    nav = open_mobile_nav(page)
    nav.get_by_role("button", name="general-mobile", exact=False).first.click()
    wait_until(lambda: page.get_by_test_id("mobile-nav-drawer").count() == 0, timeout_s=4.0, desc="drawer closed on general select")
    composer.wait_for(timeout=6000)
