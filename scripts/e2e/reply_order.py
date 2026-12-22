"""Check the order of visible paragraphs and collapsible tools using real runtime adapters."""

from pathlib import Path

from actions import button, press, row, send, solo
from playwright.sync_api import expect
from ui import navigate, wait_until


def blocks(scope):
    parts = scope.locator('[data-testid="message-body"], button:has(> span:text-is("Process"))')
    return parts.evaluate_all(
        """nodes => nodes.map(node => node.tagName === "BUTTON" ? "Process" : node.innerText.trim())"""
    )


def run(s):
    in_progress = ["Process", "检查完毕", "Process"]
    finished = [*in_progress, "修复完成"]
    for kind in ("claude", "pi", "agy", "codex"):
        handle = "demo_" + kind
        agent = s.api(
            f"orgs/{s.org_id}/agents",
            {
                "kind": kind, "name": kind + " bot", "handle": handle,
                "configWorkspaceId": s.ws_id, "defaultWorkspaceId": s.ws_id,
            },
        )
        s.new_channel(handle, [agent])
        s.reload()
        navigate(s.page, "# " + handle)
        send(s, "timeline-test")
        live = s.page.locator(f'[data-agent-id="{agent["id"]}"]').filter(has_text="streaming...")
        wait_until(lambda live=live: blocks(live) == in_progress, desc=kind + " live timeline")
        # covers: plugins/runtime-codex/src/notifications.ts plugins/runtime-codex/src/reply.ts plugins/runtime-claude/src/stream-parse.ts plugins/runtime-claude/src/session-helpers.ts plugins/runtime-claude/src/turn-state.ts plugins/runtime-pi/src/events.ts plugins/runtime-agy/src/updates.ts packages/web-core/src/components/chat/subagentGrouping.ts
        assert blocks(live) == in_progress
        Path(s.tmp_dir, "release-" + kind).touch()
        answer = row(s, "修复完成")
        # covers: packages/web-core/src/components/chat/subagentGrouping.ts
        expect(answer).to_be_visible()
        # covers: plugins/runtime-codex/src/notifications.ts plugins/runtime-codex/src/reply.ts plugins/runtime-claude/src/turn-state.ts plugins/runtime-pi/src/events.ts plugins/runtime-agy/src/updates.ts
        assert blocks(answer) == finished, kind
        press(s, button(answer, "Copy message"))
        # covers: packages/web-core/src/components/chat/MessageItems.tsx
        expect(button(answer, "Message copied")).to_be_visible()
        # covers: packages/web-core/src/components/chat/MessageItems.tsx packages/web-core/src/components/chat/subagentGrouping.ts
        assert s.page.evaluate("navigator.clipboard.readText()") == "检查完毕\n\n修复完成"
        s.reload()
        # covers: packages/kernel/src/services/orchestrator-metadata.ts
        expect(answer).to_be_visible()
        # covers: packages/kernel/src/services/orchestrator-metadata.ts packages/web-core/src/components/chat/subagentGrouping.ts
        assert blocks(answer) == finished, kind

    send(s, "/goal timeline-goal")
    goal = row(s, "Goal complete")
    # covers: plugins/runtime-codex/src/goal.ts
    expect(goal).to_be_visible()
    # covers: plugins/runtime-codex/src/goal.ts plugins/runtime-codex/src/reply.ts
    assert blocks(goal) == ["Goal update", "Process", "Goal complete"]

    # A completed Fake message always had its line breaks. Inspect the actual
    # WebSocket deltas too so a broken stream cannot pass by rendering the final body.
    path = solo(s)
    s.page.wait_for_function("() => window.__testSockets.some(s => s.readyState === WebSocket.OPEN)")
    s.page.evaluate("""() => {
        window.replyChunks = [];
        window.replyComplete = false;
        for (const socket of window.__testSockets) socket.addEventListener("message", event => {
            const {type, payload} = JSON.parse(event.data);
            if (type === "run.delta") window.replyChunks.push(payload.text);
            if (type === "run.completed") window.replyComplete = true;
        });
    }""")
    send(s, "第一段\n\n第二段")
    # covers: plugins/runtime-fake/src/index.ts
    expect(row(s, "Fake reply: 第一段")).to_be_visible()
    # The first paragraph can render before the final delta and database write.
    s.page.wait_for_function("() => window.replyComplete")
    # covers: plugins/runtime-fake/src/index.ts
    assert s.page.evaluate('window.replyChunks.join("")') == s.api(path)[-1]["body"] == "Fake reply: 第一段\n\n第二段"
