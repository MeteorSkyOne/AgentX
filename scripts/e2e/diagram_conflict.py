from ui import api_req, navigate, open_view


def run(s):
    s.seed_diagrams("Arch Diagram")
    alice_token = s.alice_token
    arch_dgm = s.arch_dgm
    base_url = s.base_url
    console_errors = s.console_errors
    page = s.page
    # 5f-ii) R3 P1 #2: Save A (hold response after server persists v2) -> switch A -> B -> A ->
    # release PATCH response -> rename only A's title & save -> DB MUST preserve SAVE --> THIS!
    page.get_by_role("button", name="Refresh", exact=True).click()
    page.wait_for_function(
        "() => document.querySelectorAll('[data-testid^=\"diagram-item-\"]').length < 20",
        timeout=5000,
    )
    page.get_by_test_id("diagrams-list").get_by_text("Arch Diagram").click()
    page.wait_for_function(
        "() => document.querySelector('[data-testid=\"diagram-editor-heading\"]')?.textContent === 'Arch Diagram'",
        timeout=5000,
    )
    page.evaluate(
        """
        () => {
          const origFetch = window.fetch.bind(window);
          window.__r3HoldPatchResp = true;
          window.__r3ReleasePatchResp = null;
          window.__restoreR3PatchResp = () => { window.fetch = origFetch; };
          window.fetch = async (input, init) => {
            const url = typeof input === 'string' ? input : input.url;
            const method = (init?.method || 'GET').toUpperCase();
            if (window.__r3HoldPatchResp && method === 'PATCH' && url.includes('/api/plugins/diagrams/diagrams/')) {
              window.__r3HoldPatchResp = false;
              const res = await origFetch(input, init);
              await new Promise((resolve) => { window.__r3ReleasePatchResp = resolve; });
              return res;
            }
            return origFetch(input, init);
          };
        }
        """
    )
    page.get_by_test_id("diagram-source-editor").fill("flowchart LR\n  REOPEN_SAVE --> PRESERVED")
    page.get_by_test_id("diagram-save-btn").click()
    page.wait_for_function("() => window.__r3ReleasePatchResp !== null", timeout=5000)

    # Switch A -> B -> A while PATCH response is held
    page.get_by_test_id("diagrams-list").get_by_text("XSS Diagram").click()
    page.wait_for_function(
        "() => document.querySelector('[data-testid=\"diagram-editor-heading\"]')?.textContent === 'XSS Diagram'",
        timeout=5000,
    )
    page.get_by_test_id("diagrams-list").get_by_text("Arch Diagram").click()
    page.wait_for_function(
        "() => document.querySelector('[data-testid=\"diagram-editor-heading\"]')?.textContent === 'Arch Diagram'",
        timeout=5000,
    )
    page.evaluate("() => { window.__r3ReleasePatchResp(); window.__restoreR3PatchResp(); }")
    page.wait_for_timeout(150)
    assert page.get_by_test_id("diagram-source-editor").input_value() == "flowchart LR\n  REOPEN_SAVE --> PRESERVED", (
        "R3 P1 #2: Reopening A during in-flight save lost REOPEN_SAVE --> PRESERVED!"
    )
    page.get_by_label("Edit diagram title").fill("Arch Diagram Renamed")
    page.get_by_test_id("diagram-save-btn").click()
    page.wait_for_function(
        "() => (document.querySelector('[data-testid=\"diagrams-status-banner\"]')?.textContent || '').includes('Arch Diagram Renamed')",
        timeout=5000,
    )
    arch_after_reopen = api_req(
        base_url,
        f"/api/plugins/diagrams/diagrams/{arch_dgm['id']}",
        alice_token,
    )["diagram"]
    assert arch_after_reopen["title"] == "Arch Diagram Renamed"
    assert "REOPEN_SAVE --> PRESERVED" in arch_after_reopen["source"], (
        f"R3 P1 #2: Confirmed save lost after A->B->A reopen & rename: {arch_after_reopen}"
    )

    # 5f-iii) R4 P1 #1: Save A (hold v2 PATCH response) -> switch A -> B -> A -> external client updates A to v3
    # (source + description) -> Refresh (editor shows v3) -> release stale v2 PATCH -> rename title & save ->
    # MUST preserve external v3 source AND description!
    page.evaluate(
        """
        () => {
          const origFetch = window.fetch.bind(window);
          window.__r4HoldPatchResp = true;
          window.__r4ReleasePatchResp = null;
          window.__restoreR4PatchResp = () => { window.fetch = origFetch; };
          window.fetch = async (input, init) => {
            const url = typeof input === 'string' ? input : input.url;
            const method = (init?.method || 'GET').toUpperCase();
            if (window.__r4HoldPatchResp && method === 'PATCH' && url.includes('/api/plugins/diagrams/diagrams/')) {
              window.__r4HoldPatchResp = false;
              const res = await origFetch(input, init);
              await new Promise((resolve) => { window.__r4ReleasePatchResp = resolve; });
              return res;
            }
            return origFetch(input, init);
          };
        }
        """
    )
    page.get_by_test_id("diagram-source-editor").fill("flowchart LR\n  STALE_V2 --> DRAFT")
    page.get_by_test_id("diagram-save-btn").click()
    page.wait_for_function("() => window.__r4ReleasePatchResp !== null", timeout=5000)

    # Switch A -> B -> A so reopened editor inherits in-flight chain
    page.get_by_test_id("diagrams-list").get_by_text("XSS Diagram").click()
    page.wait_for_function(
        "() => document.querySelector('[data-testid=\"diagram-editor-heading\"]')?.textContent === 'XSS Diagram'",
        timeout=5000,
    )
    page.get_by_test_id("diagrams-list").get_by_text("Arch Diagram Renamed").click()
    page.wait_for_function(
        "() => document.querySelector('[data-testid=\"diagram-editor-heading\"]')?.textContent === 'Arch Diagram Renamed'",
        timeout=5000,
    )

    # External client bumps server to next version with distinct source + description
    server_before_ext = api_req(
        base_url,
        f"/api/plugins/diagrams/diagrams/{arch_dgm['id']}",
        alice_token,
    )["diagram"]
    ext_v3 = api_req(
        base_url,
        f"/api/plugins/diagrams/diagrams/{arch_dgm['id']}",
        alice_token,
        method="PATCH",
        body={
            "source": "flowchart LR\n  External --> UpdateV3",
            "description": "External authoritative description",
            "expectedVersion": server_before_ext["version"],
        },
    )["diagram"]

    page.get_by_role("button", name="Refresh", exact=True).click()
    page.wait_for_function(
        "() => document.querySelector('[data-testid=\"diagram-source-editor\"]')?.value === 'flowchart LR\\n  External --> UpdateV3'",
        timeout=5000,
    )

    # Release stale earlier PATCH response -> MUST NOT overwrite v3 source, description, or list item!
    page.evaluate("() => { window.__r4ReleasePatchResp(); window.__restoreR4PatchResp(); }")
    page.wait_for_timeout(150)
    assert (
        page.get_by_test_id("diagram-source-editor").input_value()
        == "flowchart LR\n  External --> UpdateV3"
    ), "R4 P1 #1: Stale PATCH response overwrote refreshed external v3 source!"

    page.get_by_label("Edit diagram title").fill("Arch Diagram Ext Preserved")
    page.get_by_test_id("diagram-save-btn").click()
    page.wait_for_function(
        "() => (document.querySelector('[data-testid=\"diagrams-status-banner\"]')?.textContent || '').includes('Arch Diagram Ext Preserved')",
        timeout=5000,
    )
    after_r4_p1 = api_req(
        base_url,
        f"/api/plugins/diagrams/diagrams/{arch_dgm['id']}",
        alice_token,
    )["diagram"]
    assert after_r4_p1["version"] == ext_v3["version"] + 1
    assert after_r4_p1["source"] == "flowchart LR\n  External --> UpdateV3", (
        f"R4 P1 #1: External v3 source lost: {after_r4_p1}"
    )
    assert after_r4_p1["description"] == "External authoritative description", (
        f"R4 P1 #1: External v3 description lost: {after_r4_p1}"
    )

    # 5f-iv) R4 P1 #2: Cross-mount save failure (409 conflict, network failure, and edit-during-remount 409)
    # 1. Cross-mount 409 conflict: hold PATCH before sending -> unmount -> remount -> open A -> external bumps ->
    #    release PATCH (409) -> conflict banner + dirty -> Refresh MUST keep draft -> Reload latest loads external!
    expected_dgm_409 = "Failed to load resource: the server responded with a status of 409 (Conflict)"
    page.evaluate(
        """
        () => {
          const origFetch = window.fetch.bind(window);
          window.__r4HoldBeforeSend = true;
          window.__r4ReleaseBeforeSend = null;
          window.__restoreR4BeforeSend = () => { window.fetch = origFetch; };
          window.fetch = async (input, init) => {
            const url = typeof input === 'string' ? input : input.url;
            const method = (init?.method || 'GET').toUpperCase();
            if (window.__r4HoldBeforeSend && method === 'PATCH' && url.includes('/api/plugins/diagrams/diagrams/')) {
              window.__r4HoldBeforeSend = false;
              await new Promise((resolve) => { window.__r4ReleaseBeforeSend = resolve; });
              return origFetch(input, init);
            }
            return origFetch(input, init);
          };
        }
        """
    )
    page.get_by_test_id("diagram-source-editor").fill("flowchart LR\n  REMOUNT_409 --> DRAFT")
    page.get_by_test_id("diagram-save-btn").click()
    page.wait_for_function("() => window.__r4ReleaseBeforeSend !== null", timeout=5000)

    navigate(page, "# alice-secret")
    page.get_by_test_id("diagrams-view").wait_for(state="detached", timeout=5000)
    open_view(page, "Diagrams")
    page.get_by_test_id("diagrams-view").wait_for(timeout=5000)
    page.get_by_test_id("diagrams-list").get_by_text("Arch Diagram Ext Preserved").click()
    page.wait_for_function(
        "() => document.querySelector('[data-testid=\"diagram-source-editor\"]')?.value === 'flowchart LR\\n  REMOUNT_409 --> DRAFT'",
        timeout=5000,
    )

    # External updates A before held PATCH is sent
    api_req(
        base_url,
        f"/api/plugins/diagrams/diagrams/{arch_dgm['id']}",
        alice_token,
        method="PATCH",
        body={
            "source": "flowchart LR\n  External --> RemountConflict",
            "expectedVersion": after_r4_p1["version"],
        },
    )
    page.evaluate("() => { window.__r4ReleaseBeforeSend(); window.__restoreR4BeforeSend(); }")
    page.get_by_test_id("diagram-conflict-banner").wait_for(timeout=5000)
    page.get_by_test_id("diagrams-error-banner").wait_for(timeout=5000)
    if expected_dgm_409 in console_errors:
        console_errors.remove(expected_dgm_409)

    # Refresh MUST preserve user's draft after cross-mount 409!
    page.get_by_role("button", name="Refresh", exact=True).click()
    page.wait_for_timeout(200)
    assert (
        page.get_by_test_id("diagram-source-editor").input_value()
        == "flowchart LR\n  REMOUNT_409 --> DRAFT"
    ), "R4 P1 #2: Refresh wiped cross-mount 409 draft!"

    # Clicking Reload latest cleanly accepts external version
    page.get_by_role("button", name="Reload latest", exact=True).click()
    page.wait_for_function(
        "() => document.querySelector('[data-testid=\"diagram-source-editor\"]')?.value === 'flowchart LR\\n  External --> RemountConflict'",
        timeout=5000,
    )

    # 2. Cross-mount network failure: hold PATCH -> unmount -> remount -> open A -> abort PATCH ->
    #    error banner + dirty -> Refresh MUST keep draft!
    page.evaluate(
        """
        () => {
          const origFetch = window.fetch.bind(window);
          window.__r4FailNextPatch = true;
          window.__r4TriggerNetFail = null;
          window.__restoreR4NetFail = () => { window.fetch = origFetch; };
          window.fetch = async (input, init) => {
            const url = typeof input === 'string' ? input : input.url;
            const method = (init?.method || 'GET').toUpperCase();
            if (window.__r4FailNextPatch && method === 'PATCH' && url.includes('/api/plugins/diagrams/diagrams/')) {
              window.__r4FailNextPatch = false;
              await new Promise((resolve) => { window.__r4TriggerNetFail = resolve; });
              throw new TypeError('Simulated network outage');
            }
            return origFetch(input, init);
          };
        }
        """
    )
    page.get_by_test_id("diagram-source-editor").fill("flowchart LR\n  REMOUNT_NET --> DRAFT")
    page.get_by_test_id("diagram-save-btn").click()
    page.wait_for_function("() => window.__r4TriggerNetFail !== null", timeout=5000)

    navigate(page, "# alice-secret")
    page.get_by_test_id("diagrams-view").wait_for(state="detached", timeout=5000)
    open_view(page, "Diagrams")
    page.get_by_test_id("diagrams-view").wait_for(timeout=5000)
    page.get_by_test_id("diagrams-list").get_by_text("Arch Diagram Ext Preserved").click()
    page.wait_for_function(
        "() => document.querySelector('[data-testid=\"diagram-source-editor\"]')?.value === 'flowchart LR\\n  REMOUNT_NET --> DRAFT'",
        timeout=5000,
    )
    page.evaluate("() => { window.__r4TriggerNetFail(); window.__restoreR4NetFail(); }")
    page.get_by_test_id("diagrams-error-banner").wait_for(timeout=5000)
    assert "Simulated network outage" in page.get_by_test_id("diagrams-error-banner").inner_text()
    page.get_by_role("button", name="Refresh", exact=True).click()
    page.wait_for_timeout(200)
    assert (
        page.get_by_test_id("diagram-source-editor").input_value()
        == "flowchart LR\n  REMOUNT_NET --> DRAFT"
    ), "R4 P1 #2: Refresh wiped cross-mount network-failure draft!"

    # 3. Cross-mount 409 while continuing to edit after remount -> newly edited draft preserved across Refresh!
    cur_after_net = api_req(
        base_url,
        f"/api/plugins/diagrams/diagrams/{arch_dgm['id']}",
        alice_token,
    )["diagram"]
    page.evaluate(
        """
        () => {
          const origFetch = window.fetch.bind(window);
          window.__r4HoldEditConflict = true;
          window.__r4ReleaseEditConflict = null;
          window.__restoreR4EditConflict = () => { window.fetch = origFetch; };
          window.fetch = async (input, init) => {
            const url = typeof input === 'string' ? input : input.url;
            const method = (init?.method || 'GET').toUpperCase();
            if (window.__r4HoldEditConflict && method === 'PATCH' && url.includes('/api/plugins/diagrams/diagrams/')) {
              window.__r4HoldEditConflict = false;
              await new Promise((resolve) => { window.__r4ReleaseEditConflict = resolve; });
              return origFetch(input, init);
            }
            return origFetch(input, init);
          };
        }
        """
    )
    page.get_by_test_id("diagram-source-editor").fill("flowchart LR\n  REMOUNT_EDIT --> STEP1")
    page.get_by_test_id("diagram-save-btn").click()
    page.wait_for_function("() => window.__r4ReleaseEditConflict !== null", timeout=5000)

    navigate(page, "# alice-secret")
    page.get_by_test_id("diagrams-view").wait_for(state="detached", timeout=5000)
    open_view(page, "Diagrams")
    page.get_by_test_id("diagrams-view").wait_for(timeout=5000)
    page.get_by_test_id("diagrams-list").get_by_text("Arch Diagram Ext Preserved").click()
    page.wait_for_function(
        "() => document.querySelector('[data-testid=\"diagram-source-editor\"]')?.value === 'flowchart LR\\n  REMOUNT_EDIT --> STEP1'",
        timeout=5000,
    )
    # Continue editing BEFORE held PATCH fails with 409!
    page.get_by_test_id("diagram-source-editor").fill("flowchart LR\n  REMOUNT_EDIT --> STEP2")
    api_req(
        base_url,
        f"/api/plugins/diagrams/diagrams/{arch_dgm['id']}",
        alice_token,
        method="PATCH",
        body={
            "source": "flowchart LR\n  External --> EditConflict",
            "expectedVersion": cur_after_net["version"],
        },
    )
    page.evaluate("() => { window.__r4ReleaseEditConflict(); window.__restoreR4EditConflict(); }")
    page.get_by_test_id("diagram-conflict-banner").wait_for(timeout=5000)
    if expected_dgm_409 in console_errors:
        console_errors.remove(expected_dgm_409)
    page.get_by_role("button", name="Refresh", exact=True).click()
    page.wait_for_timeout(200)
    assert (
        page.get_by_test_id("diagram-source-editor").input_value()
        == "flowchart LR\n  REMOUNT_EDIT --> STEP2"
    ), "R4 P1 #2: Continuing to edit during cross-mount 409 lost STEP2 draft!"
    page.get_by_role("button", name="Reload latest", exact=True).click()
    page.wait_for_function(
        "() => document.querySelector('[data-testid=\"diagram-source-editor\"]')?.value === 'flowchart LR\\n  External --> EditConflict'",
        timeout=5000,
    )
