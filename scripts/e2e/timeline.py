import json
import sqlite3
import time

from ui import expect_no_horizontal_overflow, open_mobile_nav, wait_until


def run(s):
    agent = s.agent
    db_path = s.db_path
    org_id = s.org_id
    page = s.page
    text_ch = s.text_ch
    # 12. Message footer metrics parity (Working / TTFT / TPS / Context) + scrollable Tool Call body & Details JSON
    long_tool_out = "\n".join([f"tool-scroll-line-{i:03d}: " + ("x" * 30) for i in range(1, 85)])
    rich_meta = {
        "metrics": {
            "ttft_ms": 40_000,
            "tps": 55.7,
            "duration_ms": 338_000,
        },
        "context_usage": {
            "total_tokens": 186_000,
            "context_window_tokens": 1_000_000,
            "used_percent": 18,
        },
        "process": [
            {
                "type": "tool_call",
                "toolName": "Bash",
                "toolCallId": "call_e2e_scroll",
                "status": "completed",
                "input": {
                    "command": "seq 1 84",
                    **{f"arg_{k:02d}": f"value_{k:02d}_" + ("z" * 40) for k in range(1, 28)},
                },
            },
            {
                "type": "tool_result",
                "toolName": "Bash",
                "toolCallId": "call_e2e_scroll",
                "status": "completed",
                "output": long_tool_out,
            },
        ],
    }
    now_ms = int(time.time() * 1000) + 10_000
    conn = sqlite3.connect(db_path)
    conn.execute(
        """INSERT INTO messages
           (id, org_id, conversation_type, conversation_id, sender_type, sender_id, kind, body, content_json, metadata_json, reply_to_id, created_at, updated_at)
           VALUES (?, ?, 'channel', ?, 'agent', ?, 'text', ?, NULL, ?, NULL, ?, ?)""",
        (
            "msg_e2e_metrics_scroll",
            org_id,
            text_ch["id"],
            agent["id"],
            "Metrics and scrollable tool-call verification reply",
            json.dumps(rich_meta),
            now_ms,
            now_ms,
        ),
    )
    conn.commit()
    conn.close()

    page.set_viewport_size({"width": 390, "height": 844})
    nav = open_mobile_nav(page)
    nav.get_by_role("button", name="general-mobile", exact=False).first.click()
    wait_until(lambda: page.get_by_test_id("mobile-nav-drawer").count() == 0, timeout_s=4.0, desc="drawer closed for metrics check")
    page.reload(wait_until="networkidle")
    page.get_by_test_id("mobile-shell").wait_for(timeout=8000)
    metrics_row = page.locator('[data-message-id="msg_e2e_metrics_scroll"]')
    metrics_row.wait_for(timeout=8000)
    for expected_stat in ("Working 5m 38s", "TTFT 40s", "TPS 55.7", "Context 186k/1m (18%)"):
        metrics_row.get_by_text(expected_stat, exact=True).wait_for(timeout=5000)

    # Expand Process -> Tools -> Bash and verify BOTH tool output body AND Details JSON actually scroll!
    metrics_row.get_by_text("Process", exact=True).click()
    metrics_row.get_by_text("Tools", exact=True).click()
    metrics_row.locator("button").filter(has_text="Bash").last.click()
    metrics_row.get_by_text("tool-scroll-line-001", exact=False).first.wait_for(timeout=6000)

    body_vp = metrics_row.locator('[data-slot="scroll-area-viewport"]').filter(has_text="tool-scroll-line-001").first
    body_scroll = body_vp.evaluate(
        """el => {
          const before = el.scrollTop;
          el.scrollTop = el.scrollHeight;
          return { sh: el.scrollHeight, ch: el.clientHeight, before, after: el.scrollTop };
        }"""
    )
    assert body_scroll["sh"] > body_scroll["ch"] and body_scroll["after"] > 0, (
        f"Tool call body ScrollArea did not scroll: {body_scroll}"
    )

    metrics_row.locator("summary").filter(has_text="Details").click()
    details_vp = metrics_row.locator("details [data-slot='scroll-area-viewport']").first
    details_vp.wait_for(timeout=4000)
    details_scroll = details_vp.evaluate(
        """el => {
          el.scrollTop = el.scrollHeight;
          el.scrollLeft = el.scrollWidth;
          return {
            sh: el.scrollHeight,
            ch: el.clientHeight,
            sw: el.scrollWidth,
            cw: el.clientWidth,
            top: el.scrollTop,
            left: el.scrollLeft,
          };
        }"""
    )
    assert (
        details_scroll["sh"] > details_scroll["ch"]
        and details_scroll["top"] > 0
        and details_scroll["sw"] > details_scroll["cw"]
        and details_scroll["left"] > 0
    ), f"Tool call Details ScrollArea did not scroll both axes: {details_scroll}"
    expect_no_horizontal_overflow(page, "mobile-tool-call-scroll")
