import os
import shutil
import subprocess
from pathlib import Path

from playwright.sync_api import expect

from ui import (
    api_req,
    hold_workspace_save,
    navigate,
    open_view,
    ws_monaco_fill,
    ws_monaco_text,
    ws_monaco_wait,
)


def run(s):
    alice_token = s.alice_token
    base_url = s.base_url
    org_id = s.org_id
    page = s.page
    # M2 Batch 4a: Workspace Files plugin UI slot (browse, open, edit & save, save/open race, BOM/Latin-1/CRLF, git tab)
    ws_list = api_req(base_url, f"/api/core/orgs/{org_id}/workspaces", alice_token)
    alice_ws_path = ws_list[0]["path"]
    sample_file = os.path.join(alice_ws_path, "e2e-hello.txt")
    a_file = os.path.join(alice_ws_path, "a.txt")
    b_file = os.path.join(alice_ws_path, "b.txt")
    bom_file = os.path.join(alice_ws_path, "bom.txt")
    latin1_file = os.path.join(alice_ws_path, "latin1.txt")
    crlf_file = os.path.join(alice_ws_path, "crlf.txt")
    queued_files = ("twice.txt", "reopen.txt", "remount.txt")
    draft_file = Path(alice_ws_path, "draft.txt")
    mixed_file = os.path.join(alice_ws_path, "mixed.txt")
    double_bom_file = os.path.join(alice_ws_path, "double-bom.txt")
    with open(sample_file, "w", encoding="utf-8") as fh:
        fh.write("initial-e2e-content\n")
    with open(a_file, "wb") as fh:
        fh.write(b"A0")
    with open(b_file, "wb") as fh:
        fh.write(b"B0")
    with open(bom_file, "wb") as fh:
        fh.write(b"\xef\xbb\xbfbom-hello\n")
    with open(latin1_file, "wb") as fh:
        fh.write(b"caf\xe9\n")
    with open(crlf_file, "wb") as fh:
        fh.write(b"line1\r\nline2\r\n")
    for name in queued_files:
        Path(alice_ws_path, name).write_bytes(b"0")
    draft_file.write_bytes(b"0")
    with open(mixed_file, "wb") as fh:
        fh.write(b"a\r\nb\nc\r\n")
    with open(double_bom_file, "wb") as fh:
        fh.write(b"\xef\xbb\xbf\xef\xbb\xbfa\n")

    open_view(page, "Files")
    page.get_by_test_id("workspace-files-view").wait_for(timeout=5000)
    page.get_by_test_id("ws-entry-e2e-hello.txt").wait_for(timeout=5000)
    page.get_by_test_id("ws-entry-e2e-hello.txt").click()
    monaco_editor = page.locator('[data-testid="workspace-files-view"] .monaco-editor')
    ws_monaco_wait(page)
    assert "initial-e2e-content" in ws_monaco_text(page)
    ws_monaco_fill(page, "edited-in-chromium-e2e\n")
    page.get_by_role("button", name="Save", exact=True).click()
    page.get_by_text("Saved e2e-hello.txt", exact=True).wait_for(timeout=5000)
    with open(sample_file, "r", encoding="utf-8") as fh:
        assert fh.read() == "edited-in-chromium-e2e\n"

    def select_file(name):
        page.get_by_test_id("ws-entry-" + name).click()
        expect(page.get_by_test_id("ws-selected-file-path")).to_have_text(name)
        ws_monaco_wait(page)

    # Hold the response after the server has written a.txt. Deliver it while b.txt is dirty.
    select_file("a.txt")
    assert ws_monaco_text(page) == "A0"
    ws_monaco_fill(page, "A1")
    write_url = "**/api/plugins/workspace-files/workspaces/*/files"
    pending = []
    page.route(write_url, pending.append, times=1)
    with page.expect_request(write_url) as write:
        page.get_by_role("button", name="Save", exact=True).click()
    assert write.value.post_data_json["path"] == "a.txt"
    dirty_a = page.get_by_test_id("ws-file-tab-a.txt").get_by_role("status", name="Unsaved changes")
    expect(dirty_a).to_have_count(1)
    save = pending.pop()
    saved_a = save.fetch()
    assert saved_a.ok and Path(a_file).read_bytes() == b"A1"
    select_file("b.txt")
    assert ws_monaco_text(page) == "B0"
    ws_monaco_fill(page, "B1")
    save.fulfill(response=saved_a)
    expect(dirty_a).to_have_count(0)
    expect(page.get_by_text("Saved a.txt", exact=True)).to_have_count(0)
    expect(page.get_by_test_id("ws-selected-file-path")).to_have_text("b.txt")
    assert ws_monaco_text(page) == "B1"
    page.get_by_role("button", name="Save", exact=True).click()
    expect(page.get_by_text("Saved b.txt", exact=True)).to_be_visible()
    assert Path(a_file).read_bytes() == b"A1"
    assert Path(b_file).read_bytes() == b"B1"

    # The GET for a.txt must finish after the GET for b.txt.
    read_a, read_b = write_url + "?path=a.txt", write_url + "?path=b.txt"
    page.route(read_a, pending.append, times=1)
    with page.expect_request(read_a):
        page.get_by_test_id("ws-entry-a.txt").click()
    with page.expect_response(read_b) as selected:
        select_file("b.txt")
    selected.value.finished()
    assert selected.value.ok
    with page.expect_response(read_a) as stale:
        pending.pop().continue_()
    stale.value.finished()
    assert stale.value.ok
    expect(page.get_by_test_id("ws-selected-file-path")).to_have_text("b.txt")
    assert ws_monaco_text(page) == "B1"

    # Batch 4a R1 P1 #3: UTF-8 BOM preserved, Latin-1 read-only, CRLF preserved across browser save
    page.get_by_test_id("ws-entry-bom.txt").click()
    page.wait_for_function(
        "() => document.querySelector('[data-testid=\"ws-selected-file-path\"]')?.textContent === 'bom.txt'",
        timeout=5000,
    )
    ws_monaco_wait(page)
    assert ws_monaco_text(page) == "bom-hello\n"
    page.get_by_role("button", name="Save", exact=True).click()
    page.get_by_text("Saved bom.txt", exact=True).wait_for(timeout=5000)
    with open(bom_file, "rb") as fh:
        assert fh.read() == b"\xef\xbb\xbfbom-hello\n", "UTF-8 BOM was stripped on browser Save!"

    page.get_by_test_id("ws-entry-latin1.txt").click()
    page.wait_for_function(
        "() => document.querySelector('[data-testid=\"ws-selected-file-path\"]')?.textContent === 'latin1.txt'",
        timeout=5000,
    )
    page.get_by_test_id("ws-file-readonly").wait_for(timeout=5000)
    assert "Unsupported text encoding" in page.get_by_test_id("ws-file-readonly").inner_text()
    assert page.get_by_role("button", name="Save", exact=True).count() == 0
    assert monaco_editor.count() == 0
    with open(latin1_file, "rb") as fh:
        assert fh.read() == b"caf\xe9\n"

    page.get_by_test_id("ws-entry-crlf.txt").click()
    page.wait_for_function(
        "() => document.querySelector('[data-testid=\"ws-selected-file-path\"]')?.textContent === 'crlf.txt'",
        timeout=5000,
    )
    ws_monaco_wait(page)
    assert ws_monaco_text(page) == "line1\nline2\n"
    ws_monaco_fill(page, "line1X\nline2\n")
    page.get_by_role("button", name="Save", exact=True).click()
    page.get_by_text("Saved crlf.txt", exact=True).wait_for(timeout=5000)
    with open(crlf_file, "rb") as fh:
        assert fh.read() == b"line1X\r\nline2\r\n", "CRLF line endings were converted to LF on Save!"

    # Both PUTs have the same status label. Check the requests and persisted bytes independently.
    for name in queued_files:
        select_file(name)
        ws_monaco_fill(page, "v1")
        with hold_workspace_save(page, name, "v1", "v2"):
            if name == "reopen.txt":
                select_file("b.txt")
                select_file(name)
            elif name == "remount.txt":
                navigate(page, "# alice-secret")
                expect(page.get_by_test_id("workspace-files-view")).to_have_count(0)
                open_view(page, "Files")
                select_file(name)
            ws_monaco_fill(page, "v2")
            page.get_by_role("button", name="Save", exact=True).click()
            assert Path(alice_ws_path, name).read_bytes() == b"0", name
        assert Path(alice_ws_path, name).read_bytes() == b"v2", name
        expect(page.get_by_text(f"Saved {name}", exact=True)).to_be_visible()
        expect(page.get_by_test_id("ws-file-tab-" + name).get_by_role("status", name="Unsaved changes")).to_have_count(0)
        select_file("b.txt")
        select_file(name)
        assert ws_monaco_text(page) == "v2", name

    # Restoring the original draft makes it clean until v1 becomes the saved content.
    select_file("draft.txt")
    dirty = page.get_by_test_id("ws-file-tab-draft.txt").get_by_role("status", name="Unsaved changes")
    ws_monaco_fill(page, "v1")
    with hold_workspace_save(page, "draft.txt", "v1"):
        ws_monaco_fill(page, "0")
        expect(dirty).to_have_count(0)
    expect(dirty).to_have_count(1)
    # covers: plugins/workspace-files/src/web/useWorkspaceTabsState.ts
    expect(page.get_by_text("Saved draft.txt", exact=True)).to_have_count(0)
    assert ws_monaco_text(page) == "0"
    assert draft_file.read_bytes() == b"v1"

    # R2 P2: Mixed CRLF/LF read-only & BOM followed by leading U+FEFF lossless double-save
    page.get_by_test_id("ws-entry-mixed.txt").click()
    page.wait_for_function(
        "() => document.querySelector('[data-testid=\"ws-selected-file-path\"]')?.textContent === 'mixed.txt'",
        timeout=5000,
    )
    page.get_by_test_id("ws-file-readonly").wait_for(timeout=5000)
    assert "Mixed line endings" in page.get_by_test_id("ws-file-readonly").inner_text()
    assert page.get_by_role("button", name="Save", exact=True).count() == 0
    assert monaco_editor.count() == 0
    with open(mixed_file, "rb") as fh:
        assert fh.read() == b"a\r\nb\nc\r\n"

    page.get_by_test_id("ws-entry-double-bom.txt").click()
    page.wait_for_function(
        "() => document.querySelector('[data-testid=\"ws-selected-file-path\"]')?.textContent === 'double-bom.txt'",
        timeout=5000,
    )
    page.get_by_role("button", name="Save", exact=True).click()
    page.get_by_text("Saved double-bom.txt", exact=True).wait_for(timeout=5000)
    with open(double_bom_file, "rb") as fh:
        assert fh.read() == b"\xef\xbb\xbf\xef\xbb\xbfa\n", "Leading U+FEFF body char lost on first Save!"
    with page.expect_response(
        lambda r: r.request.method == "PUT" and r.url.endswith("/files")
        and r.request.post_data_json["path"] == "double-bom.txt"
    ) as saved:
        page.get_by_role("button", name="Save", exact=True).click()
    assert saved.value.ok
    with open(double_bom_file, "rb") as fh:
        assert fh.read() == b"\xef\xbb\xbf\xef\xbb\xbfa\n", "Leading U+FEFF body char lost on second Save!"

    page.get_by_role("button", name="Changes", exact=True).click()
    page.get_by_text("This workspace is not a Git repository.", exact=True).wait_for(timeout=5000)

    # M-FE6 Workspace Files extensions: multi-tab (pin + preview), inline Search, real Git diff (.monaco-diff-editor + Raw patch), and shell.overlays
    ws_view = page.get_by_test_id("workspace-files-view")
    ws_view.get_by_role("button", name="Files", exact=True).first.click()
    page.get_by_test_id("ws-entry-e2e-hello.txt").dblclick()
    ws_monaco_wait(page)
    page.get_by_test_id("ws-entry-a.txt").click()
    page.wait_for_function(
        "() => document.querySelector('[data-testid=\"ws-selected-file-path\"]')?.textContent === 'a.txt'",
        timeout=5000,
    )
    page.get_by_test_id("ws-file-tab-e2e-hello.txt").click()
    page.wait_for_function(
        "() => document.querySelector('[data-testid=\"ws-selected-file-path\"]')?.textContent === 'e2e-hello.txt'",
        timeout=5000,
    )

    page.get_by_label("Search workspace").fill("edited-in-chromium-e2e")
    page.get_by_label("Search workspace").press("Enter")
    page.get_by_role("list", name="Search results").get_by_text("e2e-hello.txt").first.wait_for(timeout=5000)
    page.get_by_label("Clear search").click()

    subprocess.run(["git", "init"], cwd=alice_ws_path, check=True, capture_output=True)
    subprocess.run(["git", "config", "user.email", "e2e@example.com"], cwd=alice_ws_path, check=True, capture_output=True)
    subprocess.run(["git", "config", "user.name", "E2E"], cwd=alice_ws_path, check=True, capture_output=True)
    subprocess.run(["git", "add", "e2e-hello.txt"], cwd=alice_ws_path, check=True, capture_output=True)
    subprocess.run(["git", "commit", "-m", "init e2e"], cwd=alice_ws_path, check=True, capture_output=True)
    with open(sample_file, "w", encoding="utf-8") as fh:
        fh.write("edited-in-chromium-e2e\ngit-diff-added-line\n")

    page.get_by_role("button", name="Changes", exact=True).click()
    page.get_by_test_id("git-change-e2e-hello.txt").wait_for(timeout=5000)
    page.get_by_test_id("git-change-e2e-hello.txt").click()
    page.get_by_test_id("workspace-git-diff-viewer").wait_for(timeout=5000)
    page.locator('[data-testid="workspace-git-diff-viewer"] .monaco-diff-editor').wait_for(timeout=8000)
    # Desktop keeps the list alongside the selected diff.
    # covers: plugins/workspace-files/src/web/WorkspaceFilesView.tsx plugins/workspace-files/src/web/WorkspaceSidebarPane.tsx plugins/workspace-files/src/web/useWorkspaceFilesController.ts
    expect(page.get_by_test_id("project-file-tree-pane").get_by_test_id("git-change-e2e-hello.txt")).to_be_visible()
    page.get_by_role("button", name="Raw patch", exact=True).click()
    page.get_by_text("+git-diff-added-line").wait_for(timeout=5000)
    subprocess.run(["git", "checkout", "--", "e2e-hello.txt"], cwd=alice_ws_path, check=True, capture_output=True)
    shutil.rmtree(os.path.join(alice_ws_path, ".git"), ignore_errors=True)

    # Verify shell.overlays FilesOverlayHost from Chat header
    navigate(page, "# alice-secret")
    page.get_by_test_id("workspace-files-view").wait_for(state="detached", timeout=5000)
    page.get_by_label("Toggle Workspace Files").click()
    page.get_by_test_id("files-overlay-host").wait_for(timeout=5000)
    page.get_by_label("Close files overlay").click()
    page.get_by_test_id("files-overlay-host").wait_for(state="detached", timeout=5000)
