import os
from pathlib import Path

from actions import button, press
from playwright.sync_api import expect
from ui import (
    expect_no_horizontal_overflow,
    hold_workspace_save,
    wait_until,
    ws_monaco_fill,
    ws_monaco_text,
    ws_monaco_wait,
)


def run(s):
    composer = s.composer
    messages_pane = s.messages_pane
    page = s.page
    ws_dir = s.ws_dir
    crlf = Path(ws_dir, "win.txt")
    crlf.write_bytes(b"\xef\xbb\xbfhello\r\nworld\r\n")
    latin = Path(ws_dir, "latin.txt")
    latin.write_bytes(b"caf\xe9\n")
    # 7. Mobile Workspace Files overlay: tree -> Monaco edit/save -> collapsed header -> back to tree -> close
    #    AND direct chat file-link navigation straight to mobile editor at line:col!
    page.get_by_role("button", name="Toggle Workspace Files").click()
    files_view = page.get_by_test_id("workspace-files-view")
    files_view.wait_for(timeout=6000)
    assert page.get_by_role("button", name="Close sheet").count() == 0, (
        "Files overlay should not render duplicate Close sheet header"
    )
    expect_no_horizontal_overflow(page, "mobile-files-tree")

    # Check the real saved bytes independently from Monaco's normalized display.
    press(s, page.get_by_test_id("ws-entry-latin.txt"))
    expect(files_view.get_by_test_id("ws-file-readonly")).to_contain_text("Unsupported text encoding")
    expect(button(files_view, "Save")).to_have_count(0)
    assert latin.read_bytes() == b"caf\xe9\n"
    press(s, button(files_view, "File tree"))
    press(s, page.get_by_test_id("ws-entry-win.txt"))
    ws_monaco_wait(page)
    # A late response must not acknowledge a draft edited while the request was pending.
    dirty = files_view.get_by_test_id("ws-file-tab-win.txt").get_by_role("status", name="Unsaved changes")
    ws_monaco_fill(page, "first")
    with hold_workspace_save(page, "win.txt", "first"):
        ws_monaco_fill(page, "hello\nworld\n")
        expect(dirty).to_have_count(0)
    expect(dirty).to_have_count(1)
    # covers: plugins/workspace-files/src/web/useWorkspaceTabsState.ts
    expect(page.get_by_text("Saved win.txt", exact=True)).to_have_count(0)
    assert crlf.read_bytes() == b"\xef\xbb\xbffirst"
    ws_monaco_fill(page, "changed\nworld\n")
    press(s, button(files_view, "Save"))
    wait_until(lambda: crlf.read_bytes() == b"\xef\xbb\xbfchanged\r\nworld\r\n", desc="preserved BOM and CRLF")
    press(s, button(files_view, "File tree"))

    # Open docs/mobile.md from tree
    files_view.get_by_text("docs", exact=True).click()
    files_view.get_by_text("mobile.md", exact=True).click()
    ws_monaco_wait(page)
    wait_until(
        lambda: "mobile project file" in ws_monaco_text(page), timeout_s=8.0, desc="mobile.md loaded in monaco"
    )
    expect_no_horizontal_overflow(page, "mobile-files-editor")

    ws_monaco_fill(page, "mobile project file edited")
    files_view.get_by_role("button", name="Save", exact=False).click()
    wait_until(
        lambda: (
            open(os.path.join(ws_dir, "docs", "mobile.md"), encoding="utf-8").read().strip()
            == "mobile project file edited"
        ),
        timeout_s=6.0,
        desc="mobile.md saved to disk",
    )

    # Collapse editor path bar -> File tree button must STILL be accessible
    files_view.get_by_role("button", name="Hide file path bar").click()
    files_view.get_by_role("button", name="File tree").wait_for(timeout=4000)
    files_view.get_by_role("button", name="File tree").click()
    files_view.get_by_text("docs", exact=True).wait_for(timeout=4000)

    # Close overlay back to chat
    files_view.get_by_role("button", name="Close files overlay").click()
    wait_until(
        lambda: page.get_by_test_id("workspace-files-view").count() == 0,
        timeout_s=4.0,
        desc="files overlay closed",
    )

    # Send a message with a workspace file link -> clicking it must jump DIRECTLY to the editor pane on mobile!
    link_target = "docs/mobile-link.ts:3:5"
    composer.fill(f"Open {link_target}.")
    page.get_by_role("button", name="Send").click()
    link_btn = messages_pane.get_by_role("button", name=f"Open {link_target}").last
    link_btn.wait_for(timeout=8000)
    link_btn.click()

    files_view.wait_for(timeout=6000)
    ws_monaco_wait(page)
    wait_until(
        lambda: "let selectedColumn = 5;" in ws_monaco_text(page),
        timeout_s=8.0,
        desc="chat file link opened directly in mobile editor",
    )
    assert files_view.get_by_test_id("ws-selected-file-path").text_content() == "docs/mobile-link.ts"
    expect_no_horizontal_overflow(page, "mobile-files-chat-link")
    files_view.get_by_role("button", name="Close files overlay").click()
    wait_until(
        lambda: page.get_by_test_id("workspace-files-view").count() == 0,
        timeout_s=4.0,
        desc="files overlay closed after link",
    )
