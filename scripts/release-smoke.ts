import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { SelfUpdateSettingsSchema } from "../plugins/system-ops/schema.ts";
import {
  createGitHubSelfUpdateInstaller,
  type FetchImpl,
  SelfUpdateManager,
} from "../plugins/system-ops/src/server/self-update.ts";
import {
  executableBinaryName,
  resolvePlatformAssetNames,
} from "../plugins/system-ops/src/server/self-update-installer.ts";
import { compileWithWebAssets, packWebAssets } from "./build-bin.ts";
import { targets } from "./release-package.ts";

const { RELEASE_TAG: tag, RELEASE_VERSION: version, RELEASE_TARGET: target } = process.env;
assert(tag && version && target, "Set RELEASE_TAG, RELEASE_VERSION and RELEASE_TARGET");
const channel = tag === "dev" ? "dev" : "release";
const name = executableBinaryName();
const asset = `agentx-${target}.${process.platform === "win32" ? "zip" : "tar.gz"}`;
const crossAppleSilicon =
  target === "darwin-arm64" && process.platform === "darwin" && process.arch === "x64";
const arch = crossAppleSilicon ? "arm64" : process.arch;
assert(
  resolvePlatformAssetNames(process.platform, arch).includes(asset),
  `Wrong runner for ${target}`,
);
const archivePath = resolve("dist/release", asset);
const temp = mkdtempSync(resolve("dist/verify-release-"));
const binary = join(temp, name);

// Native jobs boot a distinct old build, then install this archive through the same
// HTTP endpoint as the UI. Keep Bun's compiler output on the project filesystem.
async function verifyRestart(tag: string, version: string, target: keyof typeof targets) {
  await compileWithWebAssets(
    resolve("packages/cli/src/index.ts"),
    resolve("packages/cli/dist-web"),
    binary,
    { version: tag === "dev" ? "0.0.0-dev.0+g000000000000" : "0.0.0-0", target: targets[target] },
  );
  execFileSync(
    process.platform === "win32" ? "python" : "python3",
    ["-B", "scripts/release-restart.py", binary, archivePath, tag, version],
    { stdio: "inherit", timeout: 180_000 },
  );
}

try {
  if (!crossAppleSilicon) {
    await verifyRestart(tag, version, target as keyof typeof targets);
  } else {
    const archive = Bun.file(archivePath);
    const hash = new Bun.CryptoHasher("sha256").update(await archive.arrayBuffer()).digest("hex");
    // Exercise the real installer with the as-yet unpublished archive, without GitHub credentials.
    const fetchImpl: FetchImpl = async (url) => {
      if (url === asset) return new Response(archive);
      if (url === "SHA256SUMS") return new Response(`${hash}  ${asset}\n`);
      const path = new URL(String(url)).pathname;
      const byTag = `/releases/tags/${encodeURIComponent(tag)}`;
      assert(
        path.endsWith(byTag) || (channel === "release" && path.endsWith("/releases/latest")),
        path,
      );
      return Response.json({
        tag_name: tag,
        prerelease: channel === "dev",
        name: version,
        assets: [asset, "SHA256SUMS"].map((name) => ({ name, browser_download_url: name })),
      });
    };

    writeFileSync(binary, "previous", { mode: 0o755 });
    const signal = AbortSignal.timeout(120_000);
    const installer = createGitHubSelfUpdateInstaller({
      fetchImpl,
      arch,
      executablePath: () => binary,
    });
    const installed = await installer({
      signal,
      channel,
      targetVersion: channel === "dev" ? version : tag,
    });
    assert(installed.updated);
    assert.equal(readFileSync(`${binary}.old`, "utf8"), "previous");
    // Intel cannot execute ARM instructions. Validate the actual installed binary and
    // compare its complete embedded asset bundle with the one built by this workflow.
    execFileSync("lipo", [binary, "-verify_arch", "arm64"]);
    execFileSync("codesign", ["--verify", "--strict", "--verbose", binary]);
    const bytes = readFileSync(binary);
    assert(bytes.includes(version), "Missing embedded version");
    assert(bytes.includes(packWebAssets(resolve("packages/cli/dist-web"))), "Embedded UI mismatch");
    console.log("Verified ARM64 architecture, signature, embedded UI and version");
    const manager = new SelfUpdateManager({
      currentVersion: version,
      fetchImpl,
      lifecycleSignal: signal,
      now: Date.now,
    });
    const { status } = await manager.check(SelfUpdateSettingsSchema.parse({ channel }));
    assert.equal(status.state, "up_to_date", status.lastError);
    console.log(`${target}: installed ${version}, ${channel} channel up to date`);
  }
} finally {
  rmSync(temp, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 });
}
