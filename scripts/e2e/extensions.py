import json
import os
import time
import urllib.request

from ui import api_req, open_settings_view


def run(s):
    s.seed_bob()
    alice_token = s.alice_token
    base_url = s.base_url
    bob_token_dgm = s.bob_token_dgm
    page = s.page
    tmp_dir = s.tmp_dir
    # M3 Batch 8: Plugin Installer CLI + Kernel Plugin Management/Config API + Web Plugins Panel + External Web Module Loader
    # 1. Dynamically loaded external plugin UI slot (`nav.projectViews`) via `/api/plugins/e2e-ext-widget/web/entry.js`
    page.get_by_role("button", name="Ext Widget", exact=True).wait_for(timeout=8000)
    page.get_by_role("button", name="Ext Widget", exact=True).click()
    page.get_by_test_id("ext-widget-page").wait_for(timeout=5000)
    assert "External Widget Loaded" in page.get_by_test_id("ext-widget-page").inner_text()

    # 2. Open `# Settings` -> Plugins Management Panel + external `settings.sections` UI slot
    open_settings_view(page)
    page.get_by_test_id("plugins-settings-view").wait_for(timeout=5000)
    ext_card = page.get_by_test_id("plugin-card-e2e-ext-widget")
    ext_card.wait_for(timeout=5000)
    assert "local" in ext_card.inner_text() and "active" in ext_card.inner_text()
    page.get_by_test_id("settings-section-ext-widget-section").wait_for(timeout=5000)
    assert "External Settings Active" in page.get_by_test_id("ext-widget-settings-body").inner_text()

    # 3. Auto-generated configJsonSchema form -> save org-scoped config (including typed integer enum & explicit empty-string enum) -> persists across reload
    ext_card.get_by_role("button", name="Configure", exact=True).click()
    cfg_form = page.get_by_test_id("plugin-config-form-e2e-ext-widget")
    cfg_form.wait_for(timeout=5000)
    cfg_form.get_by_label("Greeting").fill("Hello Batch 8")
    cfg_form.get_by_label("Retries").fill("3")
    cfg_form.get_by_label("Rank").select_option("2")
    cfg_form.get_by_label("EmptyValue").select_option(index=2)
    assert cfg_form.get_by_label("EmptyValue").evaluate("el => el.selectedIndex") == 2
    cfg_form.get_by_label("Enable Feature").check()
    cfg_form.get_by_role("button", name="Save Config", exact=True).click()
    cfg_form.get_by_text("Configuration saved").wait_for(timeout=5000)
    assert "Hello Batch 8" in cfg_form.inner_text()
    assert '"rank":2' in cfg_form.inner_text()
    assert '"emptyValue":""' in cfg_form.inner_text()

    # 3b. R1 P2 #3: Scoped `@test/demo` plugin Disable / Enable / Configure works via Web UI
    scoped_card = page.get_by_test_id("plugin-card-@test/demo")
    scoped_card.wait_for(timeout=5000)
    scoped_card.get_by_role("button", name="Configure", exact=True).click()
    scoped_form = page.get_by_test_id("plugin-config-form-@test/demo")
    scoped_form.wait_for(timeout=5000)
    scoped_form.get_by_label("Greeting").fill("Scoped OK")
    scoped_form.get_by_role("button", name="Save Config", exact=True).click()
    scoped_form.get_by_text("Configuration saved").wait_for(timeout=5000)
    scoped_card.get_by_role("button", name="Disable", exact=True).click()
    page.wait_for_function(
        "() => (document.querySelector('[data-testid=\"plugin-card-@test/demo\"]')?.textContent || '').includes('stopped')",
        timeout=5000,
    )
    scoped_card.get_by_role("button", name="Enable", exact=True).click()
    page.wait_for_function(
        "() => (document.querySelector('[data-testid=\"plugin-card-@test/demo\"]')?.textContent || '').includes('active')",
        timeout=5000,
    )

    # 3c. R1 P1 #6 & P2 #4: Failed Global GET clears Org draft, disables Save, preserves Global DB, Retry recovers, and slow PUT during scope switch never locks Saving...
    api_req(
        base_url,
        "/api/core/plugins/e2e-ext-widget/config",
        alice_token,
        method="PUT",
        body={"scopeType": "global", "config": {"greeting": "GLOBAL_SAFE", "retries": 5}},
    )
    page.evaluate(
        """
        () => {
          const origFetch = window.fetch.bind(window);
          window.__cfgFailGlobalGet = true;
          window.__cfgHoldPut = false;
          window.__cfgPutRelease = null;
          window.__restoreCfgFetch = () => { window.fetch = origFetch; };
          window.fetch = async (input, init) => {
            const url = typeof input === 'string' ? input : input.url;
            const method = (init?.method || (typeof input !== 'string' ? input.method : 'GET') || 'GET').toUpperCase();
            if (method === 'GET' && url.includes('/api/core/plugins/e2e-ext-widget/config') && url.includes('scopeType=global') && window.__cfgFailGlobalGet) {
              window.__cfgFailGlobalGet = false;
              return new Response(JSON.stringify({ error: 'simulated 503' }), { status: 503, headers: { 'content-type': 'application/json' } });
            }
            if (method === 'PUT' && url.includes('/api/core/plugins/e2e-ext-widget/config') && window.__cfgHoldPut) {
              window.__cfgHoldPut = false;
              await new Promise((resolve) => { window.__cfgPutRelease = resolve; });
            }
            return origFetch(input, init);
          };
        }
        """
    )
    ext_card.get_by_role("button", name="Configure", exact=True).click()
    cfg_form = page.get_by_test_id("plugin-config-form-e2e-ext-widget")
    cfg_form.wait_for(timeout=5000)
    page.wait_for_function(
        "() => document.querySelector('[data-testid=\"plugin-config-form-e2e-ext-widget\"] input[aria-label=\"Greeting\"]')?.value === 'Hello Batch 8'",
        timeout=5000,
    )
    cfg_form.get_by_label("Config scope for e2e-ext-widget").select_option("global")
    cfg_form.get_by_role("alert").wait_for(timeout=5000)
    assert cfg_form.get_by_label("Greeting").input_value() == "", "Org draft leaked after failed Global GET!"
    assert cfg_form.get_by_role("button", name="Save Config", exact=True).is_disabled(), "Save Config stayed enabled after failed GET!"
    # Retry recovers Global config cleanly
    cfg_form.get_by_role("button", name="Retry", exact=True).click()
    page.wait_for_function(
        "() => document.querySelector('[data-testid=\"plugin-config-form-e2e-ext-widget\"] input[aria-label=\"Greeting\"]')?.value === 'GLOBAL_SAFE'",
        timeout=5000,
    )
    # Verify Global DB was untouched
    global_cfg_check = api_req(base_url, "/api/core/plugins/e2e-ext-widget/config?scopeType=global", alice_token)["config"]
    assert global_cfg_check == {"greeting": "GLOBAL_SAFE", "retries": 5}, f"Global config corrupted: {global_cfg_check}"

    # R2 P2 #4: Editing while PUT is in flight preserves newer edit after old PUT settles
    cfg_form.get_by_label("Config scope for e2e-ext-widget").select_option("org")
    page.wait_for_function(
        "() => document.querySelector('[data-testid=\"plugin-config-form-e2e-ext-widget\"] input[aria-label=\"Greeting\"]')?.value === 'Hello Batch 8'",
        timeout=5000,
    )
    page.evaluate("() => { window.__cfgHoldPut = true; window.__cfgPutRelease = null; }")
    cfg_form.get_by_role("button", name="Save Config", exact=True).click()
    page.wait_for_function("() => window.__cfgPutRelease !== null", timeout=5000)
    cfg_form.get_by_label("Greeting").fill("SECOND_IN_FLIGHT")
    page.evaluate("() => { window.__cfgPutRelease(); }")
    page.wait_for_timeout(150)
    assert cfg_form.get_by_label("Greeting").input_value() == "SECOND_IN_FLIGHT", (
        "Stale PUT response clobbered edit made during save!"
    )

    # Slow PUT on Org, switch to Global mid-PUT, release PUT -> Save Config MUST NOT stay stuck on Saving...
    cfg_form.get_by_label("Greeting").fill("Hello Batch 8")
    page.evaluate("() => { window.__cfgHoldPut = true; window.__cfgPutRelease = null; }")
    cfg_form.get_by_role("button", name="Save Config", exact=True).click()
    page.wait_for_function("() => window.__cfgPutRelease !== null", timeout=5000)
    cfg_form.get_by_label("Config scope for e2e-ext-widget").select_option("global")
    page.wait_for_function(
        "() => document.querySelector('[data-testid=\"plugin-config-form-e2e-ext-widget\"] input[aria-label=\"Greeting\"]')?.value === 'GLOBAL_SAFE'",
        timeout=5000,
    )
    page.evaluate("() => { window.__cfgPutRelease(); window.__restoreCfgFetch(); }")
    page.wait_for_timeout(150)
    save_btn = cfg_form.get_by_role("button", name="Save Config", exact=True)
    assert save_btn.is_visible() and save_btn.is_enabled(), "Save Config button stayed stuck on Saving...!"

    # R3 P1 #6 & R4 P1 #2: Delayed Org PUT #1 -> switch to Global -> save Global independently -> switch back to Org
    # -> Org GET waits for PUT #1 before becoming editable -> restores FIRST_DELAYED -> editing ONLY retries=2 preserves FIRST_DELAYED in DB!
    # Also covers Close & reopen form while PUT is in flight editing a different field.
    held_org_puts = []
    captured_org_id = ""

    def hold_org_put(route):
        nonlocal captured_org_id
        if route.request.method == "PUT":
            body = json.loads(route.request.post_data or "{}")
            if body.get("scopeType") == "org":
                captured_org_id = body.get("scopeId", "")
                held_org_puts.append(route)
                return
        route.continue_()

    page.route("**/api/core/plugins/e2e-ext-widget/config*", hold_org_put)
    try:
        cfg_form.get_by_label("Config scope for e2e-ext-widget").select_option("org")
        page.wait_for_function(
            "() => document.querySelector('[data-testid=\"plugin-config-form-e2e-ext-widget\"] input[aria-label=\"Greeting\"]')?.value === 'Hello Batch 8'",
            timeout=5000,
        )
        cfg_form.get_by_label("Greeting").fill("FIRST_DELAYED")
        cfg_form.get_by_label("Retries").fill("1")
        cfg_form.get_by_role("button", name="Save Config", exact=True).click()
        page.wait_for_timeout(150)
        assert len(held_org_puts) == 1, f"Expected 1 held Org PUT, got {len(held_org_puts)}"

        # Independent Global save succeeds immediately while Org PUT #1 is still held
        cfg_form.get_by_label("Config scope for e2e-ext-widget").select_option("global")
        page.wait_for_function(
            "() => document.querySelector('[data-testid=\"plugin-config-form-e2e-ext-widget\"] input[aria-label=\"Greeting\"]')?.value === 'GLOBAL_SAFE'",
            timeout=5000,
        )
        cfg_form.get_by_label("Greeting").fill("GLOBAL_CONCURRENT")
        cfg_form.get_by_role("button", name="Save Config", exact=True).click()
        cfg_form.get_by_text("Configuration saved").wait_for(timeout=5000)
        assert api_req(base_url, "/api/core/plugins/e2e-ext-widget/config?scopeType=global", alice_token)["config"]["greeting"] == "GLOBAL_CONCURRENT"

        # Return to Org while PUT #1 is still pending -> MUST wait for PUT #1 instead of loading stale fields
        cfg_form.get_by_label("Config scope for e2e-ext-widget").select_option("org")
        page.wait_for_timeout(150)
        assert cfg_form.get_by_role("button", name="Save Config", exact=True).is_disabled(), (
            "Org form became editable with stale pre-write config while PUT #1 was still in flight!"
        )

        # Release PUT #1 -> Org GET runs after PUT #1 and restores FIRST_DELAYED / 1
        held_org_puts.pop(0).continue_()
        page.wait_for_function(
            "() => document.querySelector('[data-testid=\"plugin-config-form-e2e-ext-widget\"] input[aria-label=\"Greeting\"]')?.value === 'FIRST_DELAYED'",
            timeout=5000,
        )
        assert cfg_form.get_by_label("Retries").input_value() == "1"

        # Edit ONLY Retries -> 2 (do NOT touch Greeting) -> Save -> DB MUST preserve greeting='FIRST_DELAYED' AND retries=2
        cfg_form.get_by_label("Retries").fill("2")
        cfg_form.get_by_role("button", name="Save Config", exact=True).click()
        deadline_put2 = time.time() + 5
        while len(held_org_puts) == 0 and time.time() < deadline_put2:
            page.wait_for_timeout(50)
        assert len(held_org_puts) == 1
        held_org_puts.pop(0).continue_()
        cfg_form.get_by_text("Configuration saved").wait_for(timeout=5000)
        org_db_cfg = api_req(
            base_url,
            f"/api/core/plugins/e2e-ext-widget/config?scopeType=org&scopeId={captured_org_id}",
            alice_token,
        )["config"]
        assert org_db_cfg["greeting"] == "FIRST_DELAYED" and org_db_cfg["retries"] == 2, (
            f"Multi-field update lost saved greeting across scope switch: {org_db_cfg}"
        )

        # Close & reopen form while PUT is in flight -> edit ONLY Retries=3 -> MUST preserve greeting='REMOUNT_FIRST'
        cfg_form.get_by_label("Greeting").fill("REMOUNT_FIRST")
        cfg_form.get_by_role("button", name="Save Config", exact=True).click()
        page.wait_for_timeout(150)
        assert len(held_org_puts) == 1
        cfg_form.get_by_role("button", name="Close", exact=True).click()
        ext_card.get_by_role("button", name="Configure", exact=True).click()
        cfg_form = page.get_by_test_id("plugin-config-form-e2e-ext-widget")
        cfg_form.wait_for(timeout=5000)
        page.wait_for_timeout(150)
        assert cfg_form.get_by_role("button", name="Save Config", exact=True).is_disabled(), (
            "Reopened form became editable with stale pre-write config!"
        )
        held_org_puts.pop(0).continue_()
        page.wait_for_function(
            "() => document.querySelector('[data-testid=\"plugin-config-form-e2e-ext-widget\"] input[aria-label=\"Greeting\"]')?.value === 'REMOUNT_FIRST'",
            timeout=5000,
        )
        cfg_form.get_by_label("Retries").fill("3")
        cfg_form.get_by_role("button", name="Save Config", exact=True).click()
        deadline_put3 = time.time() + 5
        while len(held_org_puts) == 0 and time.time() < deadline_put3:
            page.wait_for_timeout(50)
        assert len(held_org_puts) == 1
        held_org_puts.pop(0).continue_()
        cfg_form.get_by_text("Configuration saved").wait_for(timeout=5000)
        org_db_cfg2 = api_req(
            base_url,
            f"/api/core/plugins/e2e-ext-widget/config?scopeType=org&scopeId={captured_org_id}",
            alice_token,
        )["config"]
        assert org_db_cfg2["greeting"] == "REMOUNT_FIRST" and org_db_cfg2["retries"] == 3, (
            f"Multi-field update lost saved greeting across Close/reopen: {org_db_cfg2}"
        )
    finally:
        page.unroute("**/api/core/plugins/e2e-ext-widget/config*", hold_org_put)

    # Restore Org greeting to "Hello Batch 8" for reload assertion below
    cfg_form.get_by_label("Greeting").fill("Hello Batch 8")
    cfg_form.get_by_role("button", name="Save Config", exact=True).click()
    cfg_form.get_by_text("Configuration saved").wait_for(timeout=5000)

    page.reload(wait_until="networkidle")
    open_settings_view(page)
    page.get_by_test_id("plugin-card-e2e-ext-widget").wait_for(timeout=5000)
    page.get_by_test_id("plugin-card-e2e-ext-widget").get_by_role("button", name="Configure", exact=True).click()
    cfg_form_reloaded = page.get_by_test_id("plugin-config-form-e2e-ext-widget")
    cfg_form_reloaded.wait_for(timeout=5000)
    page.wait_for_function(
        "() => document.querySelector('[data-testid=\"plugin-config-form-e2e-ext-widget\"] input[aria-label=\"Greeting\"]')?.value === 'Hello Batch 8'",
        timeout=5000,
    )

    # 4. R1 P2 #5: Same-version web/entry.js edit + Reload mounts fresh Widget V2, then Disable revokes deferred async registration
    installed_entry = os.path.join(tmp_dir, "plugins", "e2e-ext-widget", "web", "entry.js")
    with open(installed_entry, "r", encoding="utf-8") as f:
        orig_entry_code = f.read()
    with open(installed_entry, "w", encoding="utf-8") as f:
        f.write(orig_entry_code.replace('"Ext Widget"', '"Widget V2"'))
    mounts_before = page.evaluate("() => window.__extMounts")
    ext_card_live = page.get_by_test_id("plugin-card-e2e-ext-widget")
    ext_card_live.get_by_role("button", name="Reload", exact=True).click()
    page.get_by_role("button", name="Widget V2", exact=True).wait_for(timeout=8000)
    assert page.evaluate("() => window.__extMounts") == mounts_before + 1
    assert page.get_by_role("button", name="Ext Widget", exact=True).count() == 0

    ext_card_live.get_by_role("button", name="Disable", exact=True).click()
    page.wait_for_function(
        "() => (document.querySelector('[data-testid=\"plugin-card-e2e-ext-widget\"]')?.textContent || '').includes('stopped')",
        timeout=5000,
    )
    page.get_by_role("button", name="Widget V2", exact=True).wait_for(state="detached", timeout=5000)
    page.get_by_test_id("settings-section-ext-widget-section").wait_for(state="detached", timeout=5000)
    # Fire deferred async task AND direct stashed host call AFTER disable -> MUST NOT register slots!
    page.evaluate(
        """
        () => {
          window.__extFinishLateTask?.();
          window.__extLastHost?.registerSlot('settings.sections', { id: 'late-direct', label: 'Late', component: () => null });
        }
        """
    )
    page.wait_for_timeout(150)
    assert page.get_by_role("button", name="Deferred Late", exact=True).count() == 0
    assert page.get_by_test_id("settings-section-late-direct").count() == 0

    # 5. R1 P2 #6: WS disconnect -> API enable during outage -> WS reconnect automatically syncs plugin & remounts Widget V2
    ws_count_before = page.evaluate("() => window.__testSockets.length")
    page.evaluate("() => window.__testSockets.at(-1).close()")
    page.wait_for_timeout(40)
    api_req(base_url, "/api/core/plugins/e2e-ext-widget/enable", alice_token, method="POST")
    page.wait_for_function(
        f"() => window.__testSockets.length > {ws_count_before} && window.__testSockets.at(-1).readyState === 1",
        timeout=8000,
    )
    page.get_by_role("button", name="Widget V2", exact=True).wait_for(timeout=8000)
    page.get_by_test_id("settings-section-ext-widget-section").wait_for(timeout=8000)

    # 5a. R3 P2 #3: Online client stays WS-OPEN while out-of-band HTTP disable/enable runs with slow active listener -> Widget V2 automatically syncs without page reload
    api_req(base_url, "/api/core/plugins/e2e-ext-widget/disable", alice_token, method="POST")
    page.get_by_role("button", name="Widget V2", exact=True).wait_for(state="detached", timeout=5000)
    api_req(base_url, "/api/core/plugins/e2e-ext-widget/enable", alice_token, method="POST")
    page.get_by_role("button", name="Widget V2", exact=True).wait_for(timeout=8000)
    assert page.evaluate("() => window.__testSockets.at(-1).readyState === 1"), "WS disconnected unexpectedly!"

    # 5b. R1 P2 #6: Disabling built-in Roadmap hides its nav immediately AND across page reload, then Enable restores it
    roadmap_card = page.get_by_test_id("plugin-card-roadmap")
    roadmap_card.get_by_role("button", name="Disable", exact=True).click()
    page.locator("aside").get_by_role("button", name="Roadmap", exact=True).wait_for(state="detached", timeout=5000)
    page.reload(wait_until="networkidle")
    page.get_by_role("button", name="Sign Out").wait_for(timeout=5000)
    assert page.get_by_role("button", name="Roadmap", exact=True).count() == 0, "Disabled built-in Roadmap reappeared after reload!"
    open_settings_view(page)
    page.get_by_test_id("plugin-card-roadmap").get_by_role("button", name="Enable", exact=True).click()
    page.locator("aside").get_by_role("button", name="Roadmap", exact=True).wait_for(timeout=5000)

    # 6. Secondary-org owner Bob receives 403 on instance-wide plugin disable
    bob_disable_req = urllib.request.Request(
        f"{base_url}/api/core/plugins/e2e-ext-widget/disable",
        data=b"",
        headers={"authorization": f"Bearer {bob_token_dgm}"},
        method="POST",
    )
    try:
        urllib.request.urlopen(bob_disable_req)
        raise AssertionError("Expected 403 for secondary-org owner Bob disabling global plugin")
    except urllib.error.HTTPError as http_err:
        assert http_err.code == 403, f"Expected 403 for Bob plugin disable, got {http_err.code}"
