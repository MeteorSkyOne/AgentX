import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SelfUpdateSettingsSchema } from "../schema.ts";
import { SelfUpdateManager } from "../src/server/self-update.ts";
import {
  createGitHubSelfUpdateInstaller,
  releaseVersion,
} from "../src/server/self-update-installer.ts";

test("stable and dev checks reject missing or cross-channel metadata", () => {
  expect(() => releaseVersion({ draft: true, tag_name: "v2.0.0" }, "release")).toThrow("published");
  expect(() => releaseVersion({ tag_name: "v3.0.0", prerelease: true }, "release")).toThrow(
    "stable",
  );
  expect(() => releaseVersion({ tag_name: "v3.0.0" }, "dev")).toThrow("dev");
  expect(() => releaseVersion({ tag_name: "dev" }, "dev")).toThrow("version");
  expect(releaseVersion({ tag_name: "dev", target_commitish: "0".repeat(40) }, "dev")).toBe(
    "dev+000000000000",
  );
});

test("dev install pins version and digest, extracts only the expected Windows ARM64 executable", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "agentx-zip-test-"));
  const exe = join(tmp, "agentx.exe");
  const name = "agentx-windows-arm64.zip";
  const targetVersion = "2.0.1-dev.10+g0123456789ab";
  const options = { targetVersion, channel: "dev" as const, signal: new AbortController().signal };
  let title = "2.0.1-dev.11+gba9876543210";
  let archive = await new Bun.Archive({ "other.exe": "wrong" }, { format: "zip" }).bytes();
  let digest = "sha256:wrong";
  const checksum = () => createHash("sha256").update(archive).digest("hex");
  const downloads: string[] = [];
  let restarts = 0;
  const install = createGitHubSelfUpdateInstaller({
    platform: "win32",
    arch: "arm64",
    executablePath: () => exe,
    onUpdated() {
      restarts++;
      return true;
    },
    fetchImpl: async (url) => {
      if (String(url).endsWith("/releases/tags/dev"))
        return Response.json({
          tag_name: "dev",
          prerelease: true,
          name: title,
          assets: [
            { name: "agentx-windows-amd64.zip", browser_download_url: "x64" },
            { name, browser_download_url: "arm64", digest },
            { name: "SHA256SUMS", browser_download_url: "checksums" },
          ],
        });
      downloads.push(String(url));
      if (url === "checksums") return new Response(`${checksum()}  ${name}\n`);
      return new Response(archive);
    },
  });
  try {
    writeFileSync(exe, "previous");
    await expect(install(options)).rejects.toThrow("Release changed");
    expect(downloads).toEqual([]);
    title = targetVersion;
    await expect(install(options)).rejects.toThrow("Checksum mismatch");
    digest = `sha256:${checksum()}`;
    await expect(install(options)).rejects.toThrow("does not contain agentx.exe");
    expect(readFileSync(exe, "utf8")).toBe("previous");
    expect(restarts).toBe(0);
    archive = await new Bun.Archive({ "agentx.exe": "updated" }, { format: "zip" }).bytes();
    digest = `sha256:${checksum()}`;
    expect(await install(options)).toMatchObject({
      updated: true,
      version: targetVersion,
      restarting: true,
      message: `Installed ${targetVersion}. AgentX is restarting automatically.`,
    });
    expect(restarts).toBe(1);
    expect(new Set(downloads)).toEqual(new Set(["arm64", "checksums"]));
    expect(readFileSync(exe, "utf8")).toBe("updated");
    expect(readFileSync(`${exe}.old`, "utf8")).toBe("previous");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("a repeated update while shutting down preserves the backup and does not request another restart", async () => {
  let installs = 0;
  let checks = 0;
  const settings = SelfUpdateSettingsSchema.parse({});
  const manager = new SelfUpdateManager({
    currentVersion: "2.0.0",
    lifecycleSignal: new AbortController().signal,
    now: Date.now,
    fetchImpl: async () => {
      checks++;
      return Response.json({ tag_name: "v2.0.1" });
    },
    installer: async () => {
      installs++;
      return { updated: true, restarting: true };
    },
  });
  const first = await manager.run(settings);
  expect(first.status).toMatchObject({
    state: "updated",
    restartRequired: false,
    message: "AgentX is restarting automatically.",
  });
  expect(await manager.check(settings)).toEqual(first);
  expect(await manager.run(settings)).toEqual(first);
  expect([installs, checks]).toEqual([1, 1]);
});

test("an installer that finds the target already installed does not queue a restart", async () => {
  const manager = new SelfUpdateManager({
    currentVersion: "2.0.0",
    lifecycleSignal: new AbortController().signal,
    now: Date.now,
    fetchImpl: async () => Response.json({ tag_name: "v2.0.1" }),
    installer: async () => ({ updated: false }),
  });
  const { status } = await manager.run(SelfUpdateSettingsSchema.parse({}));
  expect(status).toMatchObject({
    state: "up_to_date",
    restartRequired: false,
    message: "AgentX is already up to date",
    lastUpdatedAt: null,
  });
});
