import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  contentTypeForPath,
  createStaticWebHandler,
  resolveWebBuildFingerprint,
} from "../src/web-assets.ts";

describe("web-assets static & gzip serving", () => {
  test("contentTypeForPath resolves font, wasm, webp, and fallback MIME types", () => {
    expect(contentTypeForPath("/assets/font.woff")).toBe("font/woff");
    expect(contentTypeForPath("/assets/font.woff2")).toBe("font/woff2");
    expect(contentTypeForPath("/assets/font.ttf")).toBe("font/ttf");
    expect(contentTypeForPath("/assets/font.otf")).toBe("font/otf");
    expect(contentTypeForPath("/assets/mod.wasm")).toBe("application/wasm");
    expect(contentTypeForPath("/assets/pic.webp")).toBe("image/webp");
    expect(contentTypeForPath("/assets/unknown.bin")).toBe("application/octet-stream");
  });

  test("createStaticWebHandler serves gzipped assets, caches /assets/*, sets no-cache on HTML, and reuses decoded buffers", async () => {
    const rawJs = "console.log('cached-bundle');".repeat(10);
    const gzJs = Buffer.from(Bun.gzipSync(Buffer.from(rawJs))).toString("base64");
    const handler = createStaticWebHandler({
      assets: {
        "/index.html": {
          contentType: "text/html; charset=utf-8",
          base64: Buffer.from("<!doctype html><html></html>").toString("base64"),
        },
        "/assets/main-abc.js": {
          contentType: "application/javascript; charset=utf-8",
          base64: gzJs,
          gzip: true,
        },
      },
    });

    const gzRes = handler(
      new Request("http://localhost/assets/main-abc.js", {
        headers: { "accept-encoding": "gzip, deflate, br" },
      }),
    );
    expect(gzRes).not.toBeNull();
    expect(gzRes?.status).toBe(200);
    expect(gzRes?.headers.get("content-encoding")).toBe("gzip");
    expect(gzRes?.headers.get("vary")).toBe("Accept-Encoding");
    expect(gzRes?.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
    const gzBuf = Buffer.from(gzRes ? await gzRes.arrayBuffer() : new ArrayBuffer(0));
    expect(Buffer.from(Bun.gunzipSync(gzBuf)).toString("utf8")).toBe(rawJs);

    const plainRes1 = handler(new Request("http://localhost/assets/main-abc.js"));
    const plainRes2 = handler(new Request("http://localhost/assets/main-abc.js"));
    expect(plainRes1?.status).toBe(200);
    expect(plainRes1?.headers.get("content-encoding")).toBeNull();
    expect(plainRes1?.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
    expect(await plainRes1?.text()).toBe(rawJs);
    expect(await plainRes2?.text()).toBe(rawJs);

    const htmlRes = handler(new Request("http://localhost/"));
    expect(htmlRes?.headers.get("cache-control")).toBe("no-cache");
  });

  test("resolveWebBuildFingerprint hashes assets/diskDir and enforces sibling-prefix path containment", async () => {
    const fp1 = resolveWebBuildFingerprint({
      assets: {
        "/index.html": {
          contentType: "text/html",
          base64: Buffer.from("<html>v1</html>").toString("base64"),
        },
      },
    });
    const fp2 = resolveWebBuildFingerprint({
      assets: {
        "/index.html": {
          contentType: "text/html",
          base64: Buffer.from("<html>v2</html>").toString("base64"),
        },
      },
    });
    expect(fp1).toMatch(/^[a-f0-9]{8}$/);
    expect(fp2).toMatch(/^[a-f0-9]{8}$/);
    expect(fp1).not.toBe(fp2);

    const root = mkdtempSync(join(tmpdir(), "agentx-web-assets-"));
    try {
      const distDir = join(root, "dist");
      const siblingDir = join(root, "dist-secret");
      mkdirSync(join(distDir, "assets"), { recursive: true });
      mkdirSync(siblingDir, { recursive: true });
      writeFileSync(join(distDir, "index.html"), "<!doctype html><html>ok</html>");
      writeFileSync(join(distDir, "assets", "app-123.js"), "console.log(1);");
      writeFileSync(join(siblingDir, "leak.txt"), "TOP_SECRET");

      const diskFp = resolveWebBuildFingerprint({ assets: {}, diskDir: distDir });
      expect(diskFp).toMatch(/^[a-f0-9]{8}$/);

      const handler = createStaticWebHandler({ assets: {}, diskDir: distDir });
      const siblingAttempt = handler(new Request("http://localhost/../dist-secret/leak.txt"));
      expect(siblingAttempt).toBeNull();
      const validHtml = handler(new Request("http://localhost/"));
      expect(validHtml?.headers.get("cache-control")).toBe("no-cache");
      expect(await validHtml?.text()).toContain("ok");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
