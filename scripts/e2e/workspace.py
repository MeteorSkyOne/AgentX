import subprocess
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

    def make_dt(files_spec):
        return page.evaluate_handle(
            """(specs) => {
                const dt = new DataTransfer();
                for (const item of specs) {
                    dt.items.add(new File([new Uint8Array(item.bytes)], item.name, { type: item.mime }));
                }
                return dt;
            }""",
            files_spec,
        )

    menu("notes.txt", "New Folder")
    confirm("assets")
    expect(entry("assets")).to_be_visible()

    # 1. Drag and drop file onto tree root
    dropzone = page.get_by_test_id("ws-tree-dropzone")
    root_bytes = b"hello drag \xe4\xb8\xad\xe6\x96\x87\n"
    dt_root = make_dt([{"name": "dropped-root.txt", "bytes": list(root_bytes), "mime": "text/plain"}])
    dropzone.dispatch_event("dragover", {"dataTransfer": dt_root})
    # covers: plugins/workspace-files/src/web/WorkspaceTreePanel.tsx plugins/workspace-files/src/web/uploadFiles.ts
    expect(page.get_by_test_id("ws-tree-drop-hint")).to_contain_text("Drop files to upload to /")
    dropzone.dispatch_event("drop", {"dataTransfer": dt_root})
    dt_root.dispose()
    # covers: plugins/workspace-files/src/web/useWorkspaceFilesController.ts plugins/workspace-files/src/web/WorkspaceUploadWidgets.tsx
    expect(page.get_by_test_id("ws-upload-status")).to_contain_text("Uploaded dropped-root.txt")
    expect(entry("dropped-root.txt")).to_be_visible()
    # covers: plugins/workspace-files/src/schema.ts plugins/workspace-files/src/server/upload.ts plugins/workspace-files/src/server/routes.ts
    assert (root / "dropped-root.txt").read_bytes() == root_bytes

    # 2. Drag and drop binary file onto collapsed folder 'assets' -> auto-expands folder and preserves exact bytes
    bin_bytes = b"\x89PNG\r\n\x1a\n\x00\x01\x02\xff"
    dt_folder = make_dt([{"name": "logo.bin", "bytes": list(bin_bytes), "mime": "application/octet-stream"}])
    entry("assets").dispatch_event("dragover", {"dataTransfer": dt_folder})
    expect(page.get_by_test_id("ws-tree-drop-hint")).to_contain_text("Drop files to upload to assets/")
    entry("assets").dispatch_event("drop", {"dataTransfer": dt_folder})
    dt_folder.dispose()
    # covers: plugins/workspace-files/src/web/useWorkspaceTreeState.ts
    expect(entry("assets/logo.bin")).to_be_visible()
    with page.expect_download() as bin_download:
        menu("assets/logo.bin", "Download")
    # covers: plugins/workspace-files/src/server/files.ts
    assert bin_download.value.path().read_bytes() == bin_bytes

    # 3. Conflict confirmation dialog: Cancel preserves disk bytes, Replace overwrites
    expected_409 = "Failed to load resource: the server responded with a status of 409 (Conflict)"
    expected_400 = "Failed to load resource: the server responded with a status of 400 (Bad Request)"
    v2_bytes = b"replaced via drag v2\n"
    dt_conflict_1 = make_dt([{"name": "dropped-root.txt", "bytes": list(v2_bytes), "mime": "text/plain"}])
    dropzone.dispatch_event("drop", {"dataTransfer": dt_conflict_1})
    dt_conflict_1.dispose()
    expect(page.get_by_text("Replace existing file?", exact=True)).to_be_visible()
    if expected_409 in s.console_errors:
        s.console_errors.remove(expected_409)
    press(s, button(page, "Cancel"))
    expect(page.get_by_text("Replace existing file?", exact=True)).to_be_hidden()
    assert (root / "dropped-root.txt").read_bytes() == root_bytes

    dt_conflict_2 = make_dt([{"name": "dropped-root.txt", "bytes": list(v2_bytes), "mime": "text/plain"}])
    dropzone.dispatch_event("drop", {"dataTransfer": dt_conflict_2})
    dt_conflict_2.dispose()
    expect(page.get_by_text("Replace existing file?", exact=True)).to_be_visible()
    if expected_409 in s.console_errors:
        s.console_errors.remove(expected_409)
    press(s, button(page, "Replace"))
    expect(page.get_by_text("Replace existing file?", exact=True)).to_be_hidden()
    assert (root / "dropped-root.txt").read_bytes() == v2_bytes

    # 4. Failure path (uploading a file colliding with an existing directory) shows dismissible error
    dt_dir_collision = make_dt([{"name": "assets", "bytes": [65, 66], "mime": "text/plain"}])
    dropzone.dispatch_event("drop", {"dataTransfer": dt_dir_collision})
    dt_dir_collision.dispose()
    expect(page.get_by_test_id("ws-upload-error")).to_contain_text("Target path is a directory")
    if expected_400 in s.console_errors:
        s.console_errors.remove(expected_400)
    press(s, button(page, "Dismiss upload message"))
    expect(page.get_by_test_id("ws-upload-error")).to_have_count(0)

    # 5. File picker upload + inline workspace search
    picked_source = Path(s.tmp_dir) / "picked.md"
    picked_source.write_text("# Picked upload needle\n", encoding="utf-8")
    page.get_by_test_id("ws-upload-input").set_input_files(str(picked_source))
    # covers: plugins/workspace-files/src/web/WorkspaceSidebarPane.tsx
    expect(entry("picked.md")).to_be_visible()
    assert (root / "picked.md").read_text(encoding="utf-8") == "# Picked upload needle\n"

    subprocess.run(["git", "init", "-q"], cwd=root, check=True)
    (root / ".gitignore").write_text("ignored.log\n")
    (root / "ignored.log").write_text("Picked upload needle")
    page.get_by_label("Search workspace").fill("Picked upload needle")
    page.get_by_label("Search workspace").press("Enter")
    # covers: plugins/workspace-files/src/web/WorkspaceSidebarSearch.tsx
    expect(page.get_by_role("list", name="Search results").get_by_text("picked.md").first).to_be_visible()
    # covers: plugins/workspace-files/src/server/search.ts
    expect(page.get_by_role("list", name="Search results").get_by_text("ignored.log")).to_have_count(0)
    press(s, button(page, "Clear search"))
