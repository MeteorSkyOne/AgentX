import { existsSync, readFileSync, statSync } from "node:fs";
import { extname, join, normalize, resolve } from "node:path";
import embeddedJson from "./embedded-web.json";

export interface EmbeddedWebAsset {
  contentType: string;
  base64: string;
}

const embeddedAssets = embeddedJson as Record<string, EmbeddedWebAsset>;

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
  ".woff2": "font/woff2",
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

export function createStaticWebHandler(options?: {
  assets?: Record<string, EmbeddedWebAsset>;
  diskDir?: string;
}): (req: Request) => Response | null {
  const assetMap = options?.assets ?? embeddedAssets;
  const hasEmbedded = Object.keys(assetMap).length > 0;

  return (req: Request): Response | null => {
    const url = new URL(req.url);
    const pathname = url.pathname === "/" ? "/index.html" : url.pathname;
    if (pathname.startsWith("/api/")) return null;

    if (hasEmbedded) {
      const exact =
        assetMap[pathname] ?? (!pathname.includes(".") ? assetMap["/index.html"] : undefined);
      if (!exact) return null;
      return new Response(Buffer.from(exact.base64, "base64"), {
        status: 200,
        headers: { "content-type": exact.contentType },
      });
    }

    const diskDir = options?.diskDir ?? defaultDiskWebDir();
    if (!diskDir) return null;

    const cleanRel = normalize(pathname)
      .replace(/^(\.\.(\/|\\|$))+/, "")
      .replace(/^\/+/, "");
    const candidate = resolve(diskDir, cleanRel);
    const targetFile =
      candidate.startsWith(diskDir) && existsSync(candidate) && statSync(candidate).isFile()
        ? candidate
        : !pathname.includes(".")
          ? join(diskDir, "index.html")
          : null;

    if (!targetFile || !existsSync(targetFile)) return null;
    return new Response(readFileSync(targetFile), {
      status: 200,
      headers: { "content-type": contentTypeForPath(targetFile) },
    });
  };
}
