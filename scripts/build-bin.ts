import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import type { WebAssetEntry } from "../packages/cli/src/web-assets.ts";

const ROOT = resolve(import.meta.dir, "..");
const WEB_DIST_DIR = resolve(ROOT, "packages/cli/dist-web");
const OUT_BIN = resolve(ROOT, "dist/agentx");

export function packWebAssets(dir: string): Buffer<ArrayBuffer> {
  if (!existsSync(join(dir, "index.html"))) {
    throw new Error(`Built web dist not found at ${dir}. Run bun run build:web first.`);
  }
  const entries: WebAssetEntry[] = [];
  const chunks: Uint8Array[] = [];
  for (const file of readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (!file.isFile()) continue;
    const path = join(file.parentPath, file.name);
    const raw = readFileSync(path);
    const gz = Bun.gzipSync(raw, { level: 9 });
    const gzip = gz.length < raw.length;
    const bytes = gzip ? gz : raw;
    entries.push({
      path: `/${relative(dir, path).replaceAll("\\", "/")}`,
      length: bytes.length,
      gzip,
    });
    chunks.push(bytes);
  }
  // One JSON line describes the consecutive byte ranges in the same order.
  return Buffer.concat([Buffer.from(`${JSON.stringify(entries)}\n`), ...chunks]);
}

export async function compileWithWebAssets(
  entrypoint: string,
  webDir: string,
  outfile: string,
): Promise<void> {
  const contents = packWebAssets(webDir);
  mkdirSync(dirname(outfile), { recursive: true });
  await Bun.build({
    entrypoints: [entrypoint],
    target: "bun",
    compile: { outfile },
    minify: { whitespace: true },
    plugins: [
      {
        name: "agentx-embedded-web",
        setup(build) {
          // Plain JS bundles import an empty path. Only standalone builds get a Bun file
          // whose default export points at the compressed bytes inside the executable.
          build.onLoad({ filter: /[/\\]embedded-web\.json$/ }, () => ({
            contents,
            loader: "file",
          }));
        },
      },
    ],
  });
  console.log(`Compiled ${outfile} with ${contents.length} bytes of embedded web assets.`);
}

if (import.meta.main) {
  if (process.env.SKIP_WEB_BUILD !== "1" && !process.argv.includes("--skip-web")) {
    await Bun.$`bun run --cwd packages/cli build:web`.cwd(ROOT);
  }
  await compileWithWebAssets(resolve(ROOT, "packages/cli/src/index.ts"), WEB_DIST_DIR, OUT_BIN);
}
