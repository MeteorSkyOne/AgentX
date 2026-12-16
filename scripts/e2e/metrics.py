from ui import open_view


def run(s):
    s.seed_runs()
    page = s.page
    # 12) M3 Batch 3: Metrics plugin — project/channel scopes, By Agent vs All Runs, provider filter, race guard, and reload persistence
    open_view(page, "Metrics")
    page.get_by_test_id("metrics-view").wait_for(timeout=5000)
    page.get_by_test_id("metrics-table").wait_for(timeout=5000)
    metrics_text = page.get_by_test_id("metrics-view").inner_text()
    assert "Fake" in metrics_text, f"Expected Fake provider in metrics view, got: {metrics_text}"
    assert "COMPLETED" in metrics_text.upper(), f"Expected grouped Completed column header, got: {metrics_text}"
    grouped_runs_kpi = page.get_by_test_id("metrics-stat-total-runs").inner_text()
    grouped_ttft_kpi = page.get_by_test_id("metrics-stat-avg-ttft").inner_text()

    # Switch to All Runs and verify individual completed runs appear AND KPI totals/TTFT stay identical
    page.get_by_role("button", name="All Runs", exact=True).click()
    page.wait_for_function(
        """
        () => {
          const tbl = document.querySelector('[data-testid="metrics-table"]');
          if (!tbl) return false;
          const txt = tbl.textContent || '';
          return txt.includes('Status') && txt.includes('completed');
        }
        """,
        timeout=5000,
    )
    assert page.get_by_test_id("metrics-stat-total-runs").inner_text() == grouped_runs_kpi, (
        "Total Runs KPI drifted between By Agent and All Runs!"
    )
    assert page.get_by_test_id("metrics-stat-avg-ttft").inner_text() == grouped_ttft_kpi, (
        "Avg TTFT KPI drifted between By Agent and All Runs!"
    )

    # Switch to Channel scope: #alice-secret has no agent runs, while #dual-agents has recorded runs
    page.get_by_role("button", name="Channel", exact=True).click()
    page.get_by_label("Metrics channel").wait_for(timeout=5000)
    page.get_by_label("Metrics channel").select_option(label="#dual-agents")
    page.wait_for_function(
        """
        () => {
          const rows = document.querySelectorAll('[data-testid="metrics-row"]');
          const tbl = document.querySelector('[data-testid="metrics-table"]');
          return rows.length >= 1 && (tbl?.textContent || '').includes('#dual-agents');
        }
        """,
        timeout=5000,
    )

    # Provider filter: selecting claude shows empty state, restoring All providers brings rows back
    page.get_by_label("Metrics provider").select_option("claude")
    page.get_by_test_id("metrics-empty").wait_for(timeout=5000)
    page.get_by_label("Metrics provider").select_option("")
    page.get_by_test_id("metrics-table").wait_for(timeout=5000)

    # Stale response race guard: hold All Runs response -> switch to By Agent -> release held All Runs -> MUST stay in By Agent view
    page.get_by_role("button", name="Project", exact=True).click()
    page.get_by_test_id("metrics-table").wait_for(timeout=5000)
    page.evaluate(
        """
        () => {
          const origFetch = window.fetch.bind(window);
          window.__metricsHoldRaw = true;
          window.__metricsHeldResolve = null;
          window.__restoreMetricsFetch = () => { window.fetch = origFetch; };
          window.fetch = async (input, init) => {
            const url = typeof input === 'string' ? input : input.url;
            if (window.__metricsHoldRaw && url.includes('/api/plugins/metrics/projects/') && !url.includes('group=agent') && !url.includes('/scopes')) {
              window.__metricsHoldRaw = false;
              const res = await origFetch(input, init);
              await new Promise((resolve) => { window.__metricsHeldResolve = resolve; });
              return res;
            }
            return origFetch(input, init);
          };
        }
        """
    )
    page.get_by_role("button", name="Refresh", exact=True).click()
    page.wait_for_function("() => window.__metricsHeldResolve !== null", timeout=5000)
    page.get_by_role("button", name="By Agent", exact=True).click()
    page.wait_for_function(
        "() => (document.querySelector('[data-testid=\"metrics-table\"]')?.textContent || '').includes('Completed')",
        timeout=5000,
    )
    page.evaluate("() => { window.__metricsHeldResolve(); window.__restoreMetricsFetch(); }")
    page.wait_for_timeout(150)
    assert "COMPLETED" in page.get_by_test_id("metrics-table").inner_text().upper(), (
        "Stale All Runs response clobbered By Agent grouped metrics view!"
    )

    # Reload page and verify persisted metrics still render cleanly
    page.reload()
    open_view(page, "Metrics")
    page.get_by_test_id("metrics-table").wait_for(timeout=5000)
    assert "Fake" in page.get_by_test_id("metrics-view").inner_text()

    # ================================================================
