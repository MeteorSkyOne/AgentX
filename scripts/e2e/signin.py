from urllib.parse import urlsplit

from playwright.sync_api import expect


def run(s):
    base_url = s.base_url
    initial_asset_urls = []

    def record_asset(request):
        path = urlsplit(request.url).path
        if "/assets/" in path:
            initial_asset_urls.append(path)

    s.context.on("request", record_asset)
    page = s.page
    setup_token = s.setup_token
    ws_e2e_dir = s.ws_e2e_dir
    # 1. Alice initial setup
    resp = page.goto(base_url, wait_until="networkidle")
    assert resp is not None and resp.status == 200
    page.get_by_text("AgentX v2 Initial Setup").wait_for(timeout=5000)
    page.locator('input[name="setupToken"]').fill(setup_token)
    page.locator('input[name="orgName"]').fill("Alice Org")
    page.locator('input[name="displayName"]').fill("Alice")
    page.locator('input[name="username"]').fill("alice")
    page.locator('input[name="password"]').fill("alicepass")
    page.get_by_role("button", name="Create Admin & Start").click()
    page.get_by_role("button", name="Sign Out").wait_for(timeout=5000)

    alice_token = page.evaluate("() => localStorage.getItem('agentx_v2_token')")
    assert alice_token

    # Create Alice's project & channel via v1 dialogs & send a secret message
    page.get_by_role("button", name="Create project", exact=True).click()
    prj_dlg = page.get_by_role("dialog")
    prj_dlg.get_by_label("Project name").fill("AliceProject")
    prj_dlg.get_by_label("Workspace path").fill(ws_e2e_dir)
    prj_dlg.get_by_role("button", name="Create project", exact=True).click()
    page.get_by_role("button", name="AliceProject", exact=True).wait_for(timeout=5000)

    page.locator("aside").get_by_role("button", name="Create channel", exact=True).click()
    ch_dlg = page.get_by_role("dialog")
    ch_dlg.get_by_label("Channel name").fill("alice-secret")
    ch_dlg.get_by_role("button", name="Create channel", exact=True).click()

    # Vite bundles KaTeX in chunk-markdown. The first message may load the renderer.
    assert not any("chunk-markdown" in path for path in initial_asset_urls), initial_asset_urls
    composer = page.get_by_label("Message", exact=True)
    composer.fill("ALICE_PRIVATE_MSG")
    page.get_by_role("button", name="Send").click()
    page.get_by_text("ALICE_PRIVATE_MSG").wait_for(timeout=5000)

    # Offline Zero-CDN & Lazy-Chunk Isolation on initial plain #alice-secret chat render

    s.context.remove_listener("request", record_asset)
    assert any(path.endswith(".js") for path in initial_asset_urls), "No initial JS assets observed"
    forbidden_initial_chunks = ("chunk-monaco", "chunk-xterm", "chunk-mermaid", "chunk-prism", "KaTeX_")
    eager_heavy_chunks = [u for u in initial_asset_urls if any(tok in u for tok in forbidden_initial_chunks)]
    assert not eager_heavy_chunks, f"Heavy chunks eagerly loaded on initial chat render: {eager_heavy_chunks}"

    # Check the password from initial setup. switch_account covers user isolation and sign-in.
    page.get_by_role("button", name="Sign Out").click()
    expect(page.get_by_text("AgentX v2 Sign In")).to_be_visible()
    expect(page.locator('input[name="password"]')).to_have_value("")
