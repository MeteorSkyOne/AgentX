from ui import navigate, open_view


def run(s):
    page = s.page
    # M3 Batch 2: @agentx/plugin-scheduled-tasks (SQLite p_scheduler_* persistence, shell Run Now, run history stdout, pause/enable toggle, remount persistence, delete)
    open_view(page, "Tasks")
    page.get_by_test_id("scheduled-tasks-view").wait_for(timeout=5000)
    page.get_by_label("Task name").fill("E2E Shell Check")
    page.get_by_label("Task kind").select_option("shell_command")
    page.get_by_label("Cron schedule").fill("0 9 * * *")
    page.get_by_label("Timezone").fill("America/New_York")
    page.get_by_label("Shell command").fill("echo SCHED_E2E_OK")
    page.get_by_role("button", name="Add schedule", exact=True).click()
    page.wait_for_function(
        "() => (document.querySelector('[data-testid=\"scheduled-tasks-view\"]')?.textContent || '').includes('E2E Shell Check')",
        timeout=5000,
    )

    # Run now and verify persisted run history stdout
    page.get_by_role("button", name="Run E2E Shell Check now", exact=True).click()
    page.wait_for_function(
        """
        () => {
          const view = document.querySelector('[data-testid="scheduled-tasks-view"]');
          if (!view) return false;
          const txt = view.textContent || '';
          return txt.includes('Run History') && txt.includes('completed') && txt.includes('SCHED_E2E_OK');
        }
        """,
        timeout=5000,
    )
    # Refresh runs explicitly if first instant poll caught 'running' before shell completed
    if "SCHED_E2E_OK" not in page.get_by_test_id("scheduled-tasks-view").inner_text():
        page.get_by_role("button", name="Refresh runs", exact=True).click()
        page.wait_for_function(
            "() => (document.querySelector('[data-testid=\"scheduled-tasks-view\"]')?.textContent || '').includes('SCHED_E2E_OK')",
            timeout=5000,
        )

    # Pause & verify unmount/remount persistence
    page.get_by_role("button", name="Toggle E2E Shell Check", exact=True).click()
    page.wait_for_function(
        "() => (document.querySelector('[data-testid=\"schedules-summary\"]')?.textContent || '').includes('1 task(s) · 0 enabled')",
        timeout=5000,
    )
    navigate(page, "# alice-secret")
    page.get_by_test_id("scheduled-tasks-view").wait_for(state="detached", timeout=5000)
    open_view(page, "Tasks")
    page.get_by_test_id("scheduled-tasks-view").wait_for(timeout=5000)
    page.wait_for_function(
        "() => (document.querySelector('[data-testid=\"schedules-summary\"]')?.textContent || '').includes('1 task(s) · 0 enabled')",
        timeout=5000,
    )
    page.get_by_role("button", name="History for E2E Shell Check", exact=True).click()
    page.wait_for_function(
        "() => (document.querySelector('[data-testid=\"scheduled-tasks-view\"]')?.textContent || '').includes('SCHED_E2E_OK')",
        timeout=5000,
    )

    # Delete scheduled task cleanly
    page.get_by_role("button", name="Delete E2E Shell Check", exact=True).click()
    page.wait_for_function(
        "() => (document.querySelector('[data-testid=\"schedules-summary\"]')?.textContent || '').includes('0 task(s) · 0 enabled')",
        timeout=5000,
    )

    # M3 Batch 2 R1 Frontend Regressions (P2 #3 History Ownership + P2 #4 Slow-Network Polling)
    # 1) Create Alpha History and Beta History; run Alpha only
    page.get_by_label("Task name").fill("Alpha History")
    page.get_by_label("Task kind").select_option("shell_command")
    page.get_by_label("Cron schedule").fill("0 9 * * *")
    page.get_by_label("Timezone").fill("UTC")
    page.get_by_label("Shell command").fill("echo A_ONLY")
    page.get_by_role("button", name="Add schedule", exact=True).click()
    page.wait_for_function(
        "() => (document.querySelector('[data-testid=\"scheduled-tasks-view\"]')?.textContent || '').includes('Alpha History')",
        timeout=5000,
    )

    page.get_by_label("Task name").fill("Beta History")
    page.get_by_label("Task kind").select_option("shell_command")
    page.get_by_label("Cron schedule").fill("0 9 * * *")
    page.get_by_label("Timezone").fill("UTC")
    page.get_by_label("Shell command").fill("echo B_NEVER_RUN")
    page.get_by_role("button", name="Add schedule", exact=True).click()
    page.wait_for_function(
        "() => (document.querySelector('[data-testid=\"scheduled-tasks-view\"]')?.textContent || '').includes('Beta History')",
        timeout=5000,
    )

    page.get_by_role("button", name="Run Alpha History now", exact=True).click()
    page.wait_for_function(
        """
        () => {
          const view = document.querySelector('[data-testid="scheduled-tasks-view"]');
          if (!view) return false;
          const txt = view.textContent || '';
          return txt.includes('Run History · Alpha History') && txt.includes('completed') && txt.includes('A_ONLY');
        }
        """,
        timeout=5000,
    )

    # Hold Beta's history GET response, switch from Alpha to Beta -> MUST NOT display Alpha's A_ONLY under Beta!
    page.evaluate(
        """
        () => {
          const origFetch = window.fetch.bind(window);
          window.__schedHoldNextRunsGet = true;
          window.__schedHeldRunsResolve = null;
          window.__schedSlowRunsDelayMs = 0;
          window.__restoreSchedFetch = () => { window.fetch = origFetch; };
          window.fetch = async (input, init) => {
            const url = typeof input === 'string' ? input : input.url;
            const method = (init?.method || (typeof input !== 'string' ? input.method : 'GET') || 'GET').toUpperCase();
            if (method === 'GET' && url.includes('/api/plugins/scheduled-tasks/tasks/') && url.includes('/runs')) {
              if (window.__schedHoldNextRunsGet) {
                window.__schedHoldNextRunsGet = false;
                const res = await origFetch(input, init);
                await new Promise((resolve) => { window.__schedHeldRunsResolve = resolve; });
                return res;
              }
              if (window.__schedSlowRunsDelayMs > 0) {
                const res = await origFetch(input, init);
                await new Promise((resolve) => setTimeout(resolve, window.__schedSlowRunsDelayMs));
                return res;
              }
            }
            return origFetch(input, init);
          };
        }
        """
    )
    page.get_by_role("button", name="History for Beta History", exact=True).click()
    page.wait_for_function("() => window.__schedHeldRunsResolve !== null", timeout=5000)
    beta_panel_text = page.get_by_test_id("scheduled-tasks-view").inner_text()
    assert "Run History · Beta History" in beta_panel_text
    assert "A_ONLY" not in beta_panel_text, f"Stale Alpha history leaked under Beta: {beta_panel_text}"
    page.evaluate("() => { window.__schedHeldRunsResolve(); }")
    page.wait_for_function(
        "() => (document.querySelector('[data-testid=\"scheduled-tasks-view\"]')?.textContent || '').includes('No runs recorded yet.')",
        timeout=5000,
    )

    # 2) Slow network (450ms RTT > 300ms poll interval) on an 800ms shell task -> MUST auto-poll to 'completed' without manual refresh!
    page.get_by_label("Task name").fill("Slow Poll Task")
    page.get_by_label("Task kind").select_option("shell_command")
    page.get_by_label("Cron schedule").fill("0 9 * * *")
    page.get_by_label("Timezone").fill("UTC")
    page.get_by_label("Shell command").fill("sleep 0.7; echo SLOW_POLL_DONE")
    page.get_by_role("button", name="Add schedule", exact=True).click()
    page.wait_for_function(
        "() => (document.querySelector('[data-testid=\"scheduled-tasks-view\"]')?.textContent || '').includes('Slow Poll Task')",
        timeout=5000,
    )
    page.evaluate("() => { window.__schedSlowRunsDelayMs = 450; }")
    page.get_by_role("button", name="Run Slow Poll Task now", exact=True).click()
    page.wait_for_function(
        """
        () => {
          const view = document.querySelector('[data-testid="scheduled-tasks-view"]');
          if (!view) return false;
          const txt = view.textContent || '';
          return txt.includes('Run History · Slow Poll Task') && txt.includes('completed') && txt.includes('SLOW_POLL_DONE');
        }
        """,
        timeout=6000,
    )
    page.evaluate("() => { window.__restoreSchedFetch(); }")

    # Clean up all 3 regression tasks
    for tname in ("Alpha History", "Beta History", "Slow Poll Task"):
        page.get_by_role("button", name=f"Delete {tname}", exact=True).click()
    page.wait_for_function(
        "() => (document.querySelector('[data-testid=\"schedules-summary\"]')?.textContent || '').includes('0 task(s) · 0 enabled')",
        timeout=5000,
    )
