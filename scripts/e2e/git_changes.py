import subprocess
from pathlib import Path

from actions import button, press
from playwright.sync_api import expect


def run(s):
    page = s.page
    file = Path(s.alice_ws_path, "example.md")
    file.write_text("initial line\n")
    for args in (
        ["init"],
        ["add", file.name],
        ["-c", "user.name=Test", "-c", "user.email=example@example.com", "commit", "-m", "initial"],
    ):
        subprocess.run(["git", *args], cwd=file.parent, check=True, capture_output=True)
    file.write_text("initial line\nunique-change\n")
    press(s, button(page, "Toggle Workspace Files"))
    search = page.get_by_label("Search workspace")
    search.fill("unique-change")
    search.press("Enter")
    expect(page.get_by_role("list", name="Search results")).to_contain_text(file.name)
    press(s, button(page, "Clear search"))
    press(s, button(page, "Changes"))
    press(s, page.get_by_test_id("git-change-" + file.name))
    viewer = page.get_by_test_id("workspace-git-diff-viewer")
    expect(viewer.locator(".monaco-diff-editor")).to_be_visible(timeout=8000)
    press(s, button(page, "Raw patch"))
    expect(viewer).to_contain_text("+unique-change")
