import json
import urllib.request

from ui import api_req, navigate


def run(s):
    s.seed_bob()
    s.seed_diagrams("Arch Diagram")
    expected_dgm_400 = "Failed to load resource: the server responded with a status of 400 (Bad Request)"
    alice_token = s.alice_token
    base_url = s.base_url
    console_errors = s.console_errors
    page = s.page
    project_id = s.project_id
    xss_dgm = s.xss_dgm
    # 5g) R2 P2 #1 (XML-illegal control char rejected + DiagramPreview onError decode fallback & recovery)
    #     AND R2 P2 #4 (Nested loop/alt sequence SVG getBBox() non-overlapping header geometry)
    page.get_by_role("button", name="Refresh", exact=True).click()
    page.wait_for_function(
        "() => document.querySelectorAll('[data-testid^=\"diagram-item-\"]').length < 20",
        timeout=5000,
    )
    assert not console_errors, f"Unexpected console errors before R2 P2 #1 check: {console_errors}"
    page.get_by_test_id("diagram-source-editor").fill('flowchart TD\n  A["bad\x07ctrl"] --> B')
    page.get_by_test_id("diagram-studio-error").wait_for(timeout=5000)
    assert "illegal XML" in page.get_by_test_id("diagram-studio-error").inner_text()
    if expected_dgm_400 in console_errors:
        console_errors.remove(expected_dgm_400)

    # Also verify client-side <img> onError decode fallback when a malformed SVG payload arrives, then recover cleanly
    page.evaluate(
        """
        () => {
          const origFetch = window.fetch.bind(window);
          window.__dgmInjectBrokenSvg = true;
          window.__restoreBrokenSvgFetch = () => { window.fetch = origFetch; };
          window.fetch = async (input, init) => {
            const url = typeof input === 'string' ? input : input.url;
            if (window.__dgmInjectBrokenSvg && url.includes('/api/plugins/diagrams/render')) {
              window.__dgmInjectBrokenSvg = false;
              return new Response(
                JSON.stringify({ format: 'mermaid', svg: '<svg xmlns="http://www.w3.org/2000/svg"><broken', cached: false }),
                { status: 200, headers: { 'content-type': 'application/json' } }
              );
            }
            return origFetch(input, init);
          };
        }
        """
    )
    page.get_by_test_id("diagram-source-editor").fill("flowchart TD\n  TriggerBroken --> Fallback")
    page.wait_for_function(
        "() => (document.querySelector('[data-testid=\"diagram-studio-error\"]')?.textContent || '').toLowerCase().includes('decode')",
        timeout=5000,
    )
    assert "TriggerBroken --> Fallback" in page.get_by_test_id("diagram-studio-error").inner_text()
    page.evaluate("() => { window.__restoreBrokenSvgFetch(); }")

    # Recover cleanly with nested loop/alt sequence diagram and verify real Chromium SVG getBBox() non-overlap
    nested_seq_src = "sequenceDiagram\n  loop retry\n    alt valid\n      A->>B: send\n    else invalid\n      B-->>A: reject\n    end\n  end"
    page.get_by_test_id("diagram-source-editor").fill(nested_seq_src)
    page.wait_for_function(
        """
        () => {
          const err = document.querySelector('[data-testid="diagram-studio-error"]');
          const img = document.querySelector('[data-testid="diagram-studio-image"]');
          return !err && Boolean(img && img.src.startsWith('blob:') && img.complete && img.naturalWidth > 0);
        }
        """,
        timeout=8000,
    )
    nested_rendered = api_req(
        base_url,
        "/api/plugins/diagrams/render",
        alice_token,
        method="POST",
        body={"format": "mermaid", "source": nested_seq_src},
    )
    bbox_check = page.evaluate(
        """
        (svgText) => {
          const host = document.createElement('div');
          host.style.position = 'fixed';
          host.style.left = '-9999px';
          host.innerHTML = svgText;
          document.body.appendChild(host);
          try {
            const texts = Array.from(host.querySelectorAll('svg text'));
            const boxOf = (label) => {
              const el = texts.find((t) => (t.textContent || '').trim() === label);
              if (!el) return null;
              const b = el.getBBox();
              return { x: b.x, y: b.y, w: b.width, h: b.height };
            };
            return {
              loop: boxOf('loop'),
              retry: boxOf('[retry]'),
              alt: boxOf('alt'),
              valid: boxOf('[valid]'),
            };
          } finally {
            host.remove();
          }
        }
        """,
        nested_rendered["svg"],
    )
    assert bbox_check["loop"] and bbox_check["alt"] and bbox_check["retry"] and bbox_check["valid"]
    assert bbox_check["alt"]["y"] >= bbox_check["loop"]["y"] + bbox_check["loop"]["h"], (
        f"R2 P2 #4: Nested alt header overlaps loop header: {bbox_check}"
    )
    assert bbox_check["valid"]["y"] >= bbox_check["retry"]["y"] + bbox_check["retry"]["h"], (
        f"R2 P2 #4: Nested [valid] overlaps [retry]: {bbox_check}"
    )

    # 6. Cross-org isolation over real HTTP (Bob in Org B gets 404 on Alice's project & diagram)
    bob_login_req = urllib.request.Request(
        f"{base_url}/api/core/auth/login",
        data=json.dumps({"username": "bob", "password": "alicepass"}).encode("utf-8"),
        headers={"content-type": "application/json"},
        method="POST",
    )
    with urllib.request.urlopen(bob_login_req) as bob_login_resp:
        bob_token_dgm = json.loads(bob_login_resp.read().decode("utf-8"))["token"]
    for foreign_path in [
        f"/api/plugins/diagrams/projects/{project_id}/diagrams",
        f"/api/plugins/diagrams/diagrams/{xss_dgm['id']}",
    ]:
        foreign_req = urllib.request.Request(
            f"{base_url}{foreign_path}",
            headers={"authorization": f"Bearer {bob_token_dgm}"},
            method="GET",
        )
        try:
            urllib.request.urlopen(foreign_req)
            raise AssertionError(f"Expected 404 for Bob on {foreign_path}")
        except urllib.error.HTTPError as http_err:
            assert http_err.code == 404, f"Expected 404 for Bob, got {http_err.code}"

    # 7. Inline Chat markdown.codeBlocks rendering (mermaid, mmd + semicolon syntax, and CommonMark container/fence safety)
    navigate(page, "# alice-secret")
    page.get_by_test_id("diagrams-view").wait_for(state="detached", timeout=5000)
    alice_channels = api_req(base_url, f"/api/core/projects/{project_id}/channels", alice_token)
    alice_secret_ch = next(c for c in alice_channels if c["name"] == "alice-secret")
    api_req(
        base_url,
        f"/api/core/conversations/channel/{alice_secret_ch['id']}/messages",
        alice_token,
        method="POST",
        body={
            "body": "Inline diagram check:\n```mermaid\nflowchart LR\n  Chat[Chat] --> Slot[CodeBlock Slot]\n```"
        },
    )
    api_req(
        base_url,
        f"/api/core/conversations/channel/{alice_secret_ch['id']}/messages",
        alice_token,
        method="POST",
        body={
            "body": (
                "MMD alias check:\r\n```mmd\r\ngraph TD; A-->B\r\n```\r\n"
                "\t```d2\r\n\ta -> b\r\n\t```\r\n"
                "- ~~~~md\r\n  ~~~d2\r\n  A -> B\r\n  ~~~\r\n  ~~~~\r\n"
                "1. ~~~~md\r\n   ~~~d2\r\n   A -> B\r\n   ~~~\r\n   ~~~~\r\n"
                "````markdown\r\n```d2\r\na -> b\r\n```"
            )
        },
    )
    page.wait_for_function(
        """
        () => {
          const imgs = Array.from(document.querySelectorAll('[data-testid="chat-diagram-mermaid-image"]'));
          return imgs.length >= 2 && imgs.every((img) => img.src.startsWith('blob:') && img.complete && img.naturalWidth > 0);
        }
        """,
        timeout=8000,
    )
    assert page.locator('[data-testid="chat-diagram-block-d2"]').count() == 0, (
        "Tab-indented, list-contained, or unclosed outer fence D2 example was wrongly rendered as a diagram!"
    )
