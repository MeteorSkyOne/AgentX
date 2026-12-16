from ui import api_req, navigate, open_view


def run(s):
    alice_token = s.alice_token
    base_url = s.base_url
    console_errors = s.console_errors
    page = s.page
    project_id = s.project_id
    # M3 Batch 1: @agentx/plugin-roadmap (SQLite p_roadmap_* persistence, delayed initial GET guard, reorder, task toggle, unmount/remount, network failure draft recovery)
    page.evaluate(
        """
        () => {
          const origFetch = window.fetch.bind(window);
          window.__rmHoldFirstGet = true;
          window.__rmGetHoldResolve = null;
          window.__rmFailNextTask = false;
          window.__restoreRmFetch = () => { window.fetch = origFetch; };
          window.fetch = async (input, init) => {
            const url = typeof input === 'string' ? input : input.url;
            const method = (init?.method || (typeof input !== 'string' ? input.method : 'GET') || 'GET').toUpperCase();
            if (method === 'GET' && url.includes('/api/plugins/roadmap/projects/') && window.__rmHoldFirstGet) {
              window.__rmHoldFirstGet = false;
              const res = await origFetch(input, init);
              await new Promise((resolve) => { window.__rmGetHoldResolve = resolve; });
              return res;
            }
            if (method === 'POST' && url.includes('/api/plugins/roadmap/stages/') && url.endsWith('/tasks') && window.__rmFailNextTask) {
              window.__rmFailNextTask = false;
              throw new TypeError('Failed to fetch');
            }
            return origFetch(input, init);
          };
        }
        """
    )
    open_view(page, "Roadmap")
    page.get_by_test_id("roadmap-view").wait_for(timeout=5000)
    page.wait_for_function("() => window.__rmGetHoldResolve !== null", timeout=5000)

    # Create stage while initial empty GET is paused, then release stale empty GET -> created stage MUST remain!
    page.get_by_label("New stage name").fill("M3 Core")
    page.get_by_role("button", name="Add stage", exact=True).click()
    page.wait_for_function(
        "() => (document.querySelector('[data-testid=\"roadmap-view\"]')?.textContent || '').includes('M3 Core')",
        timeout=5000,
    )
    page.evaluate("() => { window.__rmGetHoldResolve(); }")
    page.wait_for_timeout(150)
    assert page.locator('[data-testid^="roadmap-stage-name-"]').count() == 1, (
        "Stale initial empty GET wiped out newly created roadmap stage!"
    )

    # Create second stage, reorder it above first, add tasks, toggle completion & status
    page.get_by_label("New stage name").fill("M3 Polish")
    page.get_by_role("button", name="Add stage", exact=True).click()
    page.wait_for_function(
        "() => document.querySelectorAll('[data-testid^=\"roadmap-stage-name-\"]').length === 2",
        timeout=5000,
    )
    page.get_by_role("button", name="Move stage M3 Polish up", exact=True).click()
    page.wait_for_function(
        "() => document.querySelectorAll('[data-testid^=\"roadmap-stage-name-\"]')[0]?.textContent === 'M3 Polish'",
        timeout=5000,
    )

    page.get_by_label("New task for M3 Core").fill("Ship SQLite migrations")
    page.locator('[data-testid^="roadmap-stage-"]', has_text="M3 Core").get_by_role("button", name="Add task", exact=True).click()
    page.wait_for_function(
        "() => (document.querySelector('[data-testid=\"roadmap-summary\"]')?.textContent || '').includes('0/1 tasks completed')",
        timeout=5000,
    )
    page.get_by_label("Complete Ship SQLite migrations").click()
    page.wait_for_function(
        "() => (document.querySelector('[data-testid=\"roadmap-summary\"]')?.textContent || '').includes('1/1 tasks completed')",
        timeout=5000,
    )

    # Network failure on add task -> draft restored & alert shown without page errors
    page.evaluate("() => { window.__rmFailNextTask = true; }")
    task_input_core = page.get_by_label("New task for M3 Core")
    task_input_core.fill("Recovered Task Draft")
    page.locator('[data-testid^="roadmap-stage-"]', has_text="M3 Core").get_by_role("button", name="Add task", exact=True).click()
    page.locator('[data-testid="roadmap-view"] [role="alert"]').wait_for(timeout=5000)
    assert task_input_core.input_value() == "Recovered Task Draft"
    page.evaluate("() => { window.__restoreRmFetch(); }")

    # Unmount via # alice-secret and remount Roadmap -> persisted order & completion survive!
    navigate(page, "# alice-secret")
    page.get_by_test_id("roadmap-view").wait_for(state="detached", timeout=5000)
    open_view(page, "Roadmap")
    page.get_by_test_id("roadmap-view").wait_for(timeout=5000)
    page.wait_for_function(
        "() => document.querySelectorAll('[data-testid^=\"roadmap-stage-name-\"]')[0]?.textContent === 'M3 Polish'",
        timeout=5000,
    )
    assert "1/1 tasks completed" in page.get_by_test_id("roadmap-summary").inner_text()

    # Delete stage cascades child task cleanly
    page.get_by_role("button", name="Delete M3 Core", exact=True).click()
    page.wait_for_function(
        "() => (document.querySelector('[data-testid=\"roadmap-summary\"]')?.textContent || '').includes('1 stage(s) · 0/0 tasks completed')",
        timeout=5000,
    )
    page.get_by_role("button", name="Delete M3 Polish", exact=True).click()
    page.wait_for_function(
        "() => (document.querySelector('[data-testid=\"roadmap-summary\"]')?.textContent || '').includes('0 stage(s) · 0/0 tasks completed')",
        timeout=5000,
    )

    # M3 Batch 1 R1 P2 #1: Consecutive independent stage moves (B up, then D up) while 1st move is paused -> MUST produce B, A, D, C!
    for sname in ["Stage A", "Stage B", "Stage C", "Stage D"]:
        page.get_by_label("New stage name").fill(sname)
        page.get_by_role("button", name="Add stage", exact=True).click()
        page.wait_for_function(
            f"() => (document.querySelector('[data-testid=\"roadmap-view\"]')?.textContent || '').includes('{sname}')",
            timeout=5000,
        )

    page.evaluate(
        """
        () => {
          const origFetch = window.fetch.bind(window);
          window.__rmHoldNextMove = true;
          window.__rmMoveHoldResolve = null;
          window.__rmHoldNextCreatePost = false;
          window.__rmCreatePostHoldResolve = null;
          window.__rmFailNextGetAfterPost = false;
          window.__rmSawPostForRefreshFail = false;
          window.__restoreRmR1Fetch = () => { window.fetch = origFetch; };
          window.fetch = async (input, init) => {
            const url = typeof input === 'string' ? input : input.url;
            const method = (init?.method || (typeof input !== 'string' ? input.method : 'GET') || 'GET').toUpperCase();
            if (method === 'POST' && url.includes('/api/plugins/roadmap/stages/') && url.endsWith('/move') && window.__rmHoldNextMove) {
              window.__rmHoldNextMove = false;
              await new Promise((resolve) => { window.__rmMoveHoldResolve = resolve; });
              return origFetch(input, init);
            }
            if (method === 'POST' && url.includes('/api/plugins/roadmap/projects/') && url.endsWith('/stages') && window.__rmHoldNextCreatePost) {
              window.__rmHoldNextCreatePost = false;
              await new Promise((resolve) => { window.__rmCreatePostHoldResolve = resolve; });
              return origFetch(input, init);
            }
            if (method === 'POST' && url.includes('/api/plugins/roadmap/projects/') && url.endsWith('/stages') && window.__rmFailNextGetAfterPost) {
              const res = await origFetch(input, init);
              window.__rmSawPostForRefreshFail = true;
              return res;
            }
            if (method === 'GET' && url.includes('/api/plugins/roadmap/projects/') && window.__rmFailNextGetAfterPost && window.__rmSawPostForRefreshFail) {
              window.__rmFailNextGetAfterPost = false;
              window.__rmSawPostForRefreshFail = false;
              throw new TypeError('Failed to fetch');
            }
            return origFetch(input, init);
          };
        }
        """
    )

    page.get_by_role("button", name="Move stage Stage B up", exact=True).click()
    page.wait_for_function("() => window.__rmMoveHoldResolve !== null", timeout=5000)
    # Click second independent move (Stage D up) BEFORE first move resolves!
    page.get_by_role("button", name="Move stage Stage D up", exact=True).click()
    page.evaluate("() => { window.__rmMoveHoldResolve(); }")
    page.wait_for_function(
        """
        () => {
          const names = Array.from(document.querySelectorAll('[data-testid^="roadmap-stage-name-"]')).map((el) => el.textContent);
          return JSON.stringify(names) === JSON.stringify(['Stage B', 'Stage A', 'Stage D', 'Stage C']);
        }
        """,
        timeout=5000,
    )
    server_stages_after_moves = [
        e["stage"]["name"]
        for e in api_req(base_url, f"/api/plugins/roadmap/projects/{project_id}", alice_token)["stages"]
    ]
    assert server_stages_after_moves == ["Stage B", "Stage A", "Stage D", "Stage C"], (
        f"Consecutive independent moves produced wrong order: {server_stages_after_moves!r}"
    )

    # M3 Batch 1 R1 P2 #2: Remount Roadmap while pre-unmount POST /stages is still paused -> initial GET finishes without stage, then releasing POST auto-refreshes remounted view!
    page.evaluate("() => { window.__rmHoldNextCreatePost = true; window.__rmCreatePostHoldResolve = null; }")
    page.get_by_label("New stage name").fill("Remount Sync Stage")
    page.get_by_role("button", name="Add stage", exact=True).click()
    page.wait_for_function("() => window.__rmCreatePostHoldResolve !== null", timeout=5000)
    # Unmount Roadmap -> Chat -> Remount Roadmap while POST is still paused
    navigate(page, "# alice-secret")
    page.get_by_test_id("roadmap-view").wait_for(state="detached", timeout=5000)
    open_view(page, "Roadmap")
    page.get_by_test_id("roadmap-view").wait_for(timeout=5000)
    page.wait_for_function(
        "() => document.querySelectorAll('[data-testid^=\"roadmap-stage-name-\"]').length === 4",
        timeout=5000,
    )
    assert "Remount Sync Stage" not in page.get_by_test_id("roadmap-view").inner_text()
    # Release paused pre-unmount POST -> remounted view MUST auto-refresh to 5 stages!
    page.evaluate("() => { window.__rmCreatePostHoldResolve(); }")
    page.wait_for_function(
        "() => (document.querySelector('[data-testid=\"roadmap-view\"]')?.textContent || '').includes('Remount Sync Stage')",
        timeout=5000,
    )

    # M3 Batch 1 R1 P2 #3: Write succeeds (201) + post-write refresh GET throws network error -> MUST NOT restore draft & MUST state write succeeded!
    page.evaluate("() => { window.__rmFailNextGetAfterPost = true; window.__rmSawPostForRefreshFail = false; }")
    stage_input = page.get_by_label("New stage name")
    stage_input.fill("Refresh Fail Stage")
    page.get_by_role("button", name="Add stage", exact=True).click()
    alert_el = page.locator('[data-testid="roadmap-view"] [role="alert"]')
    alert_el.wait_for(timeout=5000)
    alert_text = alert_el.inner_text()
    assert "succeeded" in alert_text and "refreshing the roadmap failed" in alert_text, (
        f"Expected split write-succeeded / refresh-failed alert, got: {alert_text!r}"
    )
    assert stage_input.input_value() == "", (
        f"Draft was wrongly restored after successful write + failed refresh: {stage_input.input_value()!r}"
    )
    page.evaluate("() => { window.__restoreRmR1Fetch(); }")
    server_stages_after_refresh_fail = [
        e["stage"]["name"]
        for e in api_req(base_url, f"/api/plugins/roadmap/projects/{project_id}", alice_token)["stages"]
    ]
    assert server_stages_after_refresh_fail.count("Refresh Fail Stage") == 1, (
        f"Expected exactly one 'Refresh Fail Stage' on server, got: {server_stages_after_refresh_fail!r}"
    )

    # M3 Batch 1 R2 P2: Remount sync GET paused while a subsequent write fails (400) -> releasing sync GET MUST still render newly created stage AND keep the 400 alert!
    page.evaluate(
        """
        () => {
          const origFetch = window.fetch.bind(window);
          window.__rmR2HoldPost = true;
          window.__rmR2PostResolve = null;
          window.__rmR2HoldSyncGet = false;
          window.__rmR2SyncGetResolve = null;
          window.__restoreRmR2Fetch = () => { window.fetch = origFetch; };
          window.fetch = async (input, init) => {
            const url = typeof input === 'string' ? input : input.url;
            const method = (init?.method || (typeof input !== 'string' ? input.method : 'GET') || 'GET').toUpperCase();
            if (method === 'POST' && url.includes('/api/plugins/roadmap/projects/') && url.endsWith('/stages') && window.__rmR2HoldPost) {
              window.__rmR2HoldPost = false;
              await new Promise((resolve) => { window.__rmR2PostResolve = resolve; });
              return origFetch(input, init);
            }
            if (method === 'GET' && url.includes('/api/plugins/roadmap/projects/') && window.__rmR2HoldSyncGet) {
              window.__rmR2HoldSyncGet = false;
              const res = await origFetch(input, init);
              await new Promise((resolve) => { window.__rmR2SyncGetResolve = resolve; });
              return res;
            }
            return origFetch(input, init);
          };
        }
        """
    )
    page.get_by_label("New stage name").fill("Remount R2 Stage")
    page.get_by_role("button", name="Add stage", exact=True).click()
    page.wait_for_function("() => window.__rmR2PostResolve !== null", timeout=5000)

    # Unmount Roadmap -> Chat -> Remount Roadmap (initial GET returns 6 stages without Remount R2 Stage)
    navigate(page, "# alice-secret")
    page.get_by_test_id("roadmap-view").wait_for(state="detached", timeout=5000)
    open_view(page, "Roadmap")
    page.get_by_test_id("roadmap-view").wait_for(timeout=5000)
    page.wait_for_function(
        "() => document.querySelectorAll('[data-testid^=\"roadmap-stage-name-\"]').length === 6",
        timeout=5000,
    )
    assert "Remount R2 Stage" not in page.get_by_test_id("roadmap-view").inner_text()

    # Arm pause on the remount sync GET, then release pre-unmount POST (201)
    page.evaluate("() => { window.__rmR2HoldSyncGet = true; window.__rmR2SyncGetResolve = null; window.__rmR2PostResolve(); }")
    page.wait_for_function("() => window.__rmR2SyncGetResolve !== null", timeout=5000)

    # While valid sync GET is paused, submit an invalid >200-char stage name (HTTP 400)
    assert not console_errors, f"Unexpected console errors before intentional 400: {console_errors}"
    page.get_by_label("New stage name").fill("X" * 205)
    page.get_by_role("button", name="Add stage", exact=True).click()
    r2_alert = page.locator('[data-testid="roadmap-view"] [role="alert"]')
    r2_alert.wait_for(timeout=5000)
    assert "Create stage failed (400)" in r2_alert.inner_text()

    # Release valid sync GET -> UI MUST display 'Remount R2 Stage' AND keep the 400 error alert!
    page.evaluate("() => { window.__rmR2SyncGetResolve(); window.__restoreRmR2Fetch(); }")
    page.wait_for_function(
        "() => (document.querySelector('[data-testid=\"roadmap-view\"]')?.textContent || '').includes('Remount R2 Stage')",
        timeout=5000,
    )
    assert "Create stage failed (400)" in r2_alert.inner_text()
    # Consume ONLY the single Chromium resource console log from the intentional HTTP 400 above
    expected_400_msg = "Failed to load resource: the server responded with a status of 400 (Bad Request)"
    if expected_400_msg in console_errors:
        console_errors.remove(expected_400_msg)
