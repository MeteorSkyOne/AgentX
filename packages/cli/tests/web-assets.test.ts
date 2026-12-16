import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compileWithWebAssets, packWebAssets } from "../../../scripts/build-bin.ts";
import {
  contentTypeForPath,
  createStaticWebHandler,
  resolveWebBuildFingerprint,
  unpackWebAssets,
} from "../src/web-assets.ts";

describe("web-assets static & gzip serving", () => {
  test("a standalone executable reads packed bytes and leaves the source stub untouched", async () => {
    const dist = join(import.meta.dir, "../../../dist");
    mkdirSync(dist, { recursive: true });
    const dir = mkdtempSync(join(dist, "web-embed-test-"));
    const stub = join(import.meta.dir, "../src/embedded-web.json");
    const before = readFileSync(stub);
    try {
      const html = "<html>Standalone build fixture</html>".repeat(50);
      const webDir = join(dir, "dist-web");
      mkdirSync(webDir);
      writeFileSync(join(webDir, "index.html"), html);
      const expected = packWebAssets(webDir);
      const entrypoint = join(dir, "probe.ts");
      writeFileSync(
        entrypoint,
        `import path from ${JSON.stringify(stub)};
        await Bun.write(Bun.stdout, Bun.file(path));`,
      );
      const binary = join(dir, "probe");
      await compileWithWebAssets(entrypoint, webDir, binary);
      const probe = Bun.spawnSync([binary], { cwd: dir });
      expect(probe.exitCode).toBe(0);
      expect(probe.stdout).toEqual(expected);
      expect(readFileSync(stub)).toEqual(before);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30000);

  test("round-trips nested assets, empty files, and binary data with exact gzip bytes", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agentx-web-pack-"));
    try {
      expect(() => packWebAssets(dir)).toThrow("Built web dist not found");
      mkdirSync(join(dir, "assets"));
      const html = Buffer.from("<html>hello</html>".repeat(200));
      const font = Buffer.from([0, 10, 255, 240, 127, 0]);
      writeFileSync(join(dir, "index.html"), html);
      writeFileSync(join(dir, "assets", "字.woff2"), font);
      writeFileSync(join(dir, "empty.txt"), "");
      const archive = packWebAssets(dir);
      const assets = unpackWebAssets(archive);
      expect(Object.keys(assets)).toHaveLength(3);
      expect(assets["/assets/字.woff2"]?.bytes).toEqual(font);
      expect(assets["/assets/字.woff2"]?.bytes.buffer).toBe(archive.buffer);
      expect(assets["/assets/字.woff2"]?.gzip).toBe(false);
      expect(assets["/empty.txt"]?.bytes.byteLength).toBe(0);
      const handler = createStaticWebHandler({ assets });
      const gzip = handler(
        new Request("http://localhost/", { headers: { "Accept-Encoding": "gzip" } }),
      );
      expect(await gzip?.bytes()).toEqual(Bun.gzipSync(html, { level: 9 }));
      expect(await handler(new Request("http://localhost/"))?.text()).toBe(html.toString());
      expect(() => unpackWebAssets(archive.subarray(0, -1))).toThrow("Invalid embedded");
      expect(() => unpackWebAssets(Buffer.concat([archive, font]))).toThrow("trailing");
      expect(() => unpackWebAssets(Buffer.from("[]"))).toThrow("Missing embedded");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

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
    const gzJs = Bun.gzipSync(Buffer.from(rawJs));
    const handler = createStaticWebHandler({
      assets: {
        "/index.html": {
          gzip: false,
          bytes: Buffer.from("<!doctype html><html></html>"),
        },
        "/assets/main-abc.js": {
          bytes: gzJs,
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
    expect(await handler(new Request("http://localhost/projects/1"))?.text()).toContain("doctype");
    expect(handler(new Request("http://localhost/assets/missing.js"))).toBeNull();
    expect(handler(new Request("http://localhost/api/status"))).toBeNull();
  });

  test("the source stub selects the CLI dist-web directory when available", () => {
    const diskDir = join(import.meta.dir, "../dist-web");
    expect(resolveWebBuildFingerprint()).toBe(resolveWebBuildFingerprint({ assets: {}, diskDir }));
  });

  test("resolveWebBuildFingerprint hashes assets/diskDir and enforces sibling-prefix path containment", async () => {
    const fp1 = resolveWebBuildFingerprint({
      assets: {
        "/index.html": {
          gzip: false,
          bytes: Buffer.from("<html>v1</html>"),
        },
      },
    });
    const fp2 = resolveWebBuildFingerprint({
      assets: {
        "/index.html": {
          gzip: false,
          bytes: Buffer.from("<html>v2</html>"),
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
