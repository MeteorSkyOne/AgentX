import json
import os
import sqlite3
import time

from ui import api_req, navigate


def run(s):
    alice_token = s.alice_token
    base_url = s.base_url
    bot1 = s.bot1
    db_path = s.db_path
    org_id = s.org_id
    page = s.page
    project_id = s.project_id
    tmp_dir = s.tmp_dir
    # 5. Core Chat & Forum on dedicated channel #mfe6-chat in AliceProject
    with open(os.path.join(s.alice_ws_path, "e2e-hello.txt"), "w") as f:
        f.write("hello")
    mfe6_ch = api_req(
        base_url,
        f"/api/core/projects/{project_id}/channels",
        alice_token,
        method="POST",
        body={"name": "mfe6-chat", "type": "text"},
    )
    api_req(
        base_url,
        f"/api/core/channels/{mfe6_ch['id']}/members",
        alice_token,
        method="PUT",
        body={"members": [{"agentId": bot1["id"]}]},
    )
    page.reload(wait_until="networkidle")
    navigate(page, "# mfe6-chat")
    mfe6_comp = page.get_by_label("Message", exact=True)
    mfe6_comp.wait_for(timeout=5000)

    # 5a. Composer @ and / (and $ skill autocomplete via /skills route)
    mfe6_comp.fill("@bot")
    page.get_by_test_id("composer-mention-menu").wait_for(timeout=5000)
    mfe6_comp.fill("/cle")
    page.get_by_test_id("composer-command-menu").wait_for(timeout=5000)

    def mock_skills_route(route):
        route.fulfill(
            status=200,
            content_type="application/json",
            body=json.dumps([{"name": "e2e-skill", "description": "E2E test skill", "agentHandle": bot1["handle"], "agentName": bot1["name"]}]),
        )

    page.route(f"**/api/core/conversations/channel/{mfe6_ch['id']}/skills", mock_skills_route)
    try:
        page.reload(wait_until="networkidle")
        navigate(page, "# mfe6-chat")
        mfe6_comp = page.get_by_label("Message", exact=True)
        mfe6_comp.fill("$e2e")
        page.get_by_test_id("composer-command-menu").wait_for(timeout=5000)
        page.get_by_test_id("composer-command-menu").get_by_text("/e2e-skill").wait_for(timeout=5000)
        mfe6_comp.fill("")
    finally:
        page.unroute(f"**/api/core/conversations/channel/{mfe6_ch['id']}/skills", mock_skills_route)

    # 5b. Multipart attachment upload (PNG + text) -> inline preview + lightbox + text preview + download link
    import base64 as _b64
    png_path = os.path.join(tmp_dir, "mfe6-sample.png")
    txt_path = os.path.join(tmp_dir, "mfe6-note.txt")
    with open(png_path, "wb") as fh:
        fh.write(_b64.b64decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII="))
    with open(txt_path, "w", encoding="utf-8") as fh:
        fh.write("MFE6_ATTACHMENT_TEXT_CONTENT\n")
    page.locator('input[type="file"]').set_input_files([png_path, txt_path])
    mfe6_comp.fill("MFE6 upload message")
    page.get_by_role("button", name="Send", exact=True).click()
    page.get_by_text("MFE6 upload message", exact=True).wait_for(timeout=8000)
    page.get_by_label("Preview mfe6-sample.png").click()
    page.get_by_test_id("image-preview-image").wait_for(timeout=5000)
    page.keyboard.press("Escape")
    page.get_by_test_id("image-preview-image").wait_for(state="detached", timeout=5000)
    page.get_by_label("Preview attachment").first.click()
    page.get_by_test_id("attachment-text-preview").wait_for(timeout=5000)
    assert "MFE6_ATTACHMENT_TEXT_CONTENT" in page.get_by_test_id("attachment-text-preview").inner_text()
    page.keyboard.press("Escape")
    page.get_by_test_id("attachment-text-preview").wait_for(state="detached", timeout=5000)
    with page.expect_download() as dl_att_info:
        page.get_by_label("Download attachment").first.click()
    assert dl_att_info.value.suggested_filename in ("mfe6-sample.png", "mfe6-note.txt")

    # 5c. Markdown/GFM/KaTeX/Prism code block + workspace:openPath -> FilesOverlayHost + RunProgress plan
    md_body = (
        "Check e2e-hello.txt for details.\n\n"
        "| ColA | ColB |\n| --- | --- |\n| alpha | beta |\n\n"
        "Inline math: $E = mc^2$\n\n"
        "```ts\nconst answer: number = 42;\n```"
    )
    api_req(
        base_url,
        f"/api/core/conversations/channel/{mfe6_ch['id']}/messages",
        alice_token,
        method="POST",
        body={"body": md_body},
    )
    page.locator("table").get_by_text("alpha").first.wait_for(timeout=5000)
    page.locator("span.katex").first.wait_for(timeout=5000)
    page.locator('[data-testid="code-block"] code').filter(has_text="const answer").first.wait_for(timeout=5000)
    assert page.locator('[data-testid="code-block"] span.token').count() >= 1, "Expected Prism token spans in code block!"
    page.locator('button[data-workspace-path="e2e-hello.txt"]').first.click()
    page.get_by_test_id("files-overlay-host").wait_for(timeout=5000)
    page.get_by_label("Close files overlay").click()
    page.get_by_test_id("files-overlay-host").wait_for(state="detached", timeout=5000)

    # RunProgress (fake runtime emits plan steps; expand collapsed Steps 2/2 after completion)
    mfe6_comp.fill("@bot1 Run plan check")
    page.get_by_role("button", name="Send", exact=True).click()
    page.locator('[data-testid="message-body"]', has_text="Fake reply: @Bot1 Run plan check").wait_for(timeout=8000)
    page.get_by_test_id("run-plan").first.click()
    page.get_by_text("Analyze prompt").first.wait_for(timeout=5000)

    # 5d. ProcessTimeline lazy fetch + Goal RunProgress + SubagentSection
    proc_msg_id = "msg_mfe6_proc_1"
    large_out = "LAZY_PROCESS_OUTPUT_OK\n" + ("Z" * 2000)
    proc_meta = json.dumps({
        "goal": {
            "objective": "Verify MFE6 Goal",
            "status": "succeeded",
            "round": 2,
            "maxRounds": 5,
            "lastReason": "All checks done",
        },
        "process": [
            {"type": "thinking", "text": "Inspecting workspace file"},
            {"type": "tool_call", "toolCallId": "tc_mfe6_1", "toolName": "read_file", "input": {"path": "e2e-hello.txt"}},
            {"type": "tool_result", "toolCallId": "tc_mfe6_1", "toolName": "read_file", "output": large_out},
            {"type": "tool_call", "toolCallId": "tc_sub_1", "toolName": "Agent", "input": {"description": "MFE6 subagent worker"}},
            {"type": "tool_call", "toolCallId": "tc_sub_child", "parentToolCallId": "tc_sub_1", "toolName": "read_file", "input": {"path": "a.txt"}},
            {"type": "tool_result", "toolCallId": "tc_sub_child", "parentToolCallId": "tc_sub_1", "toolName": "read_file", "output": "ok"},
            {"type": "tool_result", "toolCallId": "tc_sub_1", "toolName": "Agent", "output": "Subagent finished"},
        ],
    })
    conn_p = sqlite3.connect(db_path)
    now_p = int(time.time() * 1000)
    conn_p.execute(
        "INSERT INTO messages (id, org_id, conversation_type, conversation_id, sender_type, sender_id, body, metadata_json, created_at, updated_at) VALUES (?, ?, 'channel', ?, 'agent', ?, ?, ?, ?, ?)",
        (proc_msg_id, org_id, mfe6_ch["id"], bot1["id"], "<!-- process-break:0 -->\nLazy process message", proc_meta, now_p, now_p),
    )
    conn_p.commit()
    conn_p.close()
    proc_item_reqs: list[str] = []
    page.on("request", lambda req: proc_item_reqs.append(req.url) if "/process-items/" in req.url else None)
    page.reload(wait_until="networkidle")
    navigate(page, "# mfe6-chat")
    page.get_by_text("Lazy process message").wait_for(timeout=5000)
    page.get_by_text("Verify MFE6 Goal").wait_for(timeout=5000)
    page.get_by_role("button", name="Process").first.click()
    page.get_by_text("1 tool").first.wait_for(timeout=5000)
    page.locator('[data-message-id="msg_mfe6_proc_1"]').get_by_role("button", name="Tools").first.click()
    page.get_by_role("button", name="tc_mfe6_1").first.click()
    page.get_by_text("LAZY_PROCESS_OUTPUT_OK").first.wait_for(timeout=5000)
    assert any("/process-items/" in u for u in proc_item_reqs), f"Expected lazy /process-items/ fetch, got {proc_item_reqs}"

    # 5e. Message edit / quote-reply / retry / delete
    bot_card = page.locator('[data-message-id="msg_mfe6_proc_1"]')
    bot_card.hover()
    replies_before_retry = page.locator('[data-testid="message-body"]', has_text="Fake reply: @Bot1 Run plan check").count()
    bot_card.get_by_label("Retry").click()
    page.wait_for_function(
        f"() => document.querySelectorAll('[data-testid=\"message-body\"]').length > {replies_before_retry} && Array.from(document.querySelectorAll('[data-testid=\"message-body\"]')).filter((el) => (el.textContent || '').includes('Fake reply: @Bot1 Run plan check')).length >= {replies_before_retry + 1}",
        timeout=8000,
    )

    mfe6_comp = page.get_by_label("Message", exact=True)
    mfe6_comp.fill("MFE6_MSG_ORIGINAL")
    page.get_by_role("button", name="Send", exact=True).click()
    page.get_by_text("MFE6_MSG_ORIGINAL", exact=True).wait_for(timeout=5000)
    msg_card = page.locator("[data-message-id]").filter(has_text="MFE6_MSG_ORIGINAL").first
    msg_id = msg_card.get_attribute("data-message-id")
    assert msg_id
    msg_card_by_id = page.locator(f'[data-message-id="{msg_id}"]')
    msg_card_by_id.hover()
    msg_card_by_id.get_by_label("Edit message").click()
    msg_card_by_id.get_by_label("Message body").fill("MFE6_MSG_EDITED")
    msg_card_by_id.get_by_role("button", name="Save", exact=True).click()
    msg_card_by_id.get_by_test_id("message-body").filter(has_text="MFE6_MSG_EDITED").wait_for(timeout=5000)

    msg_card_by_id.hover()
    msg_card_by_id.get_by_label("Reply").click()
    mfe6_comp.fill("MFE6_QUOTE_REPLY")
    page.get_by_role("button", name="Send", exact=True).click()
    page.get_by_test_id("message-body").filter(has_text="MFE6_QUOTE_REPLY").wait_for(timeout=5000)

    page.once("dialog", lambda d: d.accept())
    msg_card_by_id.hover()
    msg_card_by_id.get_by_label("Delete message").click()
    msg_card_by_id.wait_for(state="detached", timeout=5000)
