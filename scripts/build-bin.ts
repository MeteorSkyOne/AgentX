import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { extname, join, relative, resolve } from "node:path";

const ROOT = process.cwd();
const WEB_DIST_DIR = resolve(ROOT, "packages/cli/dist-web");
const EMBEDDED_JSON_PATH = resolve(ROOT, "packages/cli/src/embedded-web.json");
const OUT_BIN = resolve(ROOT, "dist/agentx");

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

interface EmbeddedWebAssetPayload {
  contentType: string;
  base64: string;
  gzip?: boolean;
}

function collectFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      results.push(...collectFiles(full));
    } else {
      results.push(full);
    }
  }
  return results;
}

function buildEmbeddedMap(): Record<string, EmbeddedWebAssetPayload> {
  if (!existsSync(join(WEB_DIST_DIR, "index.html"))) {
    throw new Error(`Built web dist not found at ${WEB_DIST_DIR}. Run bun run build:web first.`);
  }
  const map: Record<string, EmbeddedWebAssetPayload> = {};
  for (const file of collectFiles(WEB_DIST_DIR)) {
    const rel = `/${relative(WEB_DIST_DIR, file).replaceAll("\\", "/")}`;
    const contentType = MIME_TYPES[extname(file).toLowerCase()] ?? "application/octet-stream";
    const raw = readFileSync(file);
    const gz = Bun.gzipSync(raw, { level: 9 });
    if (gz.length < raw.length) {
      map[rel] = {
        contentType,
        base64: Buffer.from(gz).toString("base64"),
        gzip: true,
      };
    } else {
      map[rel] = {
        contentType,
        base64: raw.toString("base64"),
      };
    }
  }
  return map;
}

const skipWebBuild =
  process.env.SKIP_WEB_BUILD === "1" || process.argv.slice(2).includes("--skip-web");

const originalStub = existsSync(EMBEDDED_JSON_PATH)
  ? readFileSync(EMBEDDED_JSON_PATH, "utf8")
  : "{}\n";

try {
  // 1. Build assembled Vite web bundle (unless SKIP_WEB_BUILD=1 / --skip-web)
  if (!skipWebBuild) {
    const webProc = Bun.spawnSync(["bun", "run", "--cwd", "packages/cli", "build:web"], {
      cwd: ROOT,
      stdout: "inherit",
      stderr: "inherit",
    });
    if (webProc.exitCode !== 0) {
      process.exit(webProc.exitCode ?? 1);
    }
  }

  // 2. Embed built SPA assets (gzipped when smaller) into embedded-web.json for compilation
  const map = buildEmbeddedMap();
  writeFileSync(EMBEDDED_JSON_PATH, JSON.stringify(map));

  // 3. Compile single binary into dist/ (on project filesystem, never /tmp tmpfs)
  mkdirSync(resolve(ROOT, "dist"), { recursive: true });
  const binProc = Bun.spawnSync(
    [
      "bun",
      "build",
      "--compile",
      "--minify-whitespace",
      "packages/cli/src/index.ts",
      "--outfile",
      OUT_BIN,
    ],
    {
      cwd: ROOT,
      stdout: "inherit",
      stderr: "inherit",
    },
  );
  if (binProc.exitCode !== 0) {
    process.exit(binProc.exitCode ?? 1);
  }

  console.log(`Compiled ${OUT_BIN} with ${Object.keys(map).length} embedded web asset(s).`);
} finally {
  // Restore clean stub so git working tree stays spotless
  writeFileSync(EMBEDDED_JSON_PATH, originalStub);
}
