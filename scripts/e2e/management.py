import json
import os
import sqlite3

from playwright.sync_api import expect

from actions import close_panel
from ui import api_req, navigate, open_mobile_nav, open_view, ws_monaco_text, ws_monaco_wait


def run(s):
    alice_token = s.alice_token
    base_url = s.base_url
    bot1 = s.bot1
    db_path = s.db_path
    org_id = s.org_id
    page = s.page
    tmp_dir = s.tmp_dir
    if not s.mobile:
        # 3. CommandPalette (Control+k)
        open_view(page, "Roadmap")
        page.keyboard.press("Control+k")
        cmd_search = page.get_by_label("Command palette search")
        cmd_search.wait_for(timeout=5000)
        cmd_search.fill("alice-secret")
        page.get_by_role("option").filter(has_text="alice-secret").first.click()
        page.get_by_label("Message", exact=True).wait_for(timeout=5000)

    # 4. MembersPanel + AgentDetailsPanel (Env persistence + Limits/Channels) + Project/Channel Edit & Archive
    disp_ws_dir = os.path.join(tmp_dir, "ws-entities")
    os.makedirs(disp_ws_dir, exist_ok=True)
    disp_ws = api_req(
        base_url,
        f"/api/core/orgs/{org_id}/workspaces",
        alice_token,
        method="POST",
        body={"name": "entities-ws", "path": disp_ws_dir},
    )
    disp_proj = api_req(
        base_url,
        f"/api/core/orgs/{org_id}/projects",
        alice_token,
        method="POST",
        body={"name": "E2E Entities", "workspaceId": disp_ws["id"]},
    )
    api_req(
        base_url,
        f"/api/core/projects/{disp_proj['id']}/channels",
        alice_token,
        method="POST",
        body={"name": "e2e-entity-ch", "type": "text"},
    )
    page.reload(wait_until="networkidle")
    navigate(page, "E2E Entities")
    navigate(page, "# e2e-entity-ch")

    # MembersPanel: toggle bot1, set run workspace override, save, and /clear context
    page.get_by_label("Toggle Members").click()
    members_panel = page.get_by_test_id("members-panel")
    members_panel.wait_for(timeout=5000)
    members_panel.get_by_label(f"Include {bot1['name']}").check()
    members_panel.get_by_label(f"{bot1['name']} run workspace").select_option(disp_ws["id"])
    members_panel.get_by_role("button", name="Save members", exact=True).click()
    members_panel.get_by_role("button", name="Save members", exact=True).wait_for(state="detached", timeout=5000)
    members_panel.get_by_role("button", name="Reset context (/clear)", exact=True).click()
    close_panel(s, "Toggle Members")

    # Agent settings, configuration files and environment variables
    trigger = page.get_by_label("Toggle Agent Config")
    if not s.mobile:
        workspace = page.locator("main").first
        width = workspace.bounding_box()["width"]
        trigger.click()
        dialog = page.get_by_role("dialog", name="Agent settings")
        # covers[desktop]: packages/web-core/src/components/shell/DesktopShell.tsx
        expect(dialog.get_by_test_id("agent-details-panel")).to_be_visible()
        # covers[desktop]: packages/web-core/src/components/shell/DesktopShell.tsx
        assert workspace.bounding_box()["width"] == width
        page.keyboard.press("Escape")
        expect(dialog).to_have_count(0)
    trigger.click()
    agent_panel = page.get_by_test_id("agent-details-panel")
    agent_panel.wait_for(timeout=5000)
    agent_panel.get_by_role("tab", name="Channels").click()
    agent_panel.get_by_text("e2e-entity-ch").wait_for(timeout=5000)
    # The agent's config workspace differs from the current project's workspace.
    with open(os.path.join(s.alice_ws_path, "agent-config.txt"), "w", encoding="utf-8") as fixture:
        fixture.write("agent-config-content")
    agent_panel.get_by_role("tab", name="Files").click()
    browser = agent_panel.get_by_test_id("agent-config-files-browser")
    tree = browser.get_by_test_id("project-file-tree-pane")
    if not s.mobile:
        # covers[desktop]: packages/web-core/src/components/shell/DesktopShell.tsx packages/web-core/src/components/agents/AgentDetailsPanel.tsx
        expect(tree).to_be_visible()
        browser.get_by_label("Hide project file tree").click()
        expect(tree).to_be_hidden()
        browser.get_by_label("Show project file tree").click()
    # covers: packages/web-core/src/components/agents/AgentDetailsPanel.tsx plugins/workspace-files/src/web/WorkspaceFilesView.tsx plugins/workspace-files/src/web/useWorkspaceFilesController.ts plugins/workspace-files/src/web/useWorkspaceTreeState.ts
    expect(tree.get_by_test_id("ws-entry-agent-config.txt")).to_be_visible()
    tree.get_by_test_id("ws-entry-agent-config.txt").click()
    expect(browser.get_by_test_id("ws-selected-file-path")).to_have_text("agent-config.txt")
    ws_monaco_wait(page)
    assert "agent-config-content" in ws_monaco_text(page)
    # A rendered editor alone won't catch a missing or empty language worker in the binary.
    for label, name in (("plaintext", "editor"), ("typescript", "ts"), ("json", "json"), ("css", "css"), ("html", "html")):
        with page.expect_worker(lambda worker: f"/assets/{name}.worker-" in worker.url) as started:
            handle = page.evaluate_handle("label => MonacoEnvironment.getWorker('', label)", label)
        try:
            # covers: packages/cli/vite.config.ts packages/cli/monacoWorkerCache.ts
            assert started.value.evaluate("typeof self.onmessage === 'function'"), started.value.url
        finally:
            handle.evaluate("worker => worker.terminate()")
            handle.dispose()
    if s.mobile:
        browser.get_by_role("button", name="File tree", exact=True).click()
    expect(tree).to_be_visible()

    agent_panel.get_by_role("tab", name="Env").click()
    agent_panel.get_by_role("button", name="Add", exact=True).click()
    agent_panel.get_by_label("Variable name").last.fill("E2E_SECRET_ENV")
    agent_panel.get_by_label("Value for E2E_SECRET_ENV").last.fill("super-secret-value")
    agent_panel.get_by_role("button", name="Save env", exact=True).click()
    expect(agent_panel.get_by_text("Saved", exact=True)).to_be_visible()
    agent_panel.get_by_role("tab", name="Settings").click()
    agent_panel.get_by_role("tab", name="Env").click()
    # covers: packages/kernel/src/http-admin.ts packages/web-core/src/api/client.ts packages/web-core/src/components/agents/AgentDetailsPanel.tsx packages/web-core/src/components/agents/AgentEnvEditor.tsx
    expect(agent_panel.get_by_label("Value for E2E_SECRET_ENV")).to_have_value("super-secret-value")
    listed = next(a for a in s.api(f"orgs/{org_id}/agents") if a["id"] == bot1["id"])
    assert listed["env"]["E2E_SECRET_ENV"] == "[REDACTED]"
    # Saving another key must preserve the existing value.
    agent_panel.get_by_role("button", name="Add", exact=True).click()
    agent_panel.get_by_label("Variable name").last.fill("E2E_PLAIN_ENV")
    agent_panel.get_by_label("Value for E2E_PLAIN_ENV").last.fill("plain-val")
    agent_panel.get_by_role("button", name="Save env", exact=True).click()
    agent_panel.get_by_text("Saved", exact=False).wait_for(timeout=5000)
    conn_env = sqlite3.connect(db_path)
    raw_env_json = conn_env.execute("SELECT env_json FROM agents WHERE id = ?", (bot1["id"],)).fetchone()[0]
    conn_env.close()
    assert json.loads(raw_env_json).get("E2E_SECRET_ENV") == "super-secret-value", (
        "Existing env value was overwritten"
    )
    agent_panel.get_by_role("tab", name="Settings").click()
    if s.mobile:
        close_panel(s, "Toggle Agent Config")
    else:
        dialog.get_by_role("button", name="Close Agent settings").click()
        expect(dialog).to_have_count(0)

    # Channel edit & archive + Project edit & archive
    ch_row = page.locator("div").filter(has=page.get_by_role("button", name="# e2e-entity-ch", exact=True)).last
    if s.mobile:
        open_mobile_nav(page)
    else:
        ch_row.hover()
    page.get_by_label("Edit channel").first.click()
    page.get_by_label("Channel name").fill("e2e-entity-edited")
    page.get_by_role("button", name="Save channel", exact=True).click()
    page.get_by_role("button", name="# e2e-entity-edited", exact=True).wait_for(timeout=5000)

    page.get_by_label("Archive channel").first.click()
    page.get_by_role("dialog").get_by_role("button", name="Archive", exact=True).click()
    page.get_by_role("button", name="# e2e-entity-edited", exact=True).wait_for(state="detached", timeout=5000)

    page.get_by_label("Project settings").first.click()
    proj_dlg = page.get_by_role("dialog")
    proj_dlg.get_by_label("Project name").fill("E2E Entities Edited")
    proj_dlg.get_by_role("button", name="Save project", exact=True).click()
    if s.mobile:
        page.get_by_role("dialog", name="Project settings").wait_for(state="detached")
        open_mobile_nav(page)
    page.get_by_role("button", name="E2E Entities Edited").wait_for(timeout=5000)
    page.get_by_label("Project settings").first.click()
    page.get_by_role("dialog").get_by_role("button", name="Delete project", exact=True).click()
    page.get_by_role("dialog").get_by_role("button", name="Confirm delete", exact=True).click()
    if s.mobile:
        page.get_by_role("dialog", name="Project settings").wait_for(state="detached")
        open_mobile_nav(page)
    page.get_by_role("button", name="E2E Entities Edited").wait_for(state="detached", timeout=5000)
