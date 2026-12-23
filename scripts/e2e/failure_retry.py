from actions import button, expect_saved_reply, press, provider_channel, row, send
from playwright.sync_api import expect


def run(s):
    path = provider_channel(s, "codex")
    send(s, "fail once")
    expect(button(s.page, "Retry")).to_be_visible()
    s.reload()
    expect(s.page.get_by_text("partial answer", exact=True)).to_be_visible()
    expect(s.page.get_by_text("deliberate provider error", exact=False).first).to_be_visible()
    original, failed = s.api(path)
    assert failed["metadata"]["error"] and failed["replyToId"] == original["id"]
    press(s, button(s.page, "Retry"))
    expect_saved_reply(s, "streaming answer")
    expect(s.page.get_by_text("streaming answer", exact=True)).to_be_visible()
    expect(button(s.page, "Retry")).to_be_visible()
    previous, recovered = s.api(path)
    assert original["id"] == previous["id"] == recovered["replyToId"]
    assert recovered["id"] != failed["id"] and not recovered["metadata"].get("error")
    expect(s.page.get_by_text("partial answer", exact=True)).to_have_count(0)

    send(s, "break transport")
    broken = row(s, "Before EOF")
    # covers: plugins/runtime-codex/src/rpc.ts plugins/runtime-codex/src/session.ts
    expect(broken).to_contain_text("Codex app-server stdout closed")
    expect(broken).not_to_contain_text("unrelated startup warning")
    # Reproduce a delayed terminal event after the persisted message has arrived.
    s.page.evaluate("""() => {
        const ws = window.__testSockets.find(s => s.readyState === WebSocket.OPEN && s.onmessage);
        const handle = ws.onmessage;
        ws.onmessage = event => {
            if (JSON.parse(event.data).type !== "run.completed") return handle.call(ws, event);
            ws.onmessage = handle;
            window.releaseCompletion = () => handle.call(ws, event);
        };
    }""")
    send(s, "recover transport")
    s.page.wait_for_function("() => !!window.releaseCompletion")
    expect(row(s, "Reconnected")).to_be_visible()
    # covers: packages/web-core/src/components/chat/conversationTimeline.ts
    expect(s.page.get_by_text("Reconnected", exact=True)).to_have_count(1)
    expect(s.page.get_by_text("streaming...", exact=True)).to_have_count(0)
    s.page.evaluate("window.releaseCompletion()")
    expect_saved_reply(s, "Reconnected")
    assert sum(message["body"] == "**Reconnected**" for message in s.api(path)) == 1
    bold = row(s, "Reconnected").locator("strong").filter(has_text="Reconnected")
    # covers: plugins/runtime-codex/src/index.ts plugins/runtime-codex/src/session-helpers.ts
    expect(bold).to_be_visible()
    s.page.evaluate("document.documentElement.classList.remove('dark')")
    expect(bold).to_have_css("color", "rgb(0, 0, 0)")
    s.page.evaluate("document.documentElement.classList.add('dark')")
    expect(bold).not_to_have_css("color", "rgb(0, 0, 0)")
