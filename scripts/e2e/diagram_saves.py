from ui import api_req, navigate, open_view


def run(s):
    s.seed_diagrams("Arch Diagram Ext Preserved")
    expected_dgm_409 = "Failed to load resource: the server responded with a status of 409 (Conflict)"
    alice_token = s.alice_token
    arch_dgm = s.arch_dgm
    base_url = s.base_url
    console_errors = s.console_errors
    page = s.page
    # 5f-v) R5 P1 #1 (twice.py): Consecutive saves op1 (First --> Body) + op2 (Second --> Body) ->
    # switch A -> B -> A -> release op1 response (v2) while holding op2 before send -> Refresh ->
    # rename title -> release op2 (v3) -> save title -> DB MUST keep Second --> Body!
    page.evaluate(
        """
        () => {
          const origFetch = window.fetch.bind(window);
          window.__r5PatchCount = 0;
          window.__r5ReleaseOp1Resp = null;
          window.__r5ReleaseOp2Send = null;
          window.__r5Op2Done = false;
          window.__restoreR5Twice = () => { window.fetch = origFetch; };
          window.fetch = async (input, init) => {
            const url = typeof input === 'string' ? input : input.url;
            const method = (init?.method || 'GET').toUpperCase();
            if (method === 'PATCH' && url.includes('/api/plugins/diagrams/diagrams/')) {
              window.__r5PatchCount += 1;
              if (window.__r5PatchCount === 1) {
                const res = await origFetch(input, init);
                await new Promise((resolve) => { window.__r5ReleaseOp1Resp = resolve; });
                return res;
              }
              if (window.__r5PatchCount === 2) {
                await new Promise((resolve) => { window.__r5ReleaseOp2Send = resolve; });
                const res = await origFetch(input, init);
                window.__r5Op2Done = true;
                return res;
              }
            }
            return origFetch(input, init);
          };
        }
        """
    )
    page.get_by_test_id("diagram-source-editor").fill("flowchart LR\n  First --> Body")
    page.get_by_test_id("diagram-save-btn").click()
    page.wait_for_function("() => window.__r5ReleaseOp1Resp !== null", timeout=5000)

    page.get_by_test_id("diagram-source-editor").fill("flowchart LR\n  Second --> Body")
    page.get_by_test_id("diagram-save-btn").click()

    # Switch A -> B -> A while op1 & op2 are pending
    page.get_by_test_id("diagrams-list").get_by_text("XSS Diagram").click()
    page.wait_for_function(
        "() => document.querySelector('[data-testid=\"diagram-editor-heading\"]')?.textContent === 'XSS Diagram'",
        timeout=5000,
    )
    page.get_by_test_id("diagrams-list").get_by_text("Arch Diagram Ext Preserved").click()
    page.wait_for_function(
        "() => document.querySelector('[data-testid=\"diagram-source-editor\"]')?.value === 'flowchart LR\\n  Second --> Body'",
        timeout=5000,
    )

    # Release op1 response -> op2 enters send gate
    page.evaluate("() => { window.__r5ReleaseOp1Resp(); }")
    page.wait_for_function("() => window.__r5ReleaseOp2Send !== null", timeout=5000)

    # Refresh while op2 is held before sending -> MUST NOT clobber Second --> Body!
    page.get_by_role("button", name="Refresh", exact=True).click()
    page.wait_for_timeout(200)
    assert (
        page.get_by_test_id("diagram-source-editor").input_value()
        == "flowchart LR\n  Second --> Body"
    ), "R5 P1 #1: Refresh clobbered pending op2 Second --> Body with op1 First --> Body!"

    # Rename title only, release op2, then save title -> DB MUST keep Second --> Body!
    page.get_by_label("Edit diagram title").fill("Arch Diagram Twice Safe")
    page.evaluate("() => { window.__r5ReleaseOp2Send(); window.__restoreR5Twice(); }")
    page.wait_for_function("() => window.__r5Op2Done === true", timeout=5000)
    page.wait_for_timeout(150)
    page.get_by_test_id("diagram-save-btn").click()
    page.wait_for_function(
        "() => (document.querySelector('[data-testid=\"diagrams-status-banner\"]')?.textContent || '').includes('Arch Diagram Twice Safe')",
        timeout=5000,
    )
    r5_twice_db = api_req(
        base_url,
        f"/api/plugins/diagrams/diagrams/{arch_dgm['id']}",
        alice_token,
    )["diagram"]
    assert r5_twice_db["title"] == "Arch Diagram Twice Safe"
    assert r5_twice_db["source"] == "flowchart LR\n  Second --> Body", (
        f"R5 P1 #1: Consecutive save lost Second --> Body: {r5_twice_db}"
    )

    # 5f-vi) R5 P1 #2 (other.py): Save A (hold before send) -> switch to B -> external bumps A ->
    # release A's PATCH (409) -> B MUST have 0 errors -> switch back to A -> recovers draft & conflict
    # across Refresh AND B -> A again!
    page.evaluate(
        """
        () => {
          const origFetch = window.fetch.bind(window);
          window.__r5OtherHold = true;
          window.__r5OtherRelease = null;
          window.__restoreR5Other = () => { window.fetch = origFetch; };
          window.fetch = async (input, init) => {
            const url = typeof input === 'string' ? input : input.url;
            const method = (init?.method || 'GET').toUpperCase();
            if (window.__r5OtherHold && method === 'PATCH' && url.includes('/api/plugins/diagrams/diagrams/')) {
              window.__r5OtherHold = false;
              await new Promise((resolve) => { window.__r5OtherRelease = resolve; });
              return origFetch(input, init);
            }
            return origFetch(input, init);
          };
        }
        """
    )
    page.get_by_test_id("diagram-source-editor").fill("flowchart LR\n  OTHER_SWITCH --> DRAFT")
    page.get_by_test_id("diagram-save-btn").click()
    page.wait_for_function("() => window.__r5OtherRelease !== null", timeout=5000)

    # Switch to B while component stays mounted
    page.get_by_test_id("diagrams-list").get_by_text("XSS Diagram").click()
    page.wait_for_function(
        "() => document.querySelector('[data-testid=\"diagram-editor-heading\"]')?.textContent === 'XSS Diagram'",
        timeout=5000,
    )
    api_req(
        base_url,
        f"/api/plugins/diagrams/diagrams/{arch_dgm['id']}",
        alice_token,
        method="PATCH",
        body={
            "source": "flowchart LR\n  External --> OtherConflict",
            "expectedVersion": r5_twice_db["version"],
        },
    )
    page.evaluate("() => { window.__r5OtherRelease(); window.__restoreR5Other(); }")
    page.wait_for_timeout(200)
    if expected_dgm_409 in console_errors:
        console_errors.remove(expected_dgm_409)
    # Diagram B MUST NOT be polluted by A's conflict banner!
    assert page.get_by_test_id("diagrams-error-banner").count() == 0, (
        "R5 P1 #2: Diagram A's save error polluted Diagram B!"
    )
    assert page.get_by_test_id("diagram-conflict-banner").count() == 0, (
        "R5 P1 #2: Diagram A's conflict banner polluted Diagram B!"
    )

    # Switch back to A -> recovers OTHER_SWITCH --> DRAFT + conflict banner across Refresh & B->A!
    page.get_by_test_id("diagrams-list").get_by_text("Arch Diagram Twice Safe").click()
    page.get_by_test_id("diagram-conflict-banner").wait_for(timeout=5000)
    assert (
        page.get_by_test_id("diagram-source-editor").input_value()
        == "flowchart LR\n  OTHER_SWITCH --> DRAFT"
    )
    page.get_by_role("button", name="Refresh", exact=True).click()
    page.wait_for_timeout(200)
    assert (
        page.get_by_test_id("diagram-source-editor").input_value()
        == "flowchart LR\n  OTHER_SWITCH --> DRAFT"
    )
    page.get_by_test_id("diagrams-list").get_by_text("XSS Diagram").click()
    page.get_by_test_id("diagrams-list").get_by_text("Arch Diagram Twice Safe").click()
    page.get_by_test_id("diagram-conflict-banner").wait_for(timeout=5000)
    assert (
        page.get_by_test_id("diagram-source-editor").input_value()
        == "flowchart LR\n  OTHER_SWITCH --> DRAFT"
    )
    page.get_by_role("button", name="Reload latest", exact=True).click()
    page.wait_for_function(
        "() => document.querySelector('[data-testid=\"diagram-source-editor\"]')?.value === 'flowchart LR\\n  External --> OtherConflict'",
        timeout=5000,
    )

    # 5f-vii) R5 P2 #1 (initial.py): Cross-mount save_succeeded interleaving with initial list GET
    # MUST still show full totalCount, all list items, and default editor with updated vN!
    page.evaluate(
        """
        () => {
          const origFetch = window.fetch.bind(window);
          window.__r5InitHoldPatch = true;
          window.__r5InitReleasePatch = null;
          window.__r5InitHoldGet = false;
          window.__r5InitReleaseGet = null;
          window.__r5InitPatchDone = false;
          window.__restoreR5Init = () => { window.fetch = origFetch; };
          window.fetch = async (input, init) => {
            const url = typeof input === 'string' ? input : input.url;
            const method = (init?.method || 'GET').toUpperCase();
            if (window.__r5InitHoldPatch && method === 'PATCH' && url.includes('/api/plugins/diagrams/diagrams/')) {
              window.__r5InitHoldPatch = false;
              await new Promise((resolve) => { window.__r5InitReleasePatch = resolve; });
              const res = await origFetch(input, init);
              window.__r5InitPatchDone = true;
              return res;
            }
            if (window.__r5InitHoldGet && method === 'GET' && url.includes('/diagrams?')) {
              window.__r5InitHoldGet = false;
              const res = await origFetch(input, init);
              await new Promise((resolve) => { window.__r5InitReleaseGet = resolve; });
              return res;
            }
            return origFetch(input, init);
          };
        }
        """
    )
    page.get_by_test_id("diagram-source-editor").fill("flowchart LR\n  INITIAL_RACE --> OK")
    page.get_by_test_id("diagram-save-btn").click()
    page.wait_for_function("() => window.__r5InitReleasePatch !== null", timeout=5000)

    navigate(page, "# alice-secret")
    page.get_by_test_id("diagrams-view").wait_for(state="detached", timeout=5000)
    page.evaluate("() => { window.__r5InitHoldGet = true; }")
    open_view(page, "Diagrams")
    page.wait_for_function("() => window.__r5InitReleaseGet !== null", timeout=5000)

    # Release PATCH first (cross-mount save_succeeded while initial GET is still held), then release initial GET!
    page.evaluate("() => { window.__r5InitReleasePatch(); }")
    page.wait_for_function("() => window.__r5InitPatchDone === true", timeout=5000)
    page.wait_for_timeout(100)
    page.evaluate("() => { window.__r5InitReleaseGet(); window.__restoreR5Init(); }")
    page.get_by_test_id("diagram-editor-heading").wait_for(timeout=5000)
    assert page.locator('[data-testid^="diagram-item-"]').count() >= 2, (
        "R5 P2 #1: Cross-mount save_succeeded dropped initial list items!"
    )
    assert "0 diagram(s)" not in page.get_by_test_id("diagrams-view").inner_text(), (
        "R5 P2 #1: Cross-mount save_succeeded left totalCount at 0!"
    )
