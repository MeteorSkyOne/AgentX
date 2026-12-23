from playwright.sync_api import expect
from ui import api_req, navigate, open_view


def run(s):
    alice_token = s.alice_token
    base_url = s.base_url
    console_errors = s.console_errors
    page = s.page
    project_id = s.project_id
    # M3 Batch 5: @agentx/plugin-diagrams (SQLite p_diagrams_* persistence, org/project isolation,
    # SVG XSS sandboxing via blob: <img>, malformed syntax fallback & recovery, zoom/modal preview,
    # consecutive save/remount/switch/create/stale-GET races, and inline Chat markdown.codeBlocks)
    open_view(page, "Diagrams")
    page.get_by_test_id("diagrams-view").wait_for(timeout=5000)

    # 1. Create a Mermaid flowchart -> renders sanitized SVG via blob: <img> with naturalWidth > 0
    page.get_by_label("New diagram title").fill("Arch Diagram")
    page.get_by_label("New diagram description").fill("Core architecture")
    page.get_by_label("New diagram source").fill("flowchart LR\n  Kernel[Kernel] --> Plugin[Diagrams]")
    page.get_by_role("button", name="Create Diagram", exact=True).click()
    page.wait_for_function(
        """
        () => {
          const img = document.querySelector('[data-testid="diagram-studio-image"]');
          return Boolean(img && img.src.startsWith('blob:') && img.complete && img.naturalWidth > 0);
        }
        """,
        timeout=8000,
    )

    # Verify zoom controls + fullscreen modal open & close
    page.get_by_label("Zoom in diagram").click()
    assert page.get_by_test_id("diagram-studio-zoom-label").inner_text() == "125%"
    page.get_by_label("Expand diagram preview").click()
    modal = page.get_by_test_id("diagram-studio-modal")
    modal_image = modal.get_by_test_id("diagram-studio-modal-image")
    modal_image.hover()
    page.mouse.wheel(0, -120)
    # covers: plugins/diagrams/src/web/DiagramFullscreenModal.tsx
    expect(modal).to_contain_text("Zoom 150%")
    page.get_by_role("button", name="Close", exact=True).click()
    page.get_by_test_id("diagram-studio-modal").wait_for(state="detached", timeout=5000)
    page.get_by_label("Reset diagram zoom").click()
    assert page.get_by_test_id("diagram-studio-zoom-label").inner_text() == "100%"

    # 2. XSS immunity: hostile labels render safely with 0 script execution and 0 console/page errors
    page.get_by_label("New diagram title").fill("XSS Diagram")
    page.get_by_label("New diagram source").fill(
        'flowchart TD\n  A["<script>window.__dgmXss=1</script><img src=x onerror=window.__dgmXss=2>"] --> B["javascript:window.__dgmXss=3"]'
    )
    page.get_by_role("button", name="Create Diagram", exact=True).click()
    page.wait_for_function(
        """
        () => {
          const h = document.querySelector('[data-testid="diagram-editor-heading"]');
          const img = document.querySelector('[data-testid="diagram-studio-image"]');
          return Boolean(h && h.textContent === 'XSS Diagram' && img && img.src.startsWith('blob:') && img.complete && img.naturalWidth > 0);
        }
        """,
        timeout=8000,
    )
    assert page.evaluate("() => typeof window.__dgmXss === 'undefined'"), "XSS payload executed in diagram preview!"

    # 3. Malformed Mermaid syntax -> graceful error fallback with raw source -> recover cleanly
    assert not console_errors, f"Unexpected console errors before intentional diagram 400: {console_errors}"
    page.get_by_test_id("diagram-source-editor").fill("not a valid mermaid header %%%")
    page.get_by_test_id("diagram-studio-error").wait_for(timeout=5000)
    assert "not a valid mermaid header" in page.get_by_test_id("diagram-studio-error").inner_text()
    expected_dgm_400 = "Failed to load resource: the server responded with a status of 400 (Bad Request)"
    if expected_dgm_400 in console_errors:
        console_errors.remove(expected_dgm_400)

    page.get_by_test_id("diagram-source-editor").fill("sequenceDiagram\n  Alice->>Bob: Safe")
    page.wait_for_function(
        """
        () => {
          const err = document.querySelector('[data-testid="diagram-studio-error"]');
          const img = document.querySelector('[data-testid="diagram-studio-image"]');
          return !err && Boolean(img && img.src.startsWith('blob:') && img.complete && img.naturalWidth > 0);
        }
        """,
        timeout=8000,
    )

    # 4. Persistence across page reload
    page.reload(wait_until="networkidle")
    open_view(page, "Diagrams")
    page.get_by_test_id("diagrams-view").wait_for(timeout=5000)
    page.wait_for_function(
        "() => (document.querySelector('[data-testid=\"diagrams-count\"]')?.textContent || '').includes('2 diagram(s)')",
        timeout=5000,
    )

    # 5. Edit & Save Races:
    # 5a) Consecutive saves across unmount/remount (hold PATCH v1 -> unmount -> remount -> edit & Save v2 -> release v1 -> server has v2!)
    page.get_by_test_id("diagrams-list").get_by_text("XSS Diagram").click()
    page.wait_for_function(
        "() => document.querySelector('[data-testid=\"diagram-editor-heading\"]')?.textContent === 'XSS Diagram'",
        timeout=5000,
    )
    page.evaluate(
        """
        () => {
          const origFetch = window.fetch.bind(window);
          window.__dgmHoldFirstPatch = true;
          window.__dgmReleaseFirstPatch = null;
          window.__dgmPatchBodies = [];
          window.__dgmHoldNextPost = false;
          window.__dgmReleaseNextPost = null;
          window.__dgmHoldNextListGet = false;
          window.__dgmReleaseNextListGet = null;
          window.__restoreDgmFetch = () => { window.fetch = origFetch; };
          window.fetch = async (input, init) => {
            const url = typeof input === 'string' ? input : input.url;
            const method = (init?.method || 'GET').toUpperCase();
            if (method === 'PATCH' && url.includes('/api/plugins/diagrams/diagrams/')) {
              window.__dgmPatchBodies.push(typeof init?.body === 'string' ? init.body : '');
              if (window.__dgmHoldFirstPatch) {
                window.__dgmHoldFirstPatch = false;
                await new Promise((resolve) => { window.__dgmReleaseFirstPatch = resolve; });
              }
              return origFetch(input, init);
            }
            if (method === 'POST' && url.includes('/api/plugins/diagrams/projects/') && url.endsWith('/diagrams') && window.__dgmHoldNextPost) {
              window.__dgmHoldNextPost = false;
              const res = await origFetch(input, init);
              await new Promise((resolve) => { window.__dgmReleaseNextPost = resolve; });
              return res;
            }
            if (method === 'GET' && url.includes('/api/plugins/diagrams/projects/') && url.includes('/diagrams') && window.__dgmHoldNextListGet) {
              window.__dgmHoldNextListGet = false;
              const res = await origFetch(input, init);
              await new Promise((resolve) => { window.__dgmReleaseNextListGet = resolve; });
              return res;
            }
            return origFetch(input, init);
          };
        }
        """
    )
    page.get_by_test_id("diagram-source-editor").fill("flowchart TD\n  V1[Version 1] --> End")
    page.get_by_test_id("diagram-save-btn").click()
    page.wait_for_function("() => window.__dgmReleaseFirstPatch !== null", timeout=5000)

    # Unmount DiagramsView while PATCH v1 is paused pre-send, then remount and save v2!
    navigate(page, "# alice-secret")
    page.get_by_test_id("diagrams-view").wait_for(state="detached", timeout=5000)
    open_view(page, "Diagrams")
    page.get_by_test_id("diagrams-view").wait_for(timeout=5000)
    page.get_by_test_id("diagrams-list").get_by_text("XSS Diagram").click()
    page.wait_for_function(
        "() => document.querySelector('[data-testid=\"diagram-editor-heading\"]')?.textContent === 'XSS Diagram'",
        timeout=5000,
    )
    page.get_by_test_id("diagram-source-editor").fill("flowchart TD\n  V2[Version 2] --> End")
    page.get_by_test_id("diagram-save-btn").click()
    page.wait_for_timeout(120)
    # v2 MUST wait in module queue behind v1 (only 1 PATCH sent so far!)
    assert page.evaluate("() => window.__dgmPatchBodies.length") == 1
    page.evaluate("() => { window.__dgmReleaseFirstPatch(); }")
    page.wait_for_function(
        "() => (document.querySelector('[data-testid=\"diagrams-status-banner\"]')?.textContent || '').includes('v3')",
        timeout=5000,
    )
    dgm_list_after_seq = api_req(
        base_url,
        f"/api/plugins/diagrams/projects/{project_id}/diagrams",
        alice_token,
    )["diagrams"]
    xss_dgm = next(d for d in dgm_list_after_seq if d["title"] == "XSS Diagram")
    assert "V2[Version 2]" in xss_dgm["source"], f"Expected V2 persisted, got: {xss_dgm['source']!r}"
    assert xss_dgm["version"] == 3

    # 5b) Switch diagram during in-flight PATCH A -> B's editor & draft MUST NOT be overwritten
    page.evaluate("() => { window.__dgmHoldFirstPatch = true; window.__dgmReleaseFirstPatch = null; }")
    page.get_by_test_id("diagram-source-editor").fill("flowchart TD\n  V3[Version 3] --> End")
    page.get_by_test_id("diagram-save-btn").click()
    page.wait_for_function("() => window.__dgmReleaseFirstPatch !== null", timeout=5000)

    page.get_by_test_id("diagrams-list").get_by_text("Arch Diagram").click()
    page.wait_for_function(
        "() => document.querySelector('[data-testid=\"diagram-editor-heading\"]')?.textContent === 'Arch Diagram'",
        timeout=5000,
    )
    page.get_by_test_id("diagram-source-editor").fill("flowchart LR\n  B_Draft --> Keep")
    page.evaluate("() => { window.__dgmReleaseFirstPatch(); }")
    page.wait_for_timeout(200)
    assert page.get_by_test_id("diagram-editor-heading").inner_text() == "Arch Diagram"
    assert page.get_by_test_id("diagram-source-editor").input_value() == "flowchart LR\n  B_Draft --> Keep"

    # 5c) Create form draft preservation AND P1 #2 (pre-submit dirty existing diagram MUST NOT be wiped/switched!)
    page.evaluate("() => { window.__dgmHoldNextPost = true; window.__dgmReleaseNextPost = null; }")
    page.get_by_label("New diagram title").fill("Draft One")
    page.get_by_label("New diagram source").fill("flowchart TD\n  One --> Two")
    page.get_by_role("button", name="Create Diagram", exact=True).click()
    page.wait_for_function("() => window.__dgmReleaseNextPost !== null", timeout=5000)
    page.get_by_label("New diagram title").fill("Draft Two Pending")
    page.evaluate("() => { window.__dgmReleaseNextPost(); }")
    page.wait_for_function(
        "() => (document.querySelector('[data-testid=\"diagrams-list\"]')?.textContent || '').includes('Draft One')",
        timeout=5000,
    )
    assert page.get_by_label("New diagram title").input_value() == "Draft Two Pending"
    assert page.get_by_test_id("diagram-editor-heading").inner_text() == "Arch Diagram", (
        "Creating Draft One switched away from dirty Arch Diagram!"
    )
    assert page.get_by_test_id("diagram-source-editor").input_value() == "flowchart LR\n  B_Draft --> Keep"

    # 5c-ii) P1 #2 (mid-POST edit on clean existing diagram MUST NOT be overwritten when POST resolves!)
    page.get_by_test_id("diagrams-list").get_by_text("Draft One").click()
    page.wait_for_function(
        "() => document.querySelector('[data-testid=\"diagram-editor-heading\"]')?.textContent === 'Draft One'",
        timeout=5000,
    )
    page.evaluate("() => { window.__dgmHoldNextPost = true; window.__dgmReleaseNextPost = null; }")
    page.get_by_label("New diagram title").fill("Mid Post Created")
    page.get_by_label("New diagram source").fill("flowchart TD\n  M1 --> M2")
    page.get_by_role("button", name="Create Diagram", exact=True).click()
    page.wait_for_function("() => window.__dgmReleaseNextPost !== null", timeout=5000)
    page.get_by_test_id("diagram-source-editor").fill("flowchart TD\n  EditedMidPost --> Preserved")
    page.evaluate("() => { window.__dgmReleaseNextPost(); }")
    page.wait_for_function(
        "() => (document.querySelector('[data-testid=\"diagrams-list\"]')?.textContent || '').includes('Mid Post Created')",
        timeout=5000,
    )
    assert page.get_by_test_id("diagram-editor-heading").inner_text() == "Draft One", (
        "Mid-POST creation switched away from newly edited Draft One!"
    )
    assert (
        page.get_by_test_id("diagram-source-editor").input_value()
        == "flowchart TD\n  EditedMidPost --> Preserved"
    )

    # 5d) Stale initial list GET must not wipe newly created diagram
    navigate(page, "# alice-secret")
    page.get_by_test_id("diagrams-view").wait_for(state="detached", timeout=5000)
    page.evaluate("() => { window.__dgmHoldNextListGet = true; window.__dgmReleaseNextListGet = null; }")
    open_view(page, "Diagrams")
    page.get_by_test_id("diagrams-view").wait_for(timeout=5000)
    page.wait_for_function("() => window.__dgmReleaseNextListGet !== null", timeout=5000)
    page.get_by_label("New diagram title").fill("Race Created")
    page.get_by_label("New diagram source").fill("pie title Split\n  \"A\" : 50\n  \"B\" : 50")
    page.get_by_role("button", name="Create Diagram", exact=True).click()
    page.wait_for_function(
        "() => (document.querySelector('[data-testid=\"diagrams-list\"]')?.textContent || '').includes('Race Created')",
        timeout=5000,
    )
    page.evaluate("() => { window.__dgmReleaseNextListGet(); window.__restoreDgmFetch(); }")
    page.wait_for_timeout(200)
    assert "Race Created" in page.get_by_test_id("diagrams-list").inner_text()

    # 5e) P1 #1 (External edit + local dirty draft + Refresh MUST still trigger 409 version_conflict!)
    page.get_by_test_id("diagrams-list").get_by_text("Arch Diagram").click()
    page.wait_for_function(
        "() => document.querySelector('[data-testid=\"diagram-editor-heading\"]')?.textContent === 'Arch Diagram'",
        timeout=5000,
    )
    dgm_before_ext = api_req(
        base_url,
        f"/api/plugins/diagrams/projects/{project_id}/diagrams",
        alice_token,
    )["diagrams"]
    arch_dgm = next(d for d in dgm_before_ext if d["title"] == "Arch Diagram")
    page.get_by_label("Edit diagram description").fill("Local dirty draft description")
    api_req(
        base_url,
        f"/api/plugins/diagrams/diagrams/{arch_dgm['id']}",
        alice_token,
        method="PATCH",
        body={"description": "External concurrent edit", "expectedVersion": arch_dgm["version"]},
    )
    page.get_by_role("button", name="Refresh", exact=True).click()
    page.wait_for_function(
        f"() => (document.querySelector('[data-testid=\"diagram-item-{arch_dgm['id']}\"]')?.textContent || '').includes('v{arch_dgm['version'] + 1}')",
        timeout=5000,
    )
    assert page.get_by_label("Edit diagram description").input_value() == "Local dirty draft description"
    assert not console_errors, f"Unexpected console errors before intentional diagram 409: {console_errors}"
    page.get_by_test_id("diagram-save-btn").click()
    page.get_by_test_id("diagram-conflict-banner").wait_for(timeout=5000)
    expected_dgm_409 = "Failed to load resource: the server responded with a status of 409 (Conflict)"
    if expected_dgm_409 in console_errors:
        console_errors.remove(expected_dgm_409)
    arch_after_conflict = api_req(
        base_url,
        f"/api/plugins/diagrams/diagrams/{arch_dgm['id']}",
        alice_token,
    )["diagram"]
    assert arch_after_conflict["description"] == "External concurrent edit", (
        f"Dirty draft after Refresh overwrote external edit: {arch_after_conflict}"
    )
    page.get_by_role("button", name="Reload latest", exact=True).click()
    page.get_by_test_id("diagram-conflict-banner").wait_for(state="detached", timeout=5000)
    assert page.get_by_label("Edit diagram description").input_value() == "External concurrent edit"
