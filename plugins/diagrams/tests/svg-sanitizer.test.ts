import { describe, expect, test } from "bun:test";
import { DiagramRenderError, sanitizeSvg } from "../src/server/svg-sanitizer.ts";

describe("@agentx/plugin-diagrams SVG sanitizer security (TDD)", () => {
  test("strips script, foreignObject, iframe, object, image, event handlers, and nested tag obfuscation", () => {
    const hostile = `<?xml version="1.0"?>
      <!DOCTYPE svg [ <!ENTITY xxe SYSTEM "file:///etc/passwd"> ]>
      <!-- evil comment -->
      <svg width="200" height="100" onload="alert(1)" onClick="alert(2)">
        <script>alert('xss')</script>
        <svg:script type="text/javascript">alert('ns')</svg:script>
        <scr<script>ipt>alert('nested')</scr</script>ipt>
        <foreignObject width="100" height="100"><body xmlns="http://www.w3.org/1999/xhtml"><img src=x onerror=alert(3)/></body></foreignObject>
        <iframe src="https://evil.example"></iframe>
        <image href="https://evil.example/pixel.png" />
        <a href="javascript:alert(4)" xlink:href="&#x6a;avascript:alert(5)"><rect width="10" height="10" onerror="alert(6)"/></a>
        <a href="#safe-anchor"><text x="10" y="20">Safe Text</text></a>
        <use href="https://evil.example/bad.svg#x" />
        <use href="#good-def" />
        <animate attributeName="href" to="javascript:alert(7)" />
      </svg>`;

    const clean = sanitizeSvg(hostile);
    expect(clean).toContain('xmlns="http://www.w3.org/2000/svg"');
    expect(clean).toContain("Safe Text");
    expect(clean).toContain('href="#safe-anchor"');
    expect(clean).toContain('href="#good-def"');

    // Every dangerous vector must be completely gone
    expect(clean.toLowerCase()).not.toContain("<script");
    expect(clean.toLowerCase()).not.toContain("foreignobject");
    expect(clean.toLowerCase()).not.toContain("<iframe");
    expect(clean.toLowerCase()).not.toContain("<image");
    expect(clean.toLowerCase()).not.toContain("<animate");
    expect(clean.toLowerCase()).not.toContain("onload");
    expect(clean.toLowerCase()).not.toContain("onclick");
    expect(clean.toLowerCase()).not.toContain("onerror");
    expect(clean.toLowerCase()).not.toContain("javascript:");
    expect(clean.toLowerCase()).not.toContain("evil.example");
    expect(clean.toLowerCase()).not.toContain("<!doctype");
    expect(clean.toLowerCase()).not.toContain("<!entity");
  });

  test("strips dangerous CSS @import, expression(), external url(), while preserving internal url(#id)", () => {
    const input = `<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100">
      <style>@import url("https://evil.example/a.css"); .a { fill: red; }</style>
      <style>.ok { fill: url(#grad1); background: url(https://evil.example/bg.png); }</style>
      <rect style="fill: url(#grad1); background-image: url('https://evil.example/x.png')" width="10" height="10" />
      <rect style="width: expression(alert(1))" width="10" height="10" />
    </svg>`;

    const clean = sanitizeSvg(input);
    expect(clean).toContain("url(#grad1)");
    expect(clean.toLowerCase()).not.toContain("@import");
    expect(clean.toLowerCase()).not.toContain("expression(");
    expect(clean.toLowerCase()).not.toContain("evil.example");
  });

  test("rejects empty, non-SVG, and oversized SVG payloads", () => {
    expect(() => sanitizeSvg("")).toThrow(DiagramRenderError);
    expect(() => sanitizeSvg("<html><body>not svg</body></html>")).toThrow(DiagramRenderError);
    expect(() => sanitizeSvg("<svg><rect/></svg> trailing")).toThrow(DiagramRenderError);

    const big = `<svg xmlns="http://www.w3.org/2000/svg">${"a".repeat(2048)}</svg>`;
    expect(() => sanitizeSvg(big, 1024)).toThrow(DiagramRenderError);
  });

  test("P2 #1 (R2 / R1 P2 #4): strips external url() from presentation attributes while keeping internal url(#id), and rejects illegal XML 1.0 chars/structure", () => {
    const withPresentationUris = `<svg xmlns="http://www.w3.org/2000/svg" width="120" height="80">
      <defs><linearGradient id="grad1"></linearGradient></defs>
      <rect fill="url(https://evil.example/paint.svg#p)" stroke="url('http://evil.example/s.svg#x')" filter="url(//evil.example/f.svg#f)" clip-path="url(/external.svg#c)" mask="&#x75;rl(https://evil.example/m.svg#m)" marker-end="url(https://evil.example/a.svg#a)" width="40" height="40" />
      <rect fill="url(#grad1)" marker-end="url(#arrow-ok)" style="stroke: &#x75;rl(https://evil.example/css.svg#p); fill: url(#grad1)" width="40" height="40" />
      <rect fill="url(&quot;#grad1&quot;)" stroke="url(&apos;#grad1&apos;)" width="20" height="20" />
      <text title="A > B">Hello</text>
    </svg>`;

    const clean = sanitizeSvg(withPresentationUris);
    expect(clean).toContain('fill="url(#grad1)"');
    expect(clean).toContain('fill="url(&quot;#grad1&quot;)"');
    expect(clean).toContain('stroke="url(&apos;#grad1&apos;)"');
    expect(clean).toContain('marker-end="url(#arrow-ok)"');
    expect(clean).toContain("Hello");
    expect(clean.toLowerCase()).not.toContain("evil.example");
    expect(clean.toLowerCase()).not.toContain("/external.svg");

    // Quoted '>' inside root <svg> attribute and nested tags must be accepted as valid XML 1.0
    const gtSvg = sanitizeSvg(`<svg title="Root > Child"><text title="A > B">Hello</text></svg>`);
    expect(gtSvg).toContain('xmlns="http://www.w3.org/2000/svg"');
    expect(gtSvg).toContain("Hello");

    // Illegal XML 1.0 control characters, duplicate/malformed attributes, unescaped '&'/'<' in attrs, and broken structure MUST be rejected with 400
    for (const invalid of [
      `<svg xmlns="http://www.w3.org/2000/svg"><text>bad\u0007bell</text></svg>`,
      `<svg xmlns="http://www.w3.org/2000/svg"><text>bad\u0000nul</text></svg>`,
      `<svg xmlns="http://www.w3.org/2000/svg"><text>bad\u001besc</text></svg>`,
      `<svg xmlns="http://www.w3.org/2000/svg"><text>bad&#7;ref</text></svg>`,
      `<svg xmlns="http://www.w3.org/2000/svg"><text>bad&#x1b;ref</text></svg>`,
      `<svg xmlns="http://www.w3.org/2000/svg"><g><rect /></svg>`,
      `<svg xmlns="http://www.w3.org/2000/svg"><text>raw & ampersand</text></svg>`,
      `<svg xmlns="http://www.w3.org/2000/svg"><rect width="5" width="6"/></svg>`,
      `<svg xmlns="http://www.w3.org/2000/svg"><rect width="5"height="6"/></svg>`,
      `<svg xmlns="http://www.w3.org/2000/svg"><rect width=5/></svg>`,
      `<svg xmlns="http://www.w3.org/2000/svg"><text title="A < B">Hello</text></svg>`,
      `<svg xmlns="http://www.w3.org/2000/svg"><text title="A & B">Hello</text></svg>`,
    ]) {
      let caught: unknown;
      try {
        sanitizeSvg(invalid);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(DiagramRenderError);
      expect((caught as DiagramRenderError).status).toBe(400);
      expect((caught as DiagramRenderError).code).toBe("invalid_svg_xml");
    }
  });
});
