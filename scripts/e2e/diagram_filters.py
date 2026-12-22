from ui import api_req, navigate, open_view


def change_format(page, new_format, source):
    # A preview can run between the two controls. Clear the old syntax first
    # so a slow edit never sends a D2 document to the Mermaid renderer or vice versa.
    editor = page.get_by_test_id("diagram-source-editor")
    editor.clear()
    page.get_by_label("Edit diagram format").select_option(new_format)
    editor.fill(source)


def run(s):
    s.seed_diagrams("Arch Diagram Twice Safe")
    alice_token = s.alice_token
    arch_dgm = s.arch_dgm
    base_url = s.base_url
    console_errors = s.console_errors
    page = s.page
    # 5f-xii) R7 P2 #2 (format): Saving a Mermaid diagram as D2 under Mermaid filter MUST update
    # filtered count & list immediately without manual Refresh!
    page.get_by_label("Filter diagram format").select_option("mermaid")
    page.wait_for_function(
        "() => document.querySelectorAll('[data-testid^=\"diagram-item-\"]').length >= 2",
        timeout=5000,
    )
    before_mermaid_items = page.locator('[data-testid^="diagram-item-"]').count()
    page.get_by_test_id("diagrams-list").get_by_text("Arch Diagram Twice Safe").click()
    change_format(page, "d2", "A -> B")
    page.get_by_test_id("diagram-save-btn").click()
    page.get_by_test_id("diagrams-status-banner").wait_for(timeout=5000)
    page.wait_for_function(
        f"() => document.querySelector('[data-testid=\"diagrams-count\"]')?.textContent === '{before_mermaid_items - 1} diagram(s)' && document.querySelectorAll('[data-testid^=\"diagram-item-\"]').length === {before_mermaid_items - 1}",
        timeout=5000,
    )
    # Restore Arch Diagram back to mermaid & filter back to All formats
    expected_dgm_503 = "Failed to load resource: the server responded with a status of 503 (Service Unavailable)"
    console_errors[:] = [e for e in console_errors if e != expected_dgm_503]
    page.get_by_label("Filter diagram format").select_option("")
    page.wait_for_function(
        f"() => document.querySelectorAll('[data-testid^=\"diagram-item-\"]').length === {before_mermaid_items}",
        timeout=5000,
    )
    page.get_by_test_id("diagrams-list").get_by_text("Arch Diagram Twice Safe").click()
    change_format(page, "mermaid", "flowchart LR\n  Restored --> Mermaid")
    page.get_by_test_id("diagram-save-btn").click()
    page.get_by_test_id("diagrams-status-banner").wait_for(timeout=5000)
    console_errors[:] = [e for e in console_errors if e != expected_dgm_503]

    # 5f-xiii) R8 P1 (newer & undo-rename): Editing to Intermediate while PATCH is in flight,
    # then reverting to SAVE --> THIS after PATCH ack, clicking A directly and switching B -> A
    # MUST NOT resurrect Intermediate --> Draft!
    page.evaluate(
        """
        () => {
          const origFetch = window.fetch.bind(window);
          window.__r8HoldPatch = true;
          window.__r8ReleasePatch = null;
          window.__r8PatchDone = false;
          window.__restoreR8Undo = () => { window.fetch = origFetch; };
          window.fetch = async (input, init) => {
            const url = typeof input === 'string' ? input : input.url;
            const method = (init?.method || 'GET').toUpperCase();
            if (window.__r8HoldPatch && method === 'PATCH' && url.includes('/api/plugins/diagrams/diagrams/')) {
              window.__r8HoldPatch = false;
              const res = await origFetch(input, init);
              await new Promise((resolve) => { window.__r8ReleasePatch = resolve; });
              window.__r8PatchDone = true;
              return res;
            }
            return origFetch(input, init);
          };
        }
        """
    )
    page.get_by_test_id("diagram-source-editor").fill("flowchart LR\n  SAVE --> THIS")
    page.get_by_test_id("diagram-save-btn").click()
    page.wait_for_function("() => window.__r8ReleasePatch !== null", timeout=5000)
    page.get_by_test_id("diagram-source-editor").fill("flowchart LR\n  Intermediate --> Draft")
    page.evaluate("() => { window.__r8ReleasePatch(); window.__restoreR8Undo(); }")
    # Releasing fetch precedes parsing its response and committing the saved state.
    page.wait_for_function(
        """() => window.__r8PatchDone === true &&
            document.querySelector('[data-testid="diagram-save-btn"]')?.textContent.trim() === 'Save Diagram'""",
        timeout=5000,
    )
    # Revert intermediate edit back to SAVE --> THIS after PATCH ack
    page.get_by_test_id("diagram-source-editor").fill("flowchart LR\n  SAVE --> THIS")
    # Clicking already-selected A AND switching B -> A must keep SAVE --> THIS!
    page.get_by_test_id("diagrams-list").get_by_text("Arch Diagram Twice Safe").click()
    assert page.get_by_test_id("diagram-source-editor").input_value() == "flowchart LR\n  SAVE --> THIS", (
        "R8 P1: Clicking already-selected diagram reverted post-ack edit to Intermediate!"
    )
    page.get_by_test_id("diagrams-list").get_by_text("XSS Diagram").click()
    page.get_by_test_id("diagrams-list").get_by_text("Arch Diagram Twice Safe").click()
    assert page.get_by_test_id("diagram-source-editor").input_value() == "flowchart LR\n  SAVE --> THIS", (
        "R8 P1: Switching B -> A reverted post-ack edit to Intermediate!"
    )
    page.get_by_label("Edit diagram title").fill("Arch Diagram R8 Safe")
    page.get_by_test_id("diagram-save-btn").click()
    page.get_by_test_id("diagrams-status-banner").wait_for(timeout=5000)
    r8_db = api_req(
        base_url,
        f"/api/plugins/diagrams/diagrams/{arch_dgm['id']}",
        alice_token,
    )["diagram"]
    assert r8_db["source"] == "flowchart LR\n  SAVE --> THIS", (
        f"R8 P1: Stale Intermediate draft leaked into DB: {r8_db}"
    )
    # Restore original title for downstream assertions
    page.get_by_label("Edit diagram title").fill("Arch Diagram Twice Safe")
    page.get_by_test_id("diagram-save-btn").click()
    page.get_by_test_id("diagrams-status-banner").wait_for(timeout=5000)

    # 5f-xiv) R8 P2 (initial-filter & initial-enter): Cross-mount format-changing save settling
    # during remount initial/filter GETs MUST invalidate stale GETs and converge for BOTH
    # leaving (mermaid) and entering (d2) active filters!
    for target_filter in ("mermaid", "d2"):
        # Ensure Arch Diagram starts as mermaid before each sub-scenario
        page.get_by_label("Filter diagram format").select_option("")
        page.wait_for_function(
            "() => document.querySelectorAll('[data-testid^=\"diagram-item-\"]').length >= 2",
            timeout=5000,
        )
        r8p2_total = page.locator('[data-testid^="diagram-item-"]').count()
        page.get_by_test_id("diagrams-list").get_by_text("Arch Diagram Twice Safe").click()
        page.evaluate(
            """
            () => {
              const origFetch = window.fetch.bind(window);
              window.__r8fHoldPatch = true;
              window.__r8fReleasePatch = null;
              window.__r8fHoldGets = false;
              window.__r8fHeldGets = [];
              window.__r8fPatchDone = false;
              window.__restoreR8f = () => { window.fetch = origFetch; };
              window.fetch = async (input, init) => {
                const url = typeof input === 'string' ? input : input.url;
                const method = (init?.method || 'GET').toUpperCase();
                if (window.__r8fHoldPatch && method === 'PATCH' && url.includes('/api/plugins/diagrams/diagrams/')) {
                  window.__r8fHoldPatch = false;
                  await new Promise((resolve) => { window.__r8fReleasePatch = resolve; });
                  const res = await origFetch(input, init);
                  window.__r8fPatchDone = true;
                  return res;
                }
                if (window.__r8fHoldGets && method === 'GET' && url.includes('/diagrams?')) {
                  const res = await origFetch(input, init);
                  await new Promise((resolve) => { window.__r8fHeldGets.push(resolve); });
                  return res;
                }
                return origFetch(input, init);
              };
            }
            """
        )
        change_format(page, "d2", "A -> B")
        page.get_by_test_id("diagram-save-btn").click()
        page.wait_for_function("() => window.__r8fReleasePatch !== null", timeout=5000)

        # Unmount Diagrams -> Remount with initial + filter GETs held
        navigate(page, "# alice-secret")
        page.get_by_test_id("diagrams-view").wait_for(state="detached", timeout=5000)
        page.evaluate("() => { window.__r8fHoldGets = true; }")
        open_view(page, "Diagrams")
        page.wait_for_function("() => window.__r8fHeldGets.length >= 1", timeout=5000)
        page.get_by_label("Filter diagram format").select_option(target_filter)
        page.wait_for_function("() => window.__r8fHeldGets.length >= 2", timeout=5000)

        # Release PATCH (format: mermaid -> d2), then stop holding future GETs and release the 2 stale GETs
        page.evaluate("() => { window.__r8fReleasePatch(); }")
        page.wait_for_function("() => window.__r8fPatchDone === true", timeout=5000)
        page.evaluate(
            """
            () => {
              window.__r8fHoldGets = false;
              const pending = window.__r8fHeldGets.splice(0);
              window.__restoreR8f();
              for (const fn of pending) fn();
            }
            """
        )
        expected_count = (r8p2_total - 1) if target_filter == "mermaid" else 1
        page.wait_for_function(
            f"() => document.querySelector('[data-testid=\"diagrams-count\"]')?.textContent === '{expected_count} diagram(s)' && document.querySelectorAll('[data-testid^=\"diagram-item-\"]').length === {expected_count}",
            timeout=5000,
        )
        if target_filter == "mermaid":
            assert "d2 ·" not in page.get_by_test_id("diagrams-list").inner_text(), (
                "R8 P2: D2 diagram leaked into Mermaid filtered list!"
            )
        else:
            assert "Arch Diagram Twice Safe" in page.get_by_test_id("diagrams-list").inner_text(), (
                "R8 P2: Newly converted D2 diagram missing from D2 filtered list!"
            )

        # Restore Arch Diagram back to mermaid for next sub-scenario / downstream checks
        page.get_by_label("Filter diagram format").select_option("")
        page.wait_for_function(
            f"() => document.querySelectorAll('[data-testid^=\"diagram-item-\"]').length === {r8p2_total}",
            timeout=5000,
        )
        page.get_by_test_id("diagrams-list").get_by_text("Arch Diagram Twice Safe").click()
        change_format(page, "mermaid", "flowchart LR\n  Restored --> R8P2")
        page.get_by_test_id("diagram-save-btn").click()
        page.get_by_test_id("diagrams-status-banner").wait_for(timeout=5000)
        console_errors[:] = [e for e in console_errors if e != expected_dgm_503]
