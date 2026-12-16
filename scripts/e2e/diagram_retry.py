from ui import api_req


def run(s):
    s.seed_diagrams("Arch Diagram Twice Safe")
    expected_dgm_409 = "Failed to load resource: the server responded with a status of 409 (Conflict)"
    alice_token = s.alice_token
    arch_dgm = s.arch_dgm
    base_url = s.base_url
    console_errors = s.console_errors
    page = s.page
    # 5f-viii) R6 P1 #1 (active / active-net / retry): Failure while A is selected -> switch B -> A ->
    # MUST restore failed draft & alert, B stays unpolluted; retry failure also persists across B -> A!
    page.get_by_test_id("diagrams-list").get_by_text("Arch Diagram Twice Safe").click()
    page.wait_for_function(
        "() => document.querySelector('[data-testid=\"diagram-editor-heading\"]')?.textContent === 'Arch Diagram Twice Safe'",
        timeout=5000,
    )
    r6_srv = api_req(
        base_url,
        f"/api/plugins/diagrams/diagrams/{arch_dgm['id']}",
        alice_token,
    )["diagram"]
    api_req(
        base_url,
        f"/api/plugins/diagrams/diagrams/{arch_dgm['id']}",
        alice_token,
        method="PATCH",
        body={
            "source": "flowchart LR\n  External --> Active409",
            "expectedVersion": r6_srv["version"],
        },
    )
    page.get_by_test_id("diagram-source-editor").fill("flowchart LR\n  ACTIVE_409 --> TRY1")
    page.get_by_test_id("diagram-save-btn").click()
    page.get_by_test_id("diagram-conflict-banner").wait_for(timeout=5000)
    if expected_dgm_409 in console_errors:
        console_errors.remove(expected_dgm_409)
    # Switch A -> B -> A while keeping component mounted
    page.get_by_test_id("diagrams-list").get_by_text("XSS Diagram").click()
    assert page.get_by_test_id("diagrams-error-banner").count() == 0
    page.get_by_test_id("diagrams-list").get_by_text("Arch Diagram Twice Safe").click()
    page.get_by_test_id("diagram-conflict-banner").wait_for(timeout=5000)
    assert (
        page.get_by_test_id("diagram-source-editor").input_value()
        == "flowchart LR\n  ACTIVE_409 --> TRY1"
    ), "R6 P1 #1: Active 409 draft lost on A->B->A switch!"
    # Edit to TRY2 and fail again -> switch A -> B -> A MUST keep TRY2!
    page.get_by_test_id("diagram-source-editor").fill("flowchart LR\n  ACTIVE_409 --> TRY2")
    page.get_by_test_id("diagram-save-btn").click()
    page.wait_for_timeout(200)
    if expected_dgm_409 in console_errors:
        console_errors.remove(expected_dgm_409)
    page.get_by_test_id("diagrams-list").get_by_text("XSS Diagram").click()
    page.get_by_test_id("diagrams-list").get_by_text("Arch Diagram Twice Safe").click()
    page.get_by_test_id("diagram-conflict-banner").wait_for(timeout=5000)
    assert (
        page.get_by_test_id("diagram-source-editor").input_value()
        == "flowchart LR\n  ACTIVE_409 --> TRY2"
    ), "R6 P1 #1: Retry 409 draft TRY2 lost on A->B->A switch!"
    page.get_by_role("button", name="Reload latest", exact=True).click()
    page.wait_for_function(
        "() => document.querySelector('[data-testid=\"diagram-source-editor\"]')?.value === 'flowchart LR\\n  External --> Active409'",
        timeout=5000,
    )

    # 5f-ix) R6 P2 #2 (queued-net.py): op1 fails with network error, op2 succeeds -> clears superseded error banner!
    page.evaluate(
        """
        () => {
          const origFetch = window.fetch.bind(window);
          window.__r6NetCount = 0;
          window.__r6ReleaseNetFail = null;
          window.__restoreR6Net = () => { window.fetch = origFetch; };
          window.fetch = async (input, init) => {
            const url = typeof input === 'string' ? input : input.url;
            const method = (init?.method || 'GET').toUpperCase();
            if (method === 'PATCH' && url.includes('/api/plugins/diagrams/diagrams/')) {
              window.__r6NetCount += 1;
              if (window.__r6NetCount === 1) {
                await new Promise((resolve) => { window.__r6ReleaseNetFail = resolve; });
                throw new TypeError('Simulated queued failure');
              }
            }
            return origFetch(input, init);
          };
        }
        """
    )
    page.get_by_test_id("diagram-source-editor").fill("flowchart LR\n  QUEUED_OP1 --> FAIL")
    page.get_by_test_id("diagram-save-btn").click()
    page.wait_for_function("() => window.__r6ReleaseNetFail !== null", timeout=5000)
    page.get_by_test_id("diagram-source-editor").fill("flowchart LR\n  QUEUED_OP2 --> OK")
    page.get_by_test_id("diagram-save-btn").click()
    page.evaluate("() => { window.__r6ReleaseNetFail(); window.__restoreR6Net(); }")
    page.wait_for_function(
        "() => (document.querySelector('[data-testid=\"diagrams-status-banner\"]')?.textContent || '').includes('Saved')",
        timeout=5000,
    )
    assert page.get_by_test_id("diagrams-error-banner").count() == 0, (
        "R6 P2 #2: Superseded op1 network error banner survived op2 success!"
    )

    # 5f-x) R6 P2 #3 (filter.py): Format filter switch to D2 interleaved with in-flight PATCH
    # MUST settle on D2 filter results (0 Mermaid items), never stall on old Mermaid list!
    page.evaluate(
        """
        () => {
          const origFetch = window.fetch.bind(window);
          window.__r6FilterHoldPatch = true;
          window.__r6FilterReleasePatch = null;
          window.__r6FilterHoldGet = true;
          window.__r6FilterReleaseGet = null;
          window.__r6FilterPatchDone = false;
          window.__restoreR6Filter = () => { window.fetch = origFetch; };
          window.fetch = async (input, init) => {
            const url = typeof input === 'string' ? input : input.url;
            const method = (init?.method || 'GET').toUpperCase();
            if (window.__r6FilterHoldPatch && method === 'PATCH' && url.includes('/api/plugins/diagrams/diagrams/')) {
              window.__r6FilterHoldPatch = false;
              await new Promise((resolve) => { window.__r6FilterReleasePatch = resolve; });
              const res = await origFetch(input, init);
              window.__r6FilterPatchDone = true;
              return res;
            }
            if (window.__r6FilterHoldGet && method === 'GET' && url.includes('format=d2')) {
              window.__r6FilterHoldGet = false;
              const res = await origFetch(input, init);
              await new Promise((resolve) => { window.__r6FilterReleaseGet = resolve; });
              return res;
            }
            return origFetch(input, init);
          };
        }
        """
    )
    page.get_by_test_id("diagram-source-editor").fill("flowchart LR\n  FILTER_RACE --> OK")
    page.get_by_test_id("diagram-save-btn").click()
    page.wait_for_function("() => window.__r6FilterReleasePatch !== null", timeout=5000)
    page.get_by_label("Filter diagram format").select_option("d2")
    page.wait_for_function("() => window.__r6FilterReleaseGet !== null", timeout=5000)
    page.evaluate("() => { window.__r6FilterReleasePatch(); }")
    page.wait_for_function("() => window.__r6FilterPatchDone === true", timeout=5000)
    page.evaluate("() => { window.__r6FilterReleaseGet(); window.__restoreR6Filter(); }")
    page.wait_for_function(
        "() => (document.querySelector('[data-testid=\"diagrams-view\"]')?.textContent || '').includes('0 diagram(s)') && document.querySelectorAll('[data-testid^=\"diagram-item-\"]').length === 0",
        timeout=5000,
    )
    # Restore filter back to All formats for subsequent checks
    page.get_by_label("Filter diagram format").select_option("")
    page.wait_for_function(
        "() => document.querySelectorAll('[data-testid^=\"diagram-item-\"]').length >= 2",
        timeout=5000,
    )

    # 5f-xi) R7 P1 #1 (edit-retry) & R7 P2 #1 (discard):
    # - Editing further while retry 409 is in flight + switching to B before 409 settles MUST preserve THIRD --> KEEP.
    # - Clicking Reload latest while retry 409 is in flight MUST NOT let the late 409 reactivate discarded draft.
    page.get_by_test_id("diagrams-list").get_by_text("Arch Diagram Twice Safe").click()
    page.wait_for_function(
        "() => document.querySelector('[data-testid=\"diagram-editor-heading\"]')?.textContent === 'Arch Diagram Twice Safe'",
        timeout=5000,
    )
    r7_srv = api_req(
        base_url,
        f"/api/plugins/diagrams/diagrams/{arch_dgm['id']}",
        alice_token,
    )["diagram"]
    api_req(
        base_url,
        f"/api/plugins/diagrams/diagrams/{arch_dgm['id']}",
        alice_token,
        method="PATCH",
        body={
            "source": "flowchart LR\n  External --> R7Base",
            "expectedVersion": r7_srv["version"],
        },
    )
    page.get_by_test_id("diagram-source-editor").fill("flowchart LR\n  R7_TRY --> ONE")
    page.get_by_test_id("diagram-save-btn").click()
    page.get_by_test_id("diagram-conflict-banner").wait_for(timeout=5000)
    if expected_dgm_409 in console_errors:
        console_errors.remove(expected_dgm_409)

    # Hold retry 409 response while editing further to THIRD --> KEEP and switching to B
    page.evaluate(
        """
        () => {
          const origFetch = window.fetch.bind(window);
          window.__r7HoldRetryCount = 2;
          window.__r7ReleaseRetry = null;
          window.__restoreR7Fetch = () => { window.fetch = origFetch; };
          window.fetch = async (input, init) => {
            const url = typeof input === 'string' ? input : input.url;
            const method = (init?.method || 'GET').toUpperCase();
            if (window.__r7HoldRetryCount > 0 && method === 'PATCH' && url.includes('/api/plugins/diagrams/diagrams/')) {
              window.__r7HoldRetryCount -= 1;
              const res = await origFetch(input, init);
              await new Promise((resolve) => { window.__r7ReleaseRetry = resolve; });
              return res;
            }
            return origFetch(input, init);
          };
        }
        """
    )
    page.get_by_test_id("diagram-source-editor").fill("flowchart LR\n  SECOND --> TRY")
    page.get_by_test_id("diagram-save-btn").click()
    page.wait_for_function("() => window.__r7ReleaseRetry !== null", timeout=5000)
    page.get_by_test_id("diagram-source-editor").fill("flowchart LR\n  THIRD --> KEEP")
    page.get_by_test_id("diagrams-list").get_by_text("XSS Diagram").click()
    page.evaluate("() => { const r = window.__r7ReleaseRetry; window.__r7ReleaseRetry = null; r(); }")
    page.wait_for_function(
        "() => document.querySelector('[data-testid=\"diagram-save-btn\"]')?.textContent === 'Save Diagram'",
        timeout=5000,
    )
    if expected_dgm_409 in console_errors:
        console_errors.remove(expected_dgm_409)
    assert page.get_by_test_id("diagrams-error-banner").count() == 0, (
        "R7 P1 #1: B was polluted by A's retry 409!"
    )
    page.get_by_test_id("diagrams-list").get_by_text("Arch Diagram Twice Safe").click()
    page.get_by_test_id("diagram-conflict-banner").wait_for(timeout=5000)
    assert (
        page.get_by_test_id("diagram-source-editor").input_value()
        == "flowchart LR\n  THIRD --> KEEP"
    ), "R7 P1 #1: Late 409 while on B overwrote newer THIRD --> KEEP draft!"

    # Now test R7 P2 #1 (discard): retry again (held), click Reload latest, release late 409 -> stays External --> R7Base!
    page.get_by_test_id("diagram-source-editor").fill("flowchart LR\n  DISCARD --> ME")
    page.get_by_test_id("diagram-save-btn").click()
    page.wait_for_function("() => window.__r7ReleaseRetry !== null", timeout=5000)
    page.get_by_role("button", name="Reload latest", exact=True).click()
    page.wait_for_function(
        "() => (document.querySelector('[data-testid=\"diagram-source-editor\"]')?.value || '').includes('External --> R7Base')",
        timeout=5000,
    )
    page.evaluate("() => { const r = window.__r7ReleaseRetry; window.__r7ReleaseRetry = null; window.__restoreR7Fetch(); r(); }")
    page.wait_for_function(
        "() => document.querySelector('[data-testid=\"diagram-save-btn\"]')?.textContent === 'Save Diagram'",
        timeout=5000,
    )
    if expected_dgm_409 in console_errors:
        console_errors.remove(expected_dgm_409)
    page.wait_for_timeout(150)
    assert "External --> R7Base" in page.get_by_test_id("diagram-source-editor").input_value(), (
        "R7 P2 #1: Late 409 after Reload latest reactivated discarded draft!"
    )
    assert page.get_by_test_id("diagram-conflict-banner").count() == 0
    page.get_by_test_id("diagrams-list").get_by_text("XSS Diagram").click()
    page.get_by_test_id("diagrams-list").get_by_text("Arch Diagram Twice Safe").click()
    assert "External --> R7Base" in page.get_by_test_id("diagram-source-editor").input_value(), (
        "R7 P2 #1: Reopening after Reload latest restored discarded draft!"
    )
