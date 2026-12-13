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
});
