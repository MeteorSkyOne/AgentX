import os

from ui import (
    api_req,
    expect_all_visible_buttons_in_viewport,
    expect_no_horizontal_overflow,
)


def prepare(s):
    base_url = s.base_url
    page = s.page
    setup_token = s.setup_token
    tmp_dir = s.tmp_dir
    ws_dir = os.path.join(tmp_dir, "mobile-ws")
    os.makedirs(os.path.join(ws_dir, "docs"), exist_ok=True)
    with open(os.path.join(ws_dir, "docs", "mobile.md"), "w", encoding="utf-8") as f:
        f.write("mobile project file\n")
    with open(os.path.join(ws_dir, "docs", "mobile-link.ts"), "w", encoding="utf-8") as f:
        f.write("mobile line one\nmobile line two\nlet selectedColumn = 5;\nmobile line four\n")
    token = api_req(
        base_url,
        "/api/core/auth/setup",
        "",
        "POST",
        {
            "username": "admin",
            "displayName": "Mobile Admin",
            "password": "mobilepass123",
            "orgName": "Mobile Org",
            "setupToken": setup_token,
        },
    )["token"]

    # Seed workspace, primary project (with long name!), dense extra projects/channels, fake agent, forum + text channels
    orgs = api_req(base_url, "/api/core/orgs", token)
    org_id = orgs[0]["id"]
    ws = api_req(
        base_url,
        f"/api/core/orgs/{org_id}/workspaces",
        token,
        method="POST",
        body={"name": "Mobile Repo", "path": ws_dir},
    )
    long_project_name = "Mobile-Primary-Project-With-A-Very-Long-Title-For-Overflow-Check"
    prj = api_req(
        base_url,
        f"/api/core/orgs/{org_id}/projects",
        token,
        method="POST",
        body={"name": long_project_name, "workspaceId": ws["id"]},
    )
    agent = api_req(
        base_url,
        f"/api/core/orgs/{org_id}/agents",
        token,
        method="POST",
        body={
            "name": "Fake Agent",
            "handle": "fake",
            "kind": "fake",
            "configWorkspaceId": ws["id"],
            "defaultWorkspaceId": ws["id"],
        },
    )
    text_ch = api_req(
        base_url,
        f"/api/core/projects/{prj['id']}/channels",
        token,
        method="POST",
        body={"name": "general-mobile-very-long-channel-name-check", "type": "text"},
    )
    forum_ch = api_req(
        base_url,
        f"/api/core/projects/{prj['id']}/channels",
        token,
        method="POST",
        body={"name": "forum-ideas", "type": "forum"},
    )
    api_req(
        base_url,
        f"/api/core/channels/{text_ch['id']}/members",
        token,
        method="PUT",
        body={"members": [{"agentId": agent["id"]}]},
    )
    api_req(
        base_url,
        f"/api/core/channels/{forum_ch['id']}/members",
        token,
        method="PUT",
        body={"members": [{"agentId": agent["id"]}]},
    )
    # Dense extra projects & channels so the mobile drawer definitely scrolls vertically
    for i in range(6):
        api_req(
            base_url,
            f"/api/core/orgs/{org_id}/projects",
            token,
            method="POST",
            body={"name": f"Dense-Project-{i + 1}-With-Long-Label-Overflow-Test", "workspaceId": ws["id"]},
        )
    for i in range(8):
        api_req(
            base_url,
            f"/api/core/projects/{prj['id']}/channels",
            token,
            method="POST",
            body={"name": f"dense-ch-{i + 1}-long-name-overflow-verification", "type": "text"},
        )

    # Reload so mobile shell picks up seeded project + text channel cleanly
    s.visit(token)
    page.get_by_test_id("mobile-shell").wait_for(timeout=8000)
    composer = page.get_by_role("textbox", name="Message")
    composer.wait_for(timeout=8000)
    expect_no_horizontal_overflow(page, "mobile-chat-loaded")
    expect_all_visible_buttons_in_viewport(page, '[data-testid="mobile-shell"] > header', "mobile-chat-header")
    s.alice_token = token
    s.token, s.ws_dir, s.org_id = token, ws_dir, org_id
    s.composer, s.messages_pane = composer, page.get_by_label("Messages")
    s.agent, s.forum_ch, s.text_ch = agent, forum_ch, text_ch
