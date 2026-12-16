from actions import press, send
from playwright.sync_api import expect
from ui import navigate, wait_until


def run(s):
    lead = s.api(
        f"orgs/{s.org_id}/agents",
        {
            "kind": "codex",
            "name": "Lead",
            "handle": "lead",
            "configWorkspaceId": s.ws_id,
        },
    )
    team = s.new_channel("collaboration", [lead, s.bot2])
    s.reload()
    navigate(s.page, "# collaboration")
    send(s, "/discuss @lead @bot2 plan the release")
    path = f"conversations/channel/{team['id']}/messages"
    wait_until(
        lambda: any(m["metadata"].get("team", {}).get("phase") == "summary" for m in s.api(path)),
        timeout_s=20,
        desc="completed team summary",
    )
    members = [m for m in s.api(path) if m["senderType"] == "agent"]
    assert members[0]["senderId"] == members[-1]["senderId"] == lead["id"]
    assert members[1]["senderId"] == s.bot2["id"]
    assert len({m["metadata"]["team"]["sessionId"] for m in members}) == 1
    s.reload()
    heading = s.page.get_by_text("Team discussion", exact=False).first
    expect(heading).to_be_visible()
    first = s.page.locator(f'[data-message-id="{members[0]["id"]}"]')
    expect(first).to_be_hidden()
    press(s, heading)
    expect(first).to_be_visible()
    press(s, heading)
    expect(first).to_be_hidden()
