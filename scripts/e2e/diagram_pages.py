from playwright.sync_api import expect
from ui import api_req, navigate, open_view


def run(s):
    s.seed_diagrams("Arch Diagram")
    alice_token = s.alice_token
    base_url = s.base_url
    page = s.page
    project_id = s.project_id
    # 5f) R2 P1 #1 (Pagination-boundary dirty draft preservation on UI create & external create + save)
    #     AND R2 P2 #2 (Concurrent sort drift on Load more does not miss updated #101 diagram)
    existing_count = api_req(
        base_url,
        f"/api/plugins/diagrams/projects/{project_id}/diagrams?limit=1",
        alice_token,
    )["totalCount"]
    filler_ids: list[str] = []
    try:
        # Seed to exactly 100 total diagrams first for R2 P1 #1 Scenario A & B
        needed_to_100 = max(0, 100 - existing_count)
        for idx in range(needed_to_100):
            created_filler = api_req(
                base_url,
                f"/api/plugins/diagrams/projects/{project_id}/diagrams",
                alice_token,
                method="POST",
                body={
                    "title": f"Paginate Filler {idx}",
                    "format": "mermaid",
                    "source": "flowchart LR\n  P1 --> P2",
                },
            )["diagram"]
            filler_ids.append(created_filler["id"])

        page.get_by_role("button", name="Refresh", exact=True).click()
        page.wait_for_function(
            "() => document.querySelectorAll('[data-testid^=\"diagram-item-\"]').length === 100",
            timeout=5000,
        )

        # Select the very last diagram on page 1 (item #100)
        last_item_btn = page.locator('[data-testid^="diagram-item-"]').last
        last_item_testid = last_item_btn.get_attribute("data-testid") or ""
        last_item_id = last_item_testid.removeprefix("diagram-item-")
        last_item_btn.click()
        last_item_title = page.get_by_test_id("diagram-editor-heading").inner_text()

        # Scenario A: dirty draft on item #100 -> create #101 via UI -> draft preserved AND savable!
        page.get_by_test_id("diagram-source-editor").fill("flowchart LR\n  Page1TailA --> Preserved")
        page.get_by_label("New diagram title").fill("Boundary UI Created 101")
        page.get_by_label("New diagram source").fill("flowchart TD\n  New101 --> Done")
        page.get_by_role("button", name="Create Diagram", exact=True).click()
        page.wait_for_function(
            "() => (document.querySelector('[data-testid=\"diagrams-list\"]')?.textContent || '').includes('Boundary UI Created 101')",
            timeout=5000,
        )
        page.wait_for_timeout(150)
        assert page.get_by_test_id("diagram-editor-heading").inner_text() == last_item_title, (
            "R2 P1 #1 Scenario A: UI create at pagination boundary switched away from dirty #100!"
        )
        assert (
            page.get_by_test_id("diagram-source-editor").input_value()
            == "flowchart LR\n  Page1TailA --> Preserved"
        )
        page.get_by_test_id("diagram-save-btn").click()
        page.wait_for_function(
            f"() => (document.querySelector('[data-testid=\"diagrams-status-banner\"]')?.textContent || '').includes('Saved \"{last_item_title}\"')",
            timeout=5000,
        )
        saved_tail_a = api_req(
            base_url,
            f"/api/plugins/diagrams/diagrams/{last_item_id}",
            alice_token,
        )["diagram"]
        assert "Page1TailA --> Preserved" in saved_tail_a["source"]

        # Clean up the UI-created #101 so we record it for cleanup
        ui_created_list = api_req(
            base_url,
            f"/api/plugins/diagrams/projects/{project_id}/diagrams?limit=5",
            alice_token,
        )["diagrams"]
        ui_created_101 = next(d for d in ui_created_list if d["title"] == "Boundary UI Created 101")
        filler_ids.append(ui_created_101["id"])

        # Scenario B: select new #100 (last on page 1) -> edit dirty draft -> external POST creates #102 -> Refresh -> draft preserved AND savable!
        page.get_by_role("button", name="Refresh", exact=True).click()
        page.wait_for_function(
            "() => document.querySelectorAll('[data-testid^=\"diagram-item-\"]').length === 100",
            timeout=5000,
        )
        tail_b_btn = page.locator('[data-testid^="diagram-item-"]').last
        tail_b_id = (tail_b_btn.get_attribute("data-testid") or "").removeprefix("diagram-item-")
        tail_b_btn.click()
        tail_b_title = page.get_by_test_id("diagram-editor-heading").inner_text()
        page.get_by_test_id("diagram-source-editor").fill("flowchart LR\n  Page1TailB --> Preserved")

        ext_102 = api_req(
            base_url,
            f"/api/plugins/diagrams/projects/{project_id}/diagrams",
            alice_token,
            method="POST",
            body={
                "title": "Boundary External 102",
                "format": "mermaid",
                "source": "flowchart TD\n  Ext102 --> Done",
            },
        )["diagram"]
        filler_ids.append(ext_102["id"])

        page.get_by_role("button", name="Refresh", exact=True).click()
        page.wait_for_function(
            "() => (document.querySelector('[data-testid=\"diagrams-list\"]')?.textContent || '').includes('Boundary External 102')",
            timeout=5000,
        )
        assert page.get_by_test_id("diagram-editor-heading").inner_text() == tail_b_title, (
            "R2 P1 #1 Scenario B: external create + Refresh wiped dirty #100!"
        )
        assert (
            page.get_by_test_id("diagram-source-editor").input_value()
            == "flowchart LR\n  Page1TailB --> Preserved"
        )
        page.get_by_test_id("diagram-save-btn").click()
        page.wait_for_function(
            f"() => (document.querySelector('[data-testid=\"diagrams-status-banner\"]')?.textContent || '').includes('Saved \"{tail_b_title}\"')",
            timeout=5000,
        )
        saved_tail_b = api_req(
            base_url,
            f"/api/plugins/diagrams/diagrams/{tail_b_id}",
            alice_token,
        )["diagram"]
        assert "Page1TailB --> Preserved" in saved_tail_b["source"]

        # R2 P2 #2: Concurrent sort drift before Load more!
        # Refresh so we have 100 items on page 1 and >= 102 total -> PATCH the last item on page 2 so it jumps to position #1 -> click Load more -> ALL items including moved item MUST appear!
        # Load more can still be visible from the previous page while Refresh is in flight.
        with page.expect_response(lambda r: f"/projects/{project_id}/diagrams?" in r.url
                                  and r.request.method == "GET") as refresh:
            page.get_by_role("button", name="Refresh", exact=True).click()
        assert refresh.value.ok
        expect(page.get_by_test_id("diagrams-load-more")).to_be_enabled()
        expect(page.locator('[data-testid^="diagram-item-"]')).to_have_count(100)

        all_server_dgms = api_req(
            base_url,
            f"/api/plugins/diagrams/projects/{project_id}/diagrams?limit=200&offset=0",
            alice_token,
        )
        total_now = all_server_dgms["totalCount"]
        assert total_now >= 102
        page2_target = all_server_dgms["diagrams"][-1]
        api_req(
            base_url,
            f"/api/plugins/diagrams/diagrams/{page2_target['id']}",
            alice_token,
            method="PATCH",
            body={
                "title": "Promoted Page2 Target",
                "expectedVersion": page2_target["version"],
            },
        )
        page.get_by_test_id("diagrams-load-more").click()
        page.get_by_test_id("diagrams-load-more").wait_for(state="detached", timeout=5000)
        expanded_item_count = page.locator('[data-testid^="diagram-item-"]').count()
        assert expanded_item_count == total_now, (
            f"R2 P2 #2: Expected all {total_now} items after concurrent-sort Load more, got {expanded_item_count}"
        )
        assert "Promoted Page2 Target" in page.get_by_test_id("diagrams-list").inner_text(), (
            "R2 P2 #2: Externally promoted page-2 diagram was missed after Load more!"
        )

        # R3 P1 #1: Clean pagination-boundary Refresh spawns GET /diagrams/:id -> hold that v1 GET ->
        # edit & save SAVE --> THIS (v2) -> release stale v1 GET -> rename title & save -> MUST keep SAVE --> THIS!
        page.get_by_role("button", name="Refresh", exact=True).click()
        page.wait_for_function(
            "() => document.querySelectorAll('[data-testid^=\"diagram-item-\"]').length >= 101",
            timeout=5000,
        )
        # Reset to 100-item window via remount
        navigate(page, "# alice-secret")
        page.get_by_test_id("diagrams-view").wait_for(state="detached", timeout=5000)
        open_view(page, "Diagrams")
        page.wait_for_function(
            "() => document.querySelectorAll('[data-testid^=\"diagram-item-\"]').length === 100",
            timeout=5000,
        )
        r3_btn = page.locator('[data-testid^="diagram-item-"]').last
        r3_id = (r3_btn.get_attribute("data-testid") or "").removeprefix("diagram-item-")
        r3_btn.click()
        page.evaluate(
            """
            () => {
              const origFetch = window.fetch.bind(window);
              window.__r3HoldNextGet = true;
              window.__r3ReleaseGet = null;
              window.__restoreR3Get = () => { window.fetch = origFetch; };
              window.fetch = async (input, init) => {
                const url = typeof input === 'string' ? input : input.url;
                const method = (init?.method || 'GET').toUpperCase();
                if (window.__r3HoldNextGet && method === 'GET' && url.includes('/api/plugins/diagrams/diagrams/')) {
                  window.__r3HoldNextGet = false;
                  const res = await origFetch(input, init);
                  await new Promise((resolve) => { window.__r3ReleaseGet = resolve; });
                  return res;
                }
                return origFetch(input, init);
              };
            }
            """
        )
        ext_push = api_req(
            base_url,
            f"/api/plugins/diagrams/projects/{project_id}/diagrams",
            alice_token,
            method="POST",
            body={
                "title": "R3 Push External",
                "format": "mermaid",
                "source": "flowchart LR\n  Push --> Out",
            },
        )["diagram"]
        filler_ids.append(ext_push["id"])
        page.get_by_role("button", name="Refresh", exact=True).click()
        page.wait_for_function("() => window.__r3ReleaseGet !== null", timeout=5000)

        page.get_by_test_id("diagram-source-editor").fill("flowchart LR\n  SAVE --> THIS")
        page.get_by_test_id("diagram-save-btn").click()
        page.wait_for_function(
            "() => (document.querySelector('[data-testid=\"diagrams-status-banner\"]')?.textContent || '').includes('Saved')",
            timeout=5000,
        )
        page.evaluate("() => { window.__r3ReleaseGet(); window.__restoreR3Get(); }")
        page.wait_for_timeout(150)
        assert page.get_by_test_id("diagram-source-editor").input_value() == "flowchart LR\n  SAVE --> THIS", (
            "R3 P1 #1: Stale GET /diagrams/:id reverted confirmed SAVE --> THIS!"
        )
        page.get_by_label("Edit diagram title").fill("R3 Renamed After Stale Get")
        page.get_by_test_id("diagram-save-btn").click()
        page.wait_for_function(
            "() => (document.querySelector('[data-testid=\"diagrams-status-banner\"]')?.textContent || '').includes('R3 Renamed After Stale Get')",
            timeout=5000,
        )
        r3_final = api_req(
            base_url,
            f"/api/plugins/diagrams/diagrams/{r3_id}",
            alice_token,
        )["diagram"]
        assert "SAVE --> THIS" in r3_final["source"], (
            f"R3 P1 #1: Confirmed SAVE --> THIS lost after rename: {r3_final}"
        )
    finally:
        for fid in filler_ids:
            api_req(
                base_url,
                f"/api/plugins/diagrams/diagrams/{fid}",
                alice_token,
                method="DELETE",
            )
