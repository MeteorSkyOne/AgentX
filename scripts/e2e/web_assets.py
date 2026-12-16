import gzip
import urllib.request

from actions import send


def run(s):
    # The fixture starts the standalone binary outside the checkout and blocks external requests.
    page = s.page
    script = page.locator('script[type="module"][src]').first.get_attribute("src")
    url = s.base_url + script
    with urllib.request.urlopen(urllib.request.Request(url, headers={"Accept-Encoding": "gzip"})) as r:
        # covers: packages/cli/src/web-assets.ts
        assert r.headers["Content-Encoding"] == "gzip" and r.headers["Vary"] == "Accept-Encoding"
        assert r.headers["Cache-Control"] == "public, max-age=31536000, immutable"
        payload = gzip.decompress(r.read())
    with urllib.request.urlopen(urllib.request.Request(url, headers={"Accept-Encoding": "identity"})) as r:
        # covers: packages/cli/src/web-assets.ts
        assert not r.headers["Content-Encoding"] and r.read() == payload
    with urllib.request.urlopen(s.base_url + "/projects/1") as r:
        assert r.headers["Cache-Control"] == "no-cache" and script in r.read().decode()

    send(s, r"Formula $x^2 + \frac{1}{2}$")
    page.locator(".katex .mfrac").first.wait_for()
    fonts = page.evaluate("""async () => {
        await document.fonts.ready;
        const faces = [...document.fonts].filter(f => f.family !== "codicon");
        await Promise.all(faces.map(f => f.load()));
        return faces.filter(f => f.status === "loaded").map(f => f.family.replaceAll('"', ''));
    }""")
    # covers: packages/cli/src/web-assets.ts
    assert {"Baloo 2", "Nunito", "KaTeX_Main", "KaTeX_Math"} <= set(fonts), fonts
    formats = page.evaluate("""() => [...document.styleSheets]
      .flatMap(sheet => [...sheet.cssRules])
      .filter(rule => rule instanceof CSSFontFaceRule && /Nunito|Baloo 2|KaTeX_/.test(rule.cssText))
      .map(rule => rule.style.getPropertyValue("src"))""")
    # covers: packages/cli/vite.config.ts
    assert formats and all("woff2" in src and src.count("url(") == 1 for src in formats), formats
    assert not s.external_requests
