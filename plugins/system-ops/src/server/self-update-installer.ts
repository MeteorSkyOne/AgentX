import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import type { SelfUpdateChannel } from "../../schema.ts";

export interface GitHubReleaseAsset {
  name: string;
  browser_download_url: string;
  digest?: string | null;
}

export interface GitHubReleasePayload {
  tag_name?: string;
  name?: string;
  draft?: boolean;
  prerelease?: boolean;
  target_commitish?: string;
  assets?: GitHubReleaseAsset[];
}

export interface BunFetchExtraInit extends RequestInit {
  proxy?: string;
  tls?: { ca?: string };
}

export type FetchImpl = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export type SelfUpdateInstallerFn = (opts: {
  targetVersion: string;
  channel: SelfUpdateChannel;
  signal: AbortSignal;
  proxyUrl?: string;
  proxyCaFile?: string;
}) => Promise<{ updated: boolean; version?: string; message?: string; restarting?: boolean }>;

export function buildFetchInit(
  signal: AbortSignal,
  options: {
    headers?: Record<string, string>;
    proxyUrl?: string;
    proxyCaFile?: string;
    strictProxyCa?: boolean;
  },
): RequestInit {
  const init: BunFetchExtraInit = {
    signal,
    ...(options.headers ? { headers: options.headers } : {}),
  };
  const proxyUrl = options.proxyUrl?.trim();
  if (proxyUrl) {
    init.proxy = proxyUrl;
  }
  const caFile = options.proxyCaFile?.trim();
  if (caFile) {
    if (existsSync(caFile)) {
      init.tls = { ca: readFileSync(caFile, "utf8") };
    } else if (options.strictProxyCa) {
      throw new Error(`Proxy CA file not found: ${caFile}`);
    }
  }
  return init;
}

export function executableBinaryName(platform: string = process.platform): string {
  return platform === "win32" ? "agentx.exe" : "agentx";
}

export function resolvePlatformAssetNames(
  platform: string = process.platform,
  arch: string = process.arch,
): string[] {
  const osName = platform === "win32" ? "windows" : platform;
  const archName = arch === "x64" ? "amd64" : arch === "arm64" ? "arm64" : arch;
  const base = `agentx-${osName}-${archName}`;
  return [`${base}.tar.gz`, `${base}.zip`];
}

export function verifySha256Sums(
  archiveBytes: Uint8Array,
  checksumText: string,
  assetName: string,
  assetDigest?: string | null,
): void {
  let expectedHash = "";
  for (const rawLine of checksumText.split(/\r?\n/)) {
    const fields = rawLine.trim().split(/\s+/);
    if (fields.length < 2) continue;
    const rawName = (fields[fields.length - 1] ?? "").replace(/^\*/, "");
    if (basename(rawName) === assetName) {
      expectedHash = (fields[0] ?? "").toLowerCase();
      break;
    }
  }
  if (!expectedHash) {
    throw new Error(`Checksum for ${assetName} not found in SHA256SUMS`);
  }
  const actualHash = createHash("sha256").update(archiveBytes).digest("hex").toLowerCase();
  // The moving dev URL may point to a newer upload than the metadata we just checked.
  if (actualHash !== expectedHash || (assetDigest && assetDigest !== `sha256:${actualHash}`)) {
    throw new Error(`Checksum mismatch for ${assetName}`);
  }
}

// The title identifies each build behind the moving dev tag.
export function releaseVersion(release: GitHubReleasePayload, channel: SelfUpdateChannel): string {
  const tag = release.tag_name?.trim();
  if (release.draft || !tag) throw new Error("Missing published release");
  if (channel === "release") {
    if (release.prerelease || tag === "dev") throw new Error("Expected a stable release");
    return tag;
  }
  if (tag !== "dev") throw new Error("Expected the dev release");
  const name = release.name?.trim() ?? "";
  if (/^v?\d+\.\d+/i.test(name)) return name;
  const commit = release.target_commitish?.trim();
  if (commit) return `dev+${commit.slice(0, 12)}`;
  throw new Error("Missing dev build version");
}

export function atomicReplaceExecutable(currentPath: string, extractedBinaryPath: string): void {
  const targetDir = dirname(currentPath);
  const binBase = basename(currentPath);
  const staged = join(targetDir, `.${binBase}.new`);
  const backup = `${currentPath}.old`;

  let mode = 0o755;
  const currentExists = existsSync(currentPath);
  if (currentExists) {
    mode = (statSync(currentPath).mode & 0o777) | 0o700;
  }

  rmSync(staged, { force: true });
  try {
    copyFileSync(extractedBinaryPath, staged);
    chmodSync(staged, mode);
    rmSync(backup, { force: true });
    if (currentExists) {
      renameSync(currentPath, backup);
    }
    try {
      renameSync(staged, currentPath);
    } catch (err) {
      if (currentExists && existsSync(backup)) {
        try {
          renameSync(backup, currentPath);
        } catch {
          // ignore restore failure
        }
      }
      throw err;
    }
  } finally {
    rmSync(staged, { force: true });
  }
}

