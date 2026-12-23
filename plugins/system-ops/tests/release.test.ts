import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
  const install = createGitHubSelfUpdateInstaller({
    platform: "win32",
    arch: "arm64",
    executablePath: () => exe,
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
    archive = await new Bun.Archive({ "agentx.exe": "updated" }, { format: "zip" }).bytes();
    digest = `sha256:${checksum()}`;
    expect(await install(options)).toMatchObject({ updated: true, version: targetVersion });
    expect(new Set(downloads)).toEqual(new Set(["arm64", "checksums"]));
    expect(readFileSync(exe, "utf8")).toBe("updated");
    expect(readFileSync(`${exe}.old`, "utf8")).toBe("previous");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
