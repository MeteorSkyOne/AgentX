import json
import socket
import urllib.request
from contextlib import contextmanager

from playwright.sync_api import expect
from ui import navigate, open_mobile_nav


@contextmanager
def server_environment(bin_dir):
    # Exercise the real update endpoints. Only the external tools and network are isolated.
    for tool in ("claude", "codex", "pi", "agy"):
        (bin_dir / tool).write_text('#!/bin/sh\n[ "$1" = --version ] || exit 1\necho 1.2.3\n')
    npm = bin_dir / "npm"
    npm.write_text('#!/bin/sh\n[ "$1" = view ] && [ "$3" = version ] || exit 1\necho 2.0.0\n')
    npm.chmod(0o700)

    # Bind without listening so external HTTPS checks get an immediate connection refusal.
    with socket.socket() as offline:
        offline.bind(("127.0.0.1", 0))
        proxy = f"http://127.0.0.1:{offline.getsockname()[1]}"
        yield {
            "https_proxy": proxy,
            "HTTPS_PROXY": proxy,
            "no_proxy": "localhost,127.0.0.1",
            "NO_PROXY": "localhost,127.0.0.1",
        }


def run(s):
    s.seed_bob()
    base_url = s.base_url
    page = s.page
    # M-FE6 Comprehensive Frontend Suite: Theme, AccountSettings, CommandPalette, ProjectSearch, Members, AgentDetails, Entity Edit/Archive, Core Chat, Forum Export, System-Ops, Mobile 390px
    # 1. Theme dark/light toggle + reload persistence (agentx.theme)
    was_dark = page.evaluate("() => document.documentElement.classList.contains('dark')")
    toggle_label = "Switch to light mode" if was_dark else "Switch to dark mode"
    if s.mobile:
        drawer = open_mobile_nav(page)
        drawer.get_by_label(toggle_label).tap()
        drawer.get_by_label("Close navigation").tap()
        drawer.wait_for(state="detached")
    else:
        page.get_by_label(toggle_label).click()
    expected_theme = "light" if was_dark else "dark"
    page.wait_for_function(
        f"() => localStorage.getItem('agentx.theme') === '{expected_theme}'",
        timeout=5000,
    )
    page.reload(wait_until="networkidle")
    assert page.evaluate("() => document.documentElement.classList.contains('dark')") == (expected_theme == "dark"), (
        "Theme did not persist across reload!"
    )
    restore_label = "Switch to dark mode" if expected_theme == "light" else "Switch to light mode"
    if s.mobile:
        drawer = open_mobile_nav(page)
        drawer.get_by_label(restore_label).tap()
        drawer.get_by_label("Close navigation").tap()
        drawer.wait_for(state="detached")
    else:
        page.get_by_label(restore_label).click()

    # 2. AccountSettingsDialog (PreferencesTab, Plugins, System & Updates)
    navigate(page, "Account settings")
    settings_dlg = page.get_by_role("dialog", name="Account & Workspace Settings")
    settings_dlg.wait_for(timeout=5000)
    settings_dlg.get_by_label("Density").select_option("compact")
    settings_dlg.get_by_label("Show TTFT").check()
    settings_dlg.get_by_label("Show TPS").check()
    settings_dlg.get_by_label("Density").select_option("comfortable")
    settings_dlg.get_by_role("tab", name="Plugins").click()
    settings_dlg.get_by_test_id("plugin-card-roadmap").wait_for(timeout=5000)
    settings_dlg.get_by_role("tab", name="System & Updates").click()
    settings_dlg.get_by_test_id("settings-section-system-ops").wait_for(timeout=5000)
    settings_dlg.get_by_test_id("system-ops-view").wait_for(timeout=5000)

    # 2b. System-Ops ServerSettings (port + TLS validation + valid save/restore), ToolUpdates check, SelfUpdate check, non-admin RBAC
    orig_srv_port = settings_dlg.locator("#system-ops-listen-port").input_value()
    settings_dlg.locator("#system-ops-listen-port").fill("99999")
    settings_dlg.get_by_text("HTTP port must be between 1 and 65535.").wait_for(timeout=5000)
    assert settings_dlg.get_by_test_id("system-ops-save-server-btn").is_disabled()
    settings_dlg.locator("#system-ops-listen-port").fill("18080")
    settings_dlg.locator("#system-ops-https-enabled").click()
    settings_dlg.get_by_text("HTTPS requires a certificate and private key path or pasted PEM content.").wait_for(timeout=5000)
    assert settings_dlg.get_by_test_id("system-ops-save-server-btn").is_disabled()
    settings_dlg.locator("#system-ops-https-enabled").click()
    settings_dlg.get_by_test_id("system-ops-save-server-btn").click()
    settings_dlg.get_by_test_id("system-ops-server-card").locator('[role="status"]').wait_for(timeout=5000)
    settings_dlg.locator("#system-ops-listen-port").fill(orig_srv_port or "8080")
    settings_dlg.get_by_test_id("system-ops-save-server-btn").click()
    settings_dlg.get_by_test_id("system-ops-server-card").locator('[role="status"]').wait_for(timeout=5000)

    tools = settings_dlg.get_by_test_id("system-ops-tool-check-btn")
    tools.click()
    expect(settings_dlg.get_by_text("Runtime versions checked")).to_be_visible()
    for name in ("claude", "codex", "pi"):
        expect(settings_dlg.get_by_test_id(f"system-ops-tool-row-{name}")).to_contain_text("1.2.3 -> 2.0.0")
    expect(settings_dlg.get_by_test_id("system-ops-tool-row-agy")).to_contain_text("Latest version unavailable")
    expect(tools).to_be_enabled()
    release = settings_dlg.get_by_test_id("system-ops-self-check-btn")
    release.click()
    expect(settings_dlg.get_by_test_id("system-ops-self-card").get_by_role("alert")).to_be_visible()
    expect(release).to_be_enabled()
    page.keyboard.press("Escape")
    settings_dlg.wait_for(state="detached", timeout=5000)

    # Non-admin RBAC check on system-ops API
    bob_login_req_sys = urllib.request.Request(
        f"{base_url}/api/core/auth/login",
        data=json.dumps({"username": "bob", "password": "alicepass"}).encode("utf-8"),
        headers={"content-type": "application/json"},
        method="POST",
    )
    with urllib.request.urlopen(bob_login_req_sys) as r_bob:
        bob_tok_sys = json.loads(r_bob.read().decode("utf-8"))["token"]
    try:
        urllib.request.urlopen(
            urllib.request.Request(
                f"{base_url}/api/plugins/system-ops/orgs/org_bob/server-settings",
                headers={"authorization": f"Bearer {bob_tok_sys}"},
            )
        )
        raise AssertionError("Expected 403 for secondary-org Bob reading system-ops server-settings")
    except urllib.error.HTTPError as http_err:
        assert http_err.code == 403, f"Expected 403 for Bob system-ops, got {http_err.code}"
