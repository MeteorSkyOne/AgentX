from pathlib import Path

from actions import button, composer, press, row, send
from playwright.sync_api import expect
from ui import navigate, wait_until


def run(s):
    navigate(s.page, "# dual-agents")
    box = composer(s)
    box.fill("@bot")
    menu = s.page.get_by_test_id("composer-mention-menu")
    press(s, menu.get_by_role("button").filter(has_text="Bot2"))
    expect(box).to_have_value("@Bot2 ")
    box.press_sequentially("only this agent")
    # covers: packages/web-core/src/components/chat/Composer.tsx packages/web-core/src/components/chat/useComposerAutocomplete.ts
    expect(box).to_have_value("@Bot2 only this agent")
    press(s, button(s.page, "Send"))
    path = f"conversations/channel/{s.dual_ch['id']}/messages"
    wait_until(lambda: len(s.api(path)) >= 2, desc="mention dispatch")
    first, reply = s.api(path)
    assert first["body"] == "@bot2 only this agent"
    assert reply["senderId"] == s.bot2["id"] and reply["replyToId"] == first["id"]
    expect(button(s.page, "Open referenced message")).to_have_count(0)
    send(s, "/clear @bot2")
    expect(s.page.get_by_test_id("context-separator")).to_be_visible()
    send(s, "@bot1 after context reset")
    expect(row(s, "Fake reply: @Bot1 after context reset")).to_be_visible()
    assert s.api(path)[-1]["senderId"] == s.bot1["id"]

    config = Path(s.tmp_dir, "luna-config")
    config.mkdir()
    (config / "AGENTS.md").write_text("Name: luna\n")
    ws = s.api(f"orgs/{s.org_id}/workspaces", {"name": "Luna config", "path": str(config)})
    agents = [
        s.api(
            f"orgs/{s.org_id}/agents",
            {
                "kind": kind,
                "name": handle,
                "handle": handle,
                "configWorkspaceId": config_id,
                "defaultWorkspaceId": s.ws_id,
            },
        )
        for kind, handle, config_id in [("codex", "luna", ws["id"]), ("fake", "dsf_pi", s.ws_id)]
    ]
    channel = s.new_channel("dinner", agents)
    path = f"conversations/channel/{channel['id']}/messages"
    s.reload()
    navigate(s.page, "# dinner")
    original = "@luna @dsf_pi 讨论下今晚吃什么"
    send(s, original)
    # covers: plugins/runtime-codex/src/protocol.ts packages/kernel/src/services/orchestrator-context.ts packages/kernel/src/services/orchestrator-runner.ts
    expect(row(s, "今晚吃火锅")).to_be_visible()
    expect(row(s, "Fake reply: 讨论下今晚吃什么")).to_be_visible()
    s.reload()
    # covers: packages/kernel/src/services/orchestrator-attempt.ts
    expect(row(s, "今晚吃火锅")).to_be_visible()
    user, one, two = s.api(path)
    assert user["body"] == original
    assert {one["senderId"], two["senderId"]} == {a["id"] for a in agents}
    assert one["replyToId"] == two["replyToId"] == user["id"]

    send(s, "@luna hold group turn")
    # covers: packages/kernel/src/services/orchestrator-stream.ts
    expect(s.page.get_by_text("streaming answer", exact=True)).to_be_visible()
    send(s, "@dsf_pi @luna 改吃烧烤")
    press(s, button(s.page.locator("[data-queue-id]"), "Steer into current turn"))
    # covers: packages/kernel/src/services/orchestrator-steer.ts
    expect(row(s, "streaming answer received 改吃烧烤")).to_be_visible()
