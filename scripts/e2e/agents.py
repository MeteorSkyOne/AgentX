from actions import button, press
from playwright.sync_api import expect
from ui import navigate, wait_until


def run(s):
    path = f"orgs/{s.org_id}/agents"
    navigate(s.page, "Create agent")
    dialog = s.page.get_by_role("dialog", name="Create agent")
    for runtime in ("codex", "claude"):
        dialog.get_by_label("Agent runtime").select_option(runtime)
        # covers: packages/web-core/src/components/agents/AgentBasicForm.tsx packages/web-core/src/components/agents/agentUtils.ts
        expect(dialog.get_by_label("Agent persistent process")).to_have_count(0)
    dialog.get_by_label("Agent runtime").select_option("fake")
    dialog.get_by_label("Agent name").fill("Reviewer")
    dialog.get_by_label("Agent handle").fill("reviewer")
    dialog.get_by_label("Agent description").fill("review only")
    press(s, button(dialog, "Create agent"))
    expect(dialog).to_have_count(0)
    created = next(a for a in s.api(path) if a["name"] == "Reviewer")
    assert created["kind"] == "fake" and created["handle"] == "reviewer"
    navigate(s.page, "Reviewer")
    panel = s.page.get_by_test_id("agent-details-panel")
    press(s, panel.get_by_role("tab", name="Settings"))
    panel.get_by_label("Agent name").fill("Updated reviewer")
    press(s, panel.get_by_label("Agent enabled"))
    press(s, button(panel, "Save"))
    wait_until(
        lambda: any(a["name"] == "Updated reviewer" and not a["flags"]["enabled"] for a in s.api(path)),
        desc="disabled agent saved",
    )
    press(s, button(panel, "Delete agent"))
    press(s, button(panel, "Confirm delete"))
    wait_until(lambda: all(a["id"] != created["id"] for a in s.api(path)), desc="agent removed")
    assert len(s.api(path)) == 2
