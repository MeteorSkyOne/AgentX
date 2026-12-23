import json
import os
import time
import urllib.request
from contextlib import contextmanager
from pathlib import Path

DEFAULT_BINARY = Path(__file__).resolve().parents[2] / "dist" / "agentx"
BINARY = str(Path(os.environ.get("AGENTX_E2E_BINARY", DEFAULT_BINARY)).resolve())


def api_req(base_url: str, path: str, token: str, method: str = "GET", body=None):
    data = json.dumps(body).encode("utf-8") if body is not None else None
    headers = {"authorization": f"Bearer {token}"}
    if data is not None:
        headers["content-type"] = "application/json"
    req = urllib.request.Request(f"{base_url}{path}", data=data, headers=headers, method=method)
    with urllib.request.urlopen(req, timeout=15) as resp:
        data = resp.read()
        return json.loads(data) if data else None


def answer_question_option(page, option_label: str = "proceed", index: int = 0) -> None:
    card = page.locator("[data-question-id]").nth(index)
    card.wait_for(timeout=5000)
    card.get_by_role("button", name=option_label).click()
    card.get_by_role("button", name="Send", exact=True).click()


@contextmanager
def hold_workspace_save(page, name, *versions):
    """Hold the first PUT before it reaches the server and check the exact write order."""
    events = []
    held = []

    def matches(request):
        return (
            request.method == "PUT"
            and "/api/plugins/workspace-files/workspaces/" in request.url
            and request.url.endswith("/files")
            and request.post_data_json["path"] == name
        )

    def on_request(request):
        if matches(request):
            events.append(("send", request.post_data_json["content"]))

    def on_response(response):
        if matches(response.request):
            events.append((response.status, response.request.post_data_json["content"]))

    page.on("request", on_request)
    page.on("response", on_response)
    try:
        page.route("**/api/plugins/workspace-files/workspaces/*/files", held.append, times=1)
        with page.expect_request(matches):
            page.get_by_role("button", name="Save", exact=True).click()
        yield
        # No subsequent PUT may leave the browser before the first one has completed.
        assert events == [("send", versions[0])], (name, events)
        with page.expect_response(
            lambda r: matches(r.request) and r.request.post_data_json["content"] == versions[-1]
        ) as last:
            held.pop().continue_()
        last.value.finished()
        expected = [event for version in versions for event in (("send", version), (200, version))]
        assert events == expected, (name, events)
    finally:
        page.remove_listener("request", on_request)
        page.remove_listener("response", on_response)


def ws_monaco_wait(page, scope_selector: str = '[data-testid="workspace-files-view"]') -> None:
    page.locator(f"{scope_selector} .monaco-editor .view-lines").wait_for(timeout=8000)
    page.wait_for_timeout(80)


def ws_monaco_text(page, scope_selector: str = '[data-testid="workspace-files-view"]') -> str:
    return page.evaluate(
        """
        (sel) => {
          const lines = Array.from(document.querySelectorAll(`${sel} .monaco-editor .view-line`));
          lines.sort((a, b) => (parseFloat(a.style.top || '0') || 0) - (parseFloat(b.style.top || '0') || 0));
          return lines.map((el) => (el.textContent || '').replace(/\\u00a0/g, ' ')).join('\\n');
        }
        """,
        scope_selector,
    )


def ws_monaco_fill(page, text: str, scope_selector: str = '[data-testid="workspace-files-view"]') -> None:
    view_lines = page.locator(f"{scope_selector} .monaco-editor .view-lines")
    view_lines.wait_for(timeout=8000)
    view_lines.click()
    page.keyboard.press("Control+a")
    page.keyboard.press("Backspace")
    if text:
        page.keyboard.insert_text(text)
    page.wait_for_timeout(80)


def term_text(page, scope_selector: str = '[data-testid="terminal-output"]') -> str:
    return page.evaluate(
        """
        (sel) => {
          const root = document.querySelector(sel);
          if (!root) return '';
          const rows = root.querySelectorAll('.xterm-rows > div');
          if (rows.length > 0) {
            return Array.from(rows).map((r) => r.textContent || '').join('\\n');
          }
          const acc = root.querySelector('.xterm-accessibility-tree');
          if (acc) return acc.textContent || '';
          return root.textContent || '';
        }
        """,
        scope_selector,
    )


def term_send(page, cmd: str, scope_selector: str = '[data-testid="terminal-output"]') -> None:
    box = page.locator(scope_selector)
    box.wait_for(timeout=5000)
    box.click()
    page.keyboard.insert_text(cmd)
    page.keyboard.press("Enter")

