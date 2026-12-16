import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { extname, join, normalize, resolve, sep } from "node:path";
import embeddedPath from "./embedded-web.json";

export interface WebAssetEntry {
  path: string;
  length: number;
  gzip: boolean;
}

interface EmbeddedWebAsset {
  bytes: Uint8Array<ArrayBuffer>;
  gzip: boolean;
}

export function unpackWebAssets(archive: Buffer<ArrayBuffer>): Record<string, EmbeddedWebAsset> {
  const assets: Record<string, EmbeddedWebAsset> = Object.create(null);
  const end = archive.indexOf(10);
  if (end < 0) throw new Error("Missing embedded web index");
  const entries: WebAssetEntry[] = JSON.parse(archive.toString("utf8", 0, end));
  let offset = end + 1;
  for (const { path, length, gzip } of entries) {
    if (!Number.isSafeInteger(length) || length < 0 || offset + length > archive.length) {
      throw new Error(`Invalid embedded web asset length for ${path}`);
    }
    assets[path] = { bytes: archive.subarray(offset, offset + length), gzip };
    offset += length;
  }
  if (offset !== archive.length) throw new Error("Unexpected trailing web asset data");
  return assets;
}

const embeddedAssets: Record<string, EmbeddedWebAsset> = embeddedPath
  ? unpackWebAssets(readFileSync(embeddedPath))
  : {};

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".wasm": "application/wasm",
  ".webp": "image/webp",
  ".txt": "text/plain; charset=utf-8",
};

export function contentTypeForPath(filePath: string): string {
  return MIME_TYPES[extname(filePath).toLowerCase()] ?? "application/octet-stream";
}

function defaultDiskWebDir(): string | undefined {
  const candidates = [
    resolve(import.meta.dir, "../dist-web"),
    resolve(process.cwd(), "packages/cli/dist-web"),
  ];
  for (const dir of candidates) {
    if (existsSync(join(dir, "index.html"))) return dir;
  }
  return undefined;
}

export function resolveWebBuildFingerprint(options?: {
  assets?: Record<string, EmbeddedWebAsset>;
  diskDir?: string;
}): string {
  const assetMap = options?.assets ?? embeddedAssets;
  const keys = Object.keys(assetMap).sort();
  if (keys.length > 0) {
    const hash = createHash("sha256");
    for (const key of keys) {
      const asset = assetMap[key];
      if (!asset) continue;
      hash.update(key);
      hash.update(":");
      hash.update(String(asset.bytes.length));
      hash.update(":");
      hash.update(key === "/index.html" ? asset.bytes : asset.bytes.subarray(0, 96));
      hash.update("\n");
    }
    return hash.digest("hex").slice(0, 8);
  }

  const diskDir = options?.diskDir ?? defaultDiskWebDir();
  if (!diskDir) return "";
  const indexPath = join(diskDir, "index.html");
  if (!existsSync(indexPath)) return "";

  const hash = createHash("sha256");
  hash.update(readFileSync(indexPath));
  const assetsDir = join(diskDir, "assets");
  if (existsSync(assetsDir)) {
    for (const entry of readdirSync(assetsDir).sort()) {
      hash.update(entry);
      hash.update("\n");
    }
  }
  return hash.digest("hex").slice(0, 8);
}

function responseHeadersForPath(
  pathname: string,
  contentType: string,
  gzipEncoded = false,
): Record<string, string> {
  const headers: Record<string, string> = { "content-type": contentType };
  if (pathname.startsWith("/assets/")) {
    headers["cache-control"] = "public, max-age=31536000, immutable";
  } else if (contentType.startsWith("text/html")) {
    headers["cache-control"] = "no-cache";
  }
  if (gzipEncoded) {
    headers["content-encoding"] = "gzip";
    headers.vary = "Accept-Encoding";
  }
  return headers;
}

function acceptsGzipEncoding(req: Request): boolean {
  const accept = req.headers.get("accept-encoding");
  return accept ? /\bgzip\b/i.test(accept) : false;
}

export function createStaticWebHandler(options?: {
  assets?: Record<string, EmbeddedWebAsset>;
  diskDir?: string;
}): (req: Request) => Response | null {
  const assetMap = options?.assets ?? embeddedAssets;
  const hasEmbedded = Object.keys(assetMap).length > 0;
  const plainBufferCache = new Map<string, Uint8Array<ArrayBuffer>>();

  return (req: Request): Response | null => {
    const url = new URL(req.url);
    const pathname = url.pathname === "/" ? "/index.html" : url.pathname;
    if (pathname.startsWith("/api/")) return null;

    if (hasEmbedded) {
      const assetKey = assetMap[pathname]
        ? pathname
        : !pathname.includes(".")
          ? "/index.html"
          : null;
      const exact = assetKey ? assetMap[assetKey] : undefined;
      if (!assetKey || !exact) return null;

      const rawBytes = exact.bytes;
      const contentType = contentTypeForPath(assetKey);

      if (exact.gzip) {
        if (acceptsGzipEncoding(req)) {
          return new Response(rawBytes, {
            status: 200,
            headers: responseHeadersForPath(pathname, contentType, true),
          });
        }
        let plain = plainBufferCache.get(assetKey);
        if (!plain) {
          plain = new Uint8Array(Bun.gunzipSync(rawBytes));
          plainBufferCache.set(assetKey, plain);
        }
        return new Response(plain, {
          status: 200,
          headers: responseHeadersForPath(pathname, contentType, false),
        });
      }

      return new Response(rawBytes, {
        status: 200,
        headers: responseHeadersForPath(pathname, contentType, false),
      });
    }

    const diskDir = options?.diskDir ?? defaultDiskWebDir();
    if (!diskDir) return null;

    const cleanRel = normalize(pathname)
      .replace(/^(\.\.(\/|\\|$))+/, "")
      .replace(/^\/+/, "");
    const candidate = resolve(diskDir, cleanRel);
    const withinDiskDir = candidate === diskDir || candidate.startsWith(`${diskDir}${sep}`);
    const targetFile =
      withinDiskDir && existsSync(candidate) && statSync(candidate).isFile()
        ? candidate
        : !pathname.includes(".")
          ? join(diskDir, "index.html")
          : null;

    if (!targetFile || !existsSync(targetFile)) return null;
    return new Response(readFileSync(targetFile), {
      status: 200,
      headers: responseHeadersForPath(pathname, contentTypeForPath(targetFile), false),
    });
  };
}
