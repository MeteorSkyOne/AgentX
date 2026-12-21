import re

from playwright.sync_api import expect
from ui import api_req, navigate, open_mobile_nav


def run(s):
    alice_token = s.alice_token
    base_url = s.base_url
    page = s.page
    project_id = s.project_id
    # 5f. ThreadForum post + edit + Markdown export (?process=1) + archive
    api_req(
        base_url,
        f"/api/core/projects/{project_id}/channels",
        alice_token,
        method="POST",
        body={"name": "mfe6-forum", "type": "forum"},
    )
    page.reload(wait_until="networkidle")
    navigate(page, "Forum: mfe6-forum")
    page.get_by_label("Post title").fill("MFE6 Forum Title")
    page.get_by_label("Post body").fill("MFE6 Forum Body")
    page.get_by_role("button", name="Create post", exact=True).click()
    page.get_by_text("MFE6 Forum Body").wait_for(timeout=5000)

    # Verify post ID and message copy work even when navigator.clipboard is unavailable (HTTP).
    copy_post_btn = page.get_by_role("button", name="Copy post ID", exact=True)
    copy_post_title = copy_post_btn.get_attribute("title") or ""
    post_id_match = re.search(r"\(([^)]+)\)", copy_post_title)
    assert post_id_match is not None, f"Missing post ID in button title: {copy_post_title!r}"
    expected_post_id = post_id_match.group(1)

    page.evaluate(
        """() => {
            window.__origClipboard = navigator.clipboard;
            Object.defineProperty(navigator, "clipboard", { value: undefined, configurable: true });
        }"""
    )
    try:
        copy_post_btn.click()
        page.get_by_role("button", name="Post ID copied", exact=True).wait_for(timeout=4000)
        copied_post_id = page.evaluate("() => window.__origClipboard.readText()")
        # covers: packages/web-core/src/ui/clipboard.ts packages/web-core/src/components/shell/PostShareActions.tsx
        assert copied_post_id == expected_post_id, f"Copied post ID mismatch: {copied_post_id!r} != {expected_post_id!r}"

        msg_row = page.locator("[data-message-id]").filter(has_text="MFE6 Forum Body").first
        msg_row.hover()
        msg_row.get_by_role("button", name="Copy message", exact=True).click()
        msg_row.get_by_role("button", name="Message copied", exact=True).wait_for(timeout=4000)
        copied_msg = page.evaluate("() => window.__origClipboard.readText()")
        # covers: packages/web-core/src/ui/clipboard.ts packages/web-core/src/components/chat/MessageItems.tsx
        assert copied_msg == "MFE6 Forum Body", f"Copied message mismatch: {copied_msg!r}"
    finally:
        page.evaluate(
            """() => {
                if ("__origClipboard" in window) {
                    Object.defineProperty(navigator, "clipboard", {
                        value: window.__origClipboard,
                        configurable: true,
                    });
                    delete window.__origClipboard;
                }
            }"""
        )

    mobile = page.get_by_test_id("mobile-shell").count()
    if not mobile:
        status = page.get_by_test_id("ws-status-badge")
        settings = page.get_by_role("button", name="Toggle Agent Config", exact=True)
        expect(status).to_be_visible()
        expect(settings).to_be_visible()
        # covers[desktop]: packages/web-core/src/components/shell/ConversationHeader.tsx
        assert settings.evaluate("(el) => el.getBoundingClientRect().right") < status.bounding_box()["x"]
        gap = status.evaluate("""el => el.querySelector("svg").getBoundingClientRect().left
            - el.getBoundingClientRect().left - el.clientLeft""")
        # covers[desktop]: packages/web-core/src/components/shell/ConversationHeader.tsx
        assert 0 < gap <= 8, f"Unexpected status padding: {gap}px"
    nav = open_mobile_nav(page) if mobile else page
    posts = nav.get_by_role("button", name=re.compile("^Posts$", re.I))
    post = nav.get_by_role("button", name="MFE6 Forum Title", exact=True)
    expect(post).to_be_visible()
    posts.click()
    # covers: packages/web-core/src/components/shell/SidebarProjectTree.tsx
    expect(post).to_be_hidden()
    expect(nav.get_by_label("New post", exact=True)).to_be_visible()
    posts.click()
    # covers: packages/web-core/src/components/shell/SidebarProjectTree.tsx
    expect(post).to_be_visible()
    if mobile:
        nav.get_by_label("Close navigation").tap()
        nav.wait_for(state="detached")
    page.get_by_label("Export post as Markdown").click()
    page.get_by_label("Include thinking and tool calls").check()
    export_urls: list[str] = []
    page.on("request", lambda req: export_urls.append(req.url) if "/export" in req.url else None)
    with page.expect_download() as dl_info:
        page.get_by_role("button", name="Export", exact=True).click()
    dl = dl_info.value
    assert dl.suggested_filename.endswith(".md")
    assert any("process=1" in u for u in export_urls), f"Expected ?process=1 export request, got {export_urls}"

    page.get_by_label("Back to posts").click()
    forum_sec = page.locator('section[aria-label="Threads"]')
    forum_sec.get_by_text("MFE6 Forum Title").wait_for(timeout=5000)
    forum_sec.get_by_label("Edit post").first.click()
    forum_sec.locator('input[value="MFE6 Forum Title"]').fill("MFE6 Forum Title Edited")
    forum_sec.get_by_label("Save post").first.click()
    forum_sec.get_by_text("MFE6 Forum Title Edited").wait_for(timeout=5000)

    # ProjectSearchDialog: search forum post title & jump to it
    navigate(page, "# alice-secret")
    navigate(page, "Search projects")
    search_dlg_input = page.get_by_label("Search threads and messages")
    search_dlg_input.wait_for(timeout=5000)
    search_dlg_input.fill("MFE6 Forum Title Edited")
    page.get_by_role("dialog").get_by_text("MFE6 Forum Title Edited").first.click()
    page.get_by_text("MFE6 Forum Body").wait_for(timeout=5000)
    page.get_by_label("Back to posts").click()

    page.once("dialog", lambda d: d.accept())
    forum_sec.get_by_label("Archive post").first.click()
    forum_sec.get_by_text("MFE6 Forum Title Edited").wait_for(state="detached", timeout=5000)