def open_view(page, label: str) -> None:
    page.locator('[data-testid="mobile-shell"], [data-testid="desktop-shell"]').first.wait_for()
    if page.get_by_test_id("mobile-shell").count():
        if label in ("Notifications", "MCP"):
            navigate(page, "Account settings")
            tab = "MCP & Tools" if label == "MCP" else label
            page.get_by_role("tab", name=tab, exact=True).tap()
            return
        nav = open_mobile_nav(page)
        button = nav.get_by_role("button", name=label, exact=True).first
        if not button.is_visible():
            nav.get_by_role("button", name="Tools", exact=True).first.tap()
        button.tap()
        nav.wait_for(state="detached")
        return
    if label in ("Metrics", "Tasks", "Roadmap"):
        btn = page.locator("aside").get_by_role("button", name=label, exact=True).first
        btn.wait_for(timeout=5000)
        btn.click()
        return
    if label in ("Diagrams", "Notes"):
        btn = page.locator("aside").get_by_role("button", name=label, exact=True).first
        if not btn.is_visible():
            tools = page.locator("aside").get_by_role("button", name="Tools", exact=True).first
            tools.wait_for(timeout=5000)
            tools.click()
        btn.wait_for(timeout=5000)
        btn.click()
        return
    # Command Palette navigation for overlay/dock/settings-backed plugin views (Files, Terminal, Notifications, MCP)
    page.keyboard.press("Escape")
    page.locator("body").click(position={"x": 10, "y": 10}, force=True)
    page.keyboard.press("Control+k")
    search = page.get_by_label("Command palette search")
    search.wait_for(timeout=5000)
    search.fill(label)
    opt = page.get_by_role("option").filter(has_text=label).filter(has_text="Plugin View").first
    opt.wait_for(timeout=5000)
    opt.click()


def open_settings_view(page) -> None:
    page.keyboard.press("Escape")
    page.locator("body").click(position={"x": 10, "y": 10}, force=True)
    page.keyboard.press("Control+k")
    search = page.get_by_label("Command palette search")
    search.wait_for(timeout=5000)
    search.fill("Open Settings & Plugins")
    opt = page.get_by_role("option").filter(has_text="Open Settings & Plugins").first
    opt.wait_for(timeout=5000)
    opt.click()

def expect_no_horizontal_overflow(page, label: str) -> None:
    metrics = page.evaluate(
        """() => ({
          body: document.body.scrollWidth,
          doc: document.documentElement.scrollWidth,
          viewport: document.documentElement.clientWidth,
        })"""
    )
    assert max(metrics["body"], metrics["doc"]) <= metrics["viewport"] + 1, (
        f"[{label}] Horizontal overflow detected: {metrics}"
    )


def expect_all_visible_buttons_in_viewport(page, container_selector: str, label: str) -> None:
    offenders = page.evaluate(
        """(sel) => {
          const root = document.querySelector(sel);
          if (!root) return [{ error: `Missing container: ${sel}` }];
          const vw = document.documentElement.clientWidth;
          const out = [];
          for (const btn of root.querySelectorAll('button')) {
            const style = getComputedStyle(btn);
            if (style.display === 'none' || style.visibility === 'hidden') continue;
            const r = btn.getBoundingClientRect();
            if (r.width === 0 || r.height === 0) continue;
            if (r.left < -1 || r.right > vw + 1) {
              out.push({
                label: btn.getAttribute('aria-label') || btn.textContent?.trim() || '',
                left: Math.round(r.left),
                right: Math.round(r.right),
                vw,
              });
            }
          }
          return out;
        }""",
        container_selector,
    )
    assert offenders == [], f"[{label}] Buttons overflow viewport in {container_selector}: {offenders}"


def expect_in_viewport(locator, label: str) -> None:
    box = locator.bounding_box()
    assert box is not None, f"[{label}] Element has no bounding box"
    vp = locator.page.viewport_size
    assert vp is not None
    assert box["x"] >= -1 and box["y"] >= -1, f"[{label}] Element starts outside viewport: {box}"
    assert box["x"] + box["width"] <= vp["width"] + 1, f"[{label}] Element overflows right edge: {box} vs {vp}"
    assert box["y"] + box["height"] <= vp["height"] + 1, f"[{label}] Element overflows bottom edge: {box} vs {vp}"


def open_mobile_nav(page):
    page.get_by_role("button", name="Navigation").tap()
    nav = page.get_by_test_id("mobile-nav-drawer")
    nav.wait_for(timeout=5000)
    return nav


def wait_until(predicate, timeout_s: float = 10.0, interval_s: float = 0.1, desc: str = "condition"):
    deadline = time.monotonic() + timeout_s
    last_val = None
    while time.monotonic() < deadline:
        last_val = predicate()
        if last_val:
            return last_val
        time.sleep(interval_s)
    raise AssertionError(f"Timed out waiting for {desc} (last={last_val!r})")


def navigate(page, label):
    page.locator('[data-testid="mobile-shell"], [data-testid="desktop-shell"]').first.wait_for()
    if page.get_by_test_id("mobile-shell").count():
        settings = page.get_by_role("dialog", name="Account & Workspace Settings")
        if settings.is_visible():
            settings.locator('[data-slot="dialog-close"]').tap()
            settings.wait_for(state="detached")
        drawer = open_mobile_nav(page)
        drawer.get_by_role("button", name=label, exact=True).tap()
        drawer.wait_for(state="detached")
    else:
        page.get_by_role("button", name=label, exact=True).click()
