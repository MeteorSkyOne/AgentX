import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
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

const { RELEASE_TAG: tag, RELEASE_VERSION: version, RELEASE_TARGET: target } = process.env;
assert(tag && version && target, "Set RELEASE_TAG, RELEASE_VERSION and RELEASE_TARGET");
const channel = tag === "dev" ? "dev" : "release";
const name = executableBinaryName();
const asset = `agentx-${target}.${process.platform === "win32" ? "zip" : "tar.gz"}`;
assert(resolvePlatformAssetNames().includes(asset), `Wrong runner for ${target}`);
const archive = Bun.file(resolve("dist/release", asset));
const hash = new Bun.CryptoHasher("sha256").update(await archive.arrayBuffer()).digest("hex");
const temp = mkdtempSync(join(tmpdir(), "agentx-release-"));
const binary = join(temp, name);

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

async function startServer() {
  const setupToken = crypto.randomUUID();
  const server = Bun.spawn(
    [binary, "start", "--port", "0", "--host", "127.0.0.1", "--data-dir", join(temp, "data")],
    {
      cwd: temp,
      env: { ...process.env, AGENTX_ADMIN_TOKEN: setupToken },
      stdout: "pipe",
      stderr: "inherit",
    },
  );
  const timeout = setTimeout(() => server.kill(), 90_000);
  try {
    let output = "";
    const reader = server.stdout.getReader();
    const decoder = new TextDecoder();
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      output += decoder.decode(value, { stream: true });
      const url = output.match(/listening on (http:\/\/127\.0\.0\.1:\d+)\s/)?.[1];
      if (!url) continue;
      const health = await fetch(`${url}/healthz`).then((res) => res.json());
      assert.equal(health.version, version);
      assert(health.buildVersion.startsWith(`${version}-`));
      const page = await fetch(url);
      assert(page.ok && (await page.text()).includes('<script type="module"'));
      const setup = await fetch(`${url}/api/core/auth/setup`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          username: "admin",
          displayName: "Admin",
          password: crypto.randomUUID(),
          orgName: "Smoke",
          setupToken,
        }),
      });
      assert(setup.ok, `Setup failed (${setup.status})`);
      const { token, org } = await setup.json();
      const info = await fetch(`${url}/api/plugins/system-ops/orgs/${org.id}/self-update`, {
        headers: { Authorization: `Bearer ${token}` },
      }).then((res) => res.json());
      assert.equal(info.status.currentVersion, version);
      assert.equal(info.settings.channel, channel);
      assert.equal(info.settings.autoEnabled, false);
      return;
    }
    throw new Error(`AgentX exited before listening on loopback (exit ${await server.exited})`);
  } finally {
    clearTimeout(timeout);
    server.kill();
    await server.exited;
  }
}

try {
  copyFileSync(resolve("dist/targets", target, name), binary);
  const signal = AbortSignal.timeout(120_000);
  const installer = createGitHubSelfUpdateInstaller({ fetchImpl, executablePath: () => binary });
  const installed = await installer({
    signal,
    channel,
    targetVersion: channel === "dev" ? version : tag,
  });
  assert(installed.updated && existsSync(`${binary}.old`));
  const cli = Bun.spawnSync([binary, "--version"], { cwd: temp });
  assert.equal(cli.exitCode, 0, cli.stderr.toString());
  assert.equal(cli.stdout.toString().trim(), `agentx ${version}`);
  await startServer();
  const manager = new SelfUpdateManager({
    currentVersion: version,
    fetchImpl,
    lifecycleSignal: signal,
    now: Date.now,
  });
  const { status } = await manager.check(SelfUpdateSettingsSchema.parse({ channel }));
  assert.equal(status.state, "up_to_date", status.lastError);
  console.log(`${target}: installed and booted ${version}, ${channel} channel up to date`);
} finally {
  rmSync(temp, { recursive: true, force: true });
}