export function createGitHubSelfUpdateInstaller(options: {
  fetchImpl?: FetchImpl;
  strictProxyCa?: boolean;
  repo?: string;
  executablePath?: () => string;
  onUpdated?: () => boolean | Promise<boolean> | void | Promise<void>;
  platform?: string;
  arch?: string;
}): SelfUpdateInstallerFn {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
  const repo = (options.repo ?? "MeteorSkyOne/AgentX").replace(/^\/+|\/+$/g, "");
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;

  return async ({ targetVersion, channel, signal, proxyUrl, proxyCaFile }) => {
    const releaseUrl =
      channel === "dev"
        ? `https://api.github.com/repos/${repo}/releases/tags/dev`
        : `https://api.github.com/repos/${repo}/releases/tags/${encodeURIComponent(targetVersion)}`;

    const releaseRes = await fetchImpl(
      releaseUrl,
      buildFetchInit(signal, {
        headers: {
          Accept: "application/vnd.github+json",
          "User-Agent": "AgentX/self-update",
        },
        proxyUrl,
        proxyCaFile,
        strictProxyCa: options.strictProxyCa,
      }),
    );
    if (!releaseRes.ok) {
      throw new Error(`Failed to fetch release metadata (HTTP ${releaseRes.status})`);
    }
    const release = (await releaseRes.json()) as GitHubReleasePayload;
    if (releaseVersion(release, channel) !== targetVersion) {
      throw new Error("Release changed while updating. Check for updates again.");
    }
    const assets = release.assets ?? [];
    const wantedNames = resolvePlatformAssetNames(platform, arch);
    const archiveAsset = assets.find((a) => wantedNames.includes(a.name));
    const checksumAsset = assets.find((a) => a.name === "SHA256SUMS");
    if (!archiveAsset) {
      throw new Error(
        `Release ${release.tag_name ?? targetVersion} has no asset for ${platform}/${arch}`,
      );
    }
    if (!checksumAsset) {
      throw new Error(`Release ${release.tag_name ?? targetVersion} has no SHA256SUMS asset`);
    }

    const [archiveResp, checksumResp] = await Promise.all([
      fetchImpl(
        archiveAsset.browser_download_url,
        buildFetchInit(signal, {
          headers: { "User-Agent": "AgentX/self-update" },
          proxyUrl,
          proxyCaFile,
          strictProxyCa: options.strictProxyCa,
        }),
      ),
      fetchImpl(
        checksumAsset.browser_download_url,
        buildFetchInit(signal, {
          headers: { "User-Agent": "AgentX/self-update" },
          proxyUrl,
          proxyCaFile,
          strictProxyCa: options.strictProxyCa,
        }),
      ),
    ]);
    if (!archiveResp.ok) {
      throw new Error(`Download ${archiveAsset.name} failed (HTTP ${archiveResp.status})`);
    }
    if (!checksumResp.ok) {
      throw new Error(`Download SHA256SUMS failed (HTTP ${checksumResp.status})`);
    }

    const archiveBytes = new Uint8Array(await archiveResp.arrayBuffer());
    const checksumText = await checksumResp.text();
    verifySha256Sums(archiveBytes, checksumText, archiveAsset.name, archiveAsset.digest);

    const tempDir = mkdtempSync(join(tmpdir(), "agentx-self-update-"));
    try {
      // Only materialize the expected root file. Windows installations need no external unzip.
      const binName = executableBinaryName(platform);
      const entries = await new Bun.Archive(archiveBytes).files(binName);
      const binary = entries.get(binName);
      if (!binary?.size)
        throw new Error(`Archive ${archiveAsset.name} does not contain ${binName}`);
      const extractedPath = join(tempDir, binName);
      await Bun.write(extractedPath, binary);
      signal.throwIfAborted();
      const targetExe = options.executablePath ? options.executablePath() : process.execPath;
      atomicReplaceExecutable(targetExe, extractedPath);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }

    const restarting = (await options.onUpdated?.()) === true;
    return {
      updated: true,
      version: targetVersion,
      restarting,
      message: restarting
        ? `Installed ${targetVersion}. AgentX is restarting automatically.`
        : `Installed ${targetVersion}. Restart AgentX to apply.`,
    };
  };
}
