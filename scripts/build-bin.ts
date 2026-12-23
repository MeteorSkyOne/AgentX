import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import type { WebAssetEntry } from "../packages/cli/src/web-assets.ts";

const ROOT = resolve(import.meta.dir, "..");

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
  release?: { version: string; target: Bun.Build.CompileTarget },
): Promise<void> {
  const contents = packWebAssets(webDir);
  mkdirSync(dirname(outfile), { recursive: true });
  await Bun.build({
    entrypoints: [entrypoint],
    target: "bun",
    compile: release ? { outfile, target: release.target } : { outfile },
    define: release ? { __AGENTX_RELEASE_VERSION__: JSON.stringify(release.version) } : {},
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
  // A verification run must never replace a deployed binary or reuse stale frontend assets.
  const flag = process.argv.indexOf("--test-dir");
  const name = flag < 0 ? "" : (process.argv[flag + 1] ?? "");
  if (flag >= 0 && !/^verify-[\w-]+$/.test(name)) {
    throw new Error("--test-dir requires a verify-* directory name under dist/");
  }
  const out = resolve(ROOT, "dist", name);
  const web = name ? join(out, "dist-web") : resolve(ROOT, "packages/cli/dist-web");
  if (name) {
    await Bun.$`bun run --cwd packages/cli build:web --outDir ${web}`.cwd(ROOT);
  } else if (process.env.SKIP_WEB_BUILD !== "1" && !process.argv.includes("--skip-web")) {
    await Bun.$`bun run --cwd packages/cli build:web`.cwd(ROOT);
  }
  await compileWithWebAssets(resolve(ROOT, "packages/cli/src/index.ts"), web, join(out, "agentx"));
}
