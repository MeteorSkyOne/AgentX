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
    tree = page.get_by_test_id("project-file-tree-pane")
    change = tree.get_by_test_id("git-change-" + file.name)

    # Hold the real request until the user has left the editor.
    pending = []
    diff_url = "**/git/diff?**"
    page.route(diff_url, pending.append, times=1)
    with page.expect_request(diff_url):
        press(s, change)
    expect(page.get_by_text("Loading diff…", exact=True)).to_be_visible()
    press(s, button(page, "Changes"))
    expect(tree).to_be_visible()
    with page.expect_response(diff_url) as response:
        pending.pop().continue_()
    response.value.finished()
    assert response.value.ok

    # Returning to Changes should keep the list open until an entry is selected.
    press(s, button(tree, "Files"))
    expect(tree.get_by_test_id("ws-entry-" + file.name)).to_be_visible()
    press(s, button(tree, "Changes"))
    # covers: plugins/workspace-files/src/web/WorkspaceFilesView.tsx plugins/workspace-files/src/web/WorkspaceSidebarPane.tsx plugins/workspace-files/src/web/useWorkspaceFilesController.ts
    expect(change).to_be_visible()
    press(s, change)
    viewer = page.get_by_test_id("workspace-git-diff-viewer")
    expect(viewer.locator(".monaco-diff-editor")).to_be_visible(timeout=8000)
    press(s, button(page, "Raw patch"))
    expect(viewer).to_contain_text("+unique-change")
