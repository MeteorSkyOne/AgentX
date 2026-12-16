from ui import expect_in_viewport, expect_no_horizontal_overflow, wait_until


def run(s):
    composer = s.composer
    page = s.page
    # 2. Messaging, long scrollable message keeping composer pinned, and raw markdown copy
    ping_text = "mobile ping hello **raw markdown**"
    composer.fill(ping_text)
    page.get_by_role("button", name="Send").click()
    messages_pane = page.get_by_label("Messages")
    messages_pane.get_by_text("mobile ping hello", exact=False).first.wait_for(timeout=8000)
    messages_pane.get_by_text("Fake Agent", exact=False).first.wait_for(timeout=10000)
    wait_until(lambda: composer.input_value() == "", timeout_s=5.0, desc="composer cleared")

    # Wait for the saved answer, then verify its automatic trigger is not a quote.
    messages_pane.get_by_role("button", name="Retry", exact=True).wait_for(timeout=10000)
    assert messages_pane.get_by_role("button", name="Open referenced message").count() == 0

    # Copy raw markdown from the user message
    user_row = messages_pane.locator("[data-message-id]").filter(has_text="mobile ping hello").first
    user_row.get_by_role("button", name="Copy message").click()
    user_row.get_by_role("button", name="Message copied").wait_for(timeout=4000)
    copied = page.evaluate("() => navigator.clipboard.readText()")
    assert copied == ping_text, f"Copied markdown mismatch: {copied!r}"

    # Send a 65-line message so message pane overflows vertically while composer stays pinned
    long_msg = "\n".join([f"mobile-scroll-line-{i:02d} " + ("content " * 6) for i in range(1, 66)])
    composer.fill(long_msg)
    page.get_by_role("button", name="Send").click()
    messages_pane.get_by_text("mobile-scroll-line-65", exact=False).first.wait_for(timeout=10000)
    expect_in_viewport(composer, "composer-after-long-msg")
    scroll_container = page.get_by_test_id("chat-scroll-container")
    wait_until(
        lambda: scroll_container.evaluate("el => el.scrollHeight > el.clientHeight"),
        timeout_s=5.0,
        desc="chat scroll container scrollable",
    )
    scroll_container.evaluate("el => { el.scrollTop = 0; }")
    assert scroll_container.evaluate("el => el.scrollTop") == 0
    expect_in_viewport(composer, "composer-at-top-scroll")
    scroll_container.evaluate("el => { el.scrollTop = el.scrollHeight; }")
    expect_in_viewport(composer, "composer-at-bottom-scroll")
    expect_no_horizontal_overflow(page, "mobile-long-scroll")

    # 3. Wide markdown stress test (long inline code, fenced code block with horizontal scroll, wide table)
    long_tok = "mobilewide" + ("0123456789abcdef" * 16)
    wide_md = (
        "mobile markdown stress\n\n"
        f"Inline code: `{long_tok}`\n\n"
        "```ts\n"
        f'const value = "{long_tok}";\n'
        "```\n\n"
        "| field | value |\n"
        "| --- | --- |\n"
        f"| token | {long_tok} |\n"
    )
    composer.fill(wide_md)
    page.get_by_role("button", name="Send").click()
    md_body = messages_pane.get_by_test_id("message-body").filter(has_text="mobile markdown stress").first
    md_body.wait_for(timeout=8000)
    body_metrics = md_body.evaluate(
        """el => ({
          right: el.getBoundingClientRect().right,
          vw: document.documentElement.clientWidth,
          overflowX: getComputedStyle(el).overflowX,
        })"""
    )
    assert body_metrics["right"] <= body_metrics["vw"] + 1, f"Wide markdown body overflowed: {body_metrics}"
    code_block = md_body.get_by_test_id("code-block").first
    code_block.wait_for(timeout=5000)
    code_metrics = code_block.evaluate(
        """el => ({
          overflowX: getComputedStyle(el).overflowX,
          scrollWidth: el.scrollWidth,
          clientWidth: el.clientWidth,
          right: el.getBoundingClientRect().right,
          vw: document.documentElement.clientWidth,
        })"""
    )
    assert code_metrics["overflowX"] == "auto", f"Code block not horizontally scrollable: {code_metrics}"
    assert code_metrics["scrollWidth"] > code_metrics["clientWidth"], f"Code block didn't overflow internally: {code_metrics}"
    assert code_metrics["right"] <= code_metrics["vw"] + 1, f"Code block overflowed viewport: {code_metrics}"
    code_block.evaluate("el => { el.scrollLeft = el.scrollWidth; }")
    assert code_block.evaluate("el => el.scrollLeft") > 0
    table_metrics = md_body.locator("table").first.evaluate(
        """el => ({
          right: el.getBoundingClientRect().right,
          vw: document.documentElement.clientWidth,
        })"""
    )
    assert table_metrics["right"] <= table_metrics["vw"] + 1, f"Markdown table overflowed: {table_metrics}"
    expect_no_horizontal_overflow(page, "mobile-wide-markdown")
