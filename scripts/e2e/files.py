import os
import shutil
import subprocess

from playwright.sync_api import expect

from ui import (
    api_req,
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
    twice_file = os.path.join(alice_ws_path, "twice.txt")
    reopen_file = os.path.join(alice_ws_path, "reopen.txt")
    remount_file = os.path.join(alice_ws_path, "remount.txt")
    draft_file = os.path.join(alice_ws_path, "draft.txt")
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
    with open(twice_file, "wb") as fh:
        fh.write(b"0")
    with open(reopen_file, "wb") as fh:
        fh.write(b"0")
    with open(remount_file, "wb") as fh:
        fh.write(b"0")
    with open(draft_file, "wb") as fh:
        fh.write(b"0")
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

    # Batch 4a R1 P1 #1: Delayed PUT for a.txt arrives after switching to & editing b.txt
    page.evaluate(
        """
        () => {
          const origFetch = window.fetch.bind(window);
          window.__holdPutResolve = null;
          window.__holdPutStarted = false;
          window.__holdGetResolve = null;
          window.__holdGetStarted = false;
          window.__restoreWsFetch = () => { window.fetch = origFetch; };
          window.fetch = async (input, init) => {
            const url = typeof input === 'string' ? input : input.url;
            const method = (init?.method || (typeof input !== 'string' ? input.method : 'GET') || 'GET').toUpperCase();
            if (method === 'PUT' && url.includes('/api/plugins/workspace-files/workspaces/') && url.endsWith('/files')) {
              const bodyText = typeof init?.body === 'string' ? init.body : '';
              if (bodyText.includes('"path":"a.txt"') && !window.__holdPutStarted) {
                window.__holdPutStarted = true;
                const res = await origFetch(input, init);
                await new Promise((resolve) => { window.__holdPutResolve = resolve; });
                return res;
              }
            }
            if (method === 'GET' && url.includes('/api/plugins/workspace-files/workspaces/') && url.includes('/files?path=a.txt')) {
              if (window.__armHoldGetA && !window.__holdGetStarted) {
                window.__holdGetStarted = true;
                const res = await origFetch(input, init);
                await new Promise((resolve) => { window.__holdGetResolve = resolve; });
                return res;
              }
            }
            return origFetch(input, init);
          };
        }
        """
    )
    page.get_by_test_id("ws-entry-a.txt").click()
    page.get_by_test_id("ws-selected-file-path").wait_for(timeout=5000)
    assert page.get_by_test_id("ws-selected-file-path").inner_text() == "a.txt"
    ws_monaco_wait(page)
    assert ws_monaco_text(page) == "A0"
    ws_monaco_fill(page, "A1")
    page.get_by_role("button", name="Save", exact=True).click()
    page.wait_for_function("() => window.__holdPutResolve !== null", timeout=5000)

    # Switch to b.txt while a.txt PUT is still in-flight, edit b.txt, then release a.txt PUT
    page.get_by_test_id("ws-entry-b.txt").click()
    page.wait_for_function(
        "() => document.querySelector('[data-testid=\"ws-selected-file-path\"]')?.textContent === 'b.txt'",
        timeout=5000,
    )
    ws_monaco_wait(page)
    assert ws_monaco_text(page) == "B0"
    ws_monaco_fill(page, "B1")
    page.evaluate("() => { window.__holdPutResolve(); }")
    page.wait_for_timeout(150)
    assert page.get_by_test_id("ws-selected-file-path").inner_text() == "b.txt", (
        "Delayed PUT for a.txt overwrote selectedFile while editing b.txt!"
    )
    assert ws_monaco_text(page) == "B1"
    page.get_by_role("button", name="Save", exact=True).click()
    page.get_by_text("Saved b.txt", exact=True).wait_for(timeout=5000)
    with open(a_file, "rb") as fh:
        assert fh.read() == b"A1", "a.txt was corrupted by b.txt save!"
    with open(b_file, "rb") as fh:
        assert fh.read() == b"B1", "b.txt was not saved cleanly!"

    # Out-of-order GET: click a.txt (delayed GET) -> immediately click b.txt -> release a.txt GET
    page.evaluate("() => { window.__armHoldGetA = true; }")
    page.get_by_test_id("ws-entry-a.txt").click()
    page.wait_for_function("() => window.__holdGetResolve !== null", timeout=5000)
    page.get_by_test_id("ws-entry-b.txt").click()
    page.wait_for_function(
        "() => document.querySelector('[data-testid=\"ws-selected-file-path\"]')?.textContent === 'b.txt'",
        timeout=5000,
    )
    page.evaluate("() => { window.__holdGetResolve(); window.__restoreWsFetch(); }")
    page.wait_for_timeout(150)
    assert page.get_by_test_id("ws-selected-file-path").inner_text() == "b.txt"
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

    # Batch 4a R2 P1: Pre-send delayed PUT serialization for same-file consecutive saves, reopen-save, and stale Saved guard
    page.evaluate(
        """
        () => {
          const origFetch = window.fetch.bind(window);
          window.__preHoldTarget = null;
          window.__preHoldResolve = null;
          window.__preHoldDone = false;
          window.__restoreR2Fetch = () => { window.fetch = origFetch; };
          window.fetch = async (input, init) => {
            const url = typeof input === 'string' ? input : input.url;
            const method = (init?.method || (typeof input !== 'string' ? input.method : 'GET') || 'GET').toUpperCase();
            if (method === 'PUT' && url.includes('/api/plugins/workspace-files/workspaces/') && url.endsWith('/files')) {
              const bodyText = typeof init?.body === 'string' ? init.body : '';
              if (window.__preHoldTarget && bodyText.includes(`"path":"${window.__preHoldTarget}"`)) {
                window.__preHoldTarget = null;
                await new Promise((resolve) => { window.__preHoldResolve = resolve; });
                const res = await origFetch(input, init);
                window.__preHoldDone = true;
                return res;
              }
            }
            return origFetch(input, init);
          };
        }
        """
    )

    # R2 Scenario 1: twice.txt -> edit v1 & Save (paused pre-send) -> edit v2 & Save -> release v1 -> disk & reopen MUST be v2
    page.evaluate("() => { window.__preHoldTarget = 'twice.txt'; window.__preHoldResolve = null; window.__preHoldDone = false; }")
    page.get_by_test_id("ws-entry-twice.txt").click()
    page.wait_for_function(
        "() => document.querySelector('[data-testid=\"ws-selected-file-path\"]')?.textContent === 'twice.txt'",
        timeout=5000,
    )
    ws_monaco_wait(page)
    ws_monaco_fill(page, "v1")
    page.get_by_role("button", name="Save", exact=True).click()
    page.wait_for_function("() => window.__preHoldResolve !== null", timeout=5000)
    ws_monaco_fill(page, "v2")
    page.get_by_role("button", name="Save", exact=True).click()
    page.wait_for_timeout(120)
    with open(twice_file, "rb") as fh:
        assert fh.read() == b"0", "Second PUT jumped ahead of queued first PUT!"
    page.evaluate("() => { window.__preHoldResolve(); }")
    page.get_by_text("Saved twice.txt", exact=True).wait_for(timeout=5000)
    with open(twice_file, "rb") as fh:
        assert fh.read() == b"v2", "Earlier PUT overwrote newer v2 on twice.txt!"
    page.get_by_test_id("ws-entry-b.txt").click()
    page.wait_for_function(
        "() => document.querySelector('[data-testid=\"ws-selected-file-path\"]')?.textContent === 'b.txt'",
        timeout=5000,
    )
    page.get_by_test_id("ws-entry-twice.txt").click()
    page.wait_for_function(
        "() => document.querySelector('[data-testid=\"ws-selected-file-path\"]')?.textContent === 'twice.txt'",
        timeout=5000,
    )
    ws_monaco_wait(page)
    assert ws_monaco_text(page) == "v2"

    # R2 Scenario 2: reopen.txt -> Save v1 (paused pre-send) -> switch to b.txt -> reopen -> Save v2 -> release v1 -> disk & reopen MUST be v2
    page.evaluate("() => { window.__preHoldTarget = 'reopen.txt'; window.__preHoldResolve = null; window.__preHoldDone = false; }")
    page.get_by_test_id("ws-entry-reopen.txt").click()
    page.wait_for_function(
        "() => document.querySelector('[data-testid=\"ws-selected-file-path\"]')?.textContent === 'reopen.txt'",
        timeout=5000,
    )
    ws_monaco_wait(page)
    ws_monaco_fill(page, "v1")
    page.get_by_role("button", name="Save", exact=True).click()
    page.wait_for_function("() => window.__preHoldResolve !== null", timeout=5000)
    page.get_by_test_id("ws-entry-b.txt").click()
    page.wait_for_function(
        "() => document.querySelector('[data-testid=\"ws-selected-file-path\"]')?.textContent === 'b.txt'",
        timeout=5000,
    )
    page.get_by_test_id("ws-entry-reopen.txt").click()
    page.wait_for_function(
        "() => document.querySelector('[data-testid=\"ws-selected-file-path\"]')?.textContent === 'reopen.txt'",
        timeout=5000,
    )
    ws_monaco_wait(page)
    ws_monaco_fill(page, "v2")
    page.get_by_role("button", name="Save", exact=True).click()
    page.evaluate("() => { window.__preHoldResolve(); }")
    page.get_by_text("Saved reopen.txt", exact=True).wait_for(timeout=5000)
    with open(reopen_file, "rb") as fh:
        assert fh.read() == b"v2", "Switch+reopen earlier PUT overwrote newer v2!"
    page.get_by_test_id("ws-entry-b.txt").click()
    page.wait_for_function(
        "() => document.querySelector('[data-testid=\"ws-selected-file-path\"]')?.textContent === 'b.txt'",
        timeout=5000,
    )
    page.get_by_test_id("ws-entry-reopen.txt").click()
    page.wait_for_function(
        "() => document.querySelector('[data-testid=\"ws-selected-file-path\"]')?.textContent === 'reopen.txt'",
        timeout=5000,
    )
    ws_monaco_wait(page)
    assert ws_monaco_text(page) == "v2"

    # R2 Scenario 3: draft.txt -> Save v1 (paused) -> edit to v2 without saving -> release v1 -> MUST NOT display stale Saved & stays dirty!
    page.evaluate("() => { window.__preHoldTarget = 'draft.txt'; window.__preHoldResolve = null; window.__preHoldDone = false; }")
    page.get_by_test_id("ws-entry-draft.txt").click()
    page.wait_for_function(
        "() => document.querySelector('[data-testid=\"ws-selected-file-path\"]')?.textContent === 'draft.txt'",
        timeout=5000,
    )
    ws_monaco_wait(page)
    ws_monaco_fill(page, "v1")
    page.get_by_role("button", name="Save", exact=True).click()
    page.wait_for_function("() => window.__preHoldResolve !== null", timeout=5000)
    ws_monaco_fill(page, "v2")
    page.evaluate("() => { window.__preHoldResolve(); }")
    page.wait_for_function("() => window.__preHoldDone === true", timeout=5000)
    page.wait_for_timeout(150)
    assert ws_monaco_text(page) == "v2"
    assert page.get_by_test_id("ws-file-tab-draft.txt").get_by_role("status", name="Unsaved changes").count() == 1

    # R3 P1: remount.txt -> Save v1 (paused pre-send) -> unmount Files via # alice-secret -> remount Files -> Save v2 -> release v1 -> disk & reopen MUST be v2!
    page.evaluate("() => { window.__preHoldTarget = 'remount.txt'; window.__preHoldResolve = null; window.__preHoldDone = false; }")
    page.get_by_test_id("ws-entry-remount.txt").click()
    page.wait_for_function(
        "() => document.querySelector('[data-testid=\"ws-selected-file-path\"]')?.textContent === 'remount.txt'",
        timeout=5000,
    )
    ws_monaco_wait(page)
    ws_monaco_fill(page, "v1")
    page.get_by_role("button", name="Save", exact=True).click()
    page.wait_for_function("() => window.__preHoldResolve !== null", timeout=5000)
    # Navigate to Chat so AppShell unmounts WorkspaceFilesView completely
    navigate(page, "# alice-secret")
    page.get_by_test_id("workspace-files-view").wait_for(state="detached", timeout=5000)
    # Remount Files view and save v2 to remount.txt while v1 is still paused pre-send
    open_view(page, "Files")
    page.get_by_test_id("workspace-files-view").wait_for(timeout=5000)
    page.get_by_test_id("ws-entry-remount.txt").wait_for(timeout=5000)
    page.get_by_test_id("ws-entry-remount.txt").click()
    page.wait_for_function(
        "() => document.querySelector('[data-testid=\"ws-selected-file-path\"]')?.textContent === 'remount.txt'",
        timeout=5000,
    )
    ws_monaco_wait(page)
    ws_monaco_fill(page, "v2")
    page.get_by_role("button", name="Save", exact=True).click()
    page.wait_for_timeout(120)
    with open(remount_file, "rb") as fh:
        assert fh.read() == b"0", "Remounted Files view sent v2 before queued v1!"
    page.evaluate("() => { window.__preHoldResolve(); window.__restoreR2Fetch(); }")
    page.get_by_text("Saved remount.txt", exact=True).wait_for(timeout=5000)
    with open(remount_file, "rb") as fh:
        assert fh.read() == b"v2", "An old Files view overwrote the newer save after remount!"
    page.get_by_test_id("ws-entry-b.txt").click()
    page.wait_for_function(
        "() => document.querySelector('[data-testid=\"ws-selected-file-path\"]')?.textContent === 'b.txt'",
        timeout=5000,
    )
    page.get_by_test_id("ws-entry-remount.txt").click()
    page.wait_for_function(
        "() => document.querySelector('[data-testid=\"ws-selected-file-path\"]')?.textContent === 'remount.txt'",
        timeout=5000,
    )
    ws_monaco_wait(page)
    assert ws_monaco_text(page) == "v2"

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
    page.get_by_role("button", name="Save", exact=True).click()
    page.wait_for_timeout(150)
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
