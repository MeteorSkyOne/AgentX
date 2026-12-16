from pathlib import Path

from actions import button, press
from playwright.sync_api import expect


def run(s):
    root, page = Path(s.alice_ws_path), s.page
    (root / "original.txt").write_text("exact bytes 中文\n")
    (root / ".hidden").write_text("hidden")
    press(s, button(page, "Toggle Workspace Files"))

    def entry(name):
        return page.get_by_test_id("ws-entry-" + name)

    def menu(name, action):
        item = entry(name)
        if s.mobile:
            # Chromium touch long press, including the native contextmenu event.
            item.tap(trial=True)
            box = item.bounding_box()
            client = page.context.new_cdp_session(page)
            point = {"x": box["x"] + box["width"] / 2, "y": box["y"] + box["height"] / 2}
            client.send("Input.dispatchTouchEvent", {"type": "touchStart", "touchPoints": [point]})
            page.wait_for_timeout(750)
            client.send("Input.dispatchTouchEvent", {"type": "touchEnd", "touchPoints": []})
            client.detach()
        else:
            item.click(button="right")
        press(s, page.get_by_role("menuitem", name=action, exact=True))

    def confirm(path):
        page.get_by_label("Entry path").fill(path)
        press(s, button(page, "Confirm"))
        expect(page.get_by_label("Entry path")).to_be_hidden()

    expect(entry("original.txt")).to_be_visible()
    expect(entry(".hidden")).to_have_count(0)
    press(s, button(page, "Show hidden files"))
    expect(entry(".hidden")).to_be_visible()
    press(s, button(page, "Hide hidden files"))
    expect(entry(".hidden")).to_have_count(0)
    with page.expect_download() as download:
        menu("original.txt", "Download")
    assert download.value.path().read_bytes() == (root / "original.txt").read_bytes()
    menu("original.txt", "New Folder")
    confirm("docs")
    expect(entry("docs")).to_be_visible()
    menu("original.txt", "New File")
    confirm("notes.txt")
    if s.mobile:
        press(s, button(page, "File tree"))
    expect(entry("notes.txt")).to_be_visible()
    assert (root / "notes.txt").read_bytes() == b""
    menu("original.txt", "Rename / Move")
    confirm("docs/moved.txt")
    expect(entry("original.txt")).to_have_count(0)
    assert (root / "docs/moved.txt").read_text() == "exact bytes 中文\n"
    menu("docs", "Delete")
    press(s, button(page, "Cancel"))
    assert (root / "docs/moved.txt").exists()
    menu("docs", "Delete")
    press(s, button(page, "Delete"))
    expect(entry("docs")).to_have_count(0)
    assert not (root / "docs").exists()
