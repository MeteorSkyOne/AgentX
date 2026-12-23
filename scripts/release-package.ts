import { chmodSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { compileWithWebAssets } from "./build-bin.ts";

const root = resolve(import.meta.dir, "..");
export const targets = {
  "linux-amd64": "bun-linux-x64",
  "linux-arm64": "bun-linux-arm64",
  "darwin-amd64": "bun-darwin-x64",
  "darwin-arm64": "bun-darwin-arm64",
  "windows-amd64": "bun-windows-x64",
  "windows-arm64": "bun-windows-arm64",
} as const satisfies Record<string, Bun.Build.CompileTarget>;

async function packageRelease(platform: string, version: string) {
  if (!Object.hasOwn(targets, platform) || !version) {
    throw new Error("Usage: bun run scripts/release-package.ts <platform> <version>");
  }
  const windows = platform.startsWith("windows-");
  const name = windows ? "agentx.exe" : "agentx";
  const output = join(root, "dist", "release");
  const binary = join(root, "dist", "targets", platform, name);
  const archive = join(output, `agentx-${platform}.${windows ? "zip" : "tar.gz"}`);
  await compileWithWebAssets(
    join(root, "packages/cli/src/index.ts"),
    join(root, "packages/cli/dist-web"),
    binary,
    { version, target: targets[platform as keyof typeof targets] },
  );
  if (!windows) chmodSync(binary, 0o755);
  mkdirSync(output, { recursive: true });
  await Bun.Archive.write(
    archive,
    { [name]: Bun.file(binary) },
    windows ? { format: "zip" } : { compress: "gzip" },
  );
  console.log(`Packaged ${archive}`);
}

if (import.meta.main) {
  await packageRelease(
    Bun.argv[2] ?? process.env.RELEASE_TARGET ?? "",
    Bun.argv[3] ?? process.env.RELEASE_VERSION ?? "",
  );
}
