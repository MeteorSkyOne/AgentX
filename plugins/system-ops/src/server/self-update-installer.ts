import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import type { SelfUpdateChannel } from "../../schema.ts";

export interface GitHubReleaseAsset {
  name: string;
  browser_download_url: string;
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
}) => Promise<{ updated: boolean; version?: string; message?: string }>;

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
  if (actualHash !== expectedHash) {
    throw new Error(`Checksum mismatch for ${assetName}`);
  }
}

function extractArchiveBinary(archivePath: string, extractDir: string, binName: string): string {
  mkdirSync(extractDir, { recursive: true });
  const res = archivePath.endsWith(".zip")
    ? Bun.spawnSync(["unzip", "-oq", archivePath, "-d", extractDir])
    : Bun.spawnSync(["tar", "-xzf", archivePath, "-C", extractDir]);
  if (res.exitCode !== 0) {
    throw new Error(`Failed to extract ${basename(archivePath)}: ${res.stderr.toString()}`);
  }
  const direct = join(extractDir, binName);
  if (existsSync(direct)) return direct;
  throw new Error(`Archive ${basename(archivePath)} does not contain ${binName}`);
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
  onUpdated?: () => Promise<unknown> | unknown;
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
    verifySha256Sums(archiveBytes, checksumText, archiveAsset.name);

    const tempDir = mkdtempSync(join(tmpdir(), "agentx-self-update-"));
    try {
      const archivePath = join(tempDir, archiveAsset.name);
      writeFileSync(archivePath, archiveBytes);
      const binName = executableBinaryName(platform);
      const extractedPath = extractArchiveBinary(archivePath, join(tempDir, "extract"), binName);
      const targetExe = options.executablePath ? options.executablePath() : process.execPath;
      atomicReplaceExecutable(targetExe, extractedPath);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }

    await options.onUpdated?.();
    return {
      updated: true,
      version: targetVersion,
      message: `Installed ${targetVersion}; restart AgentX to apply`,
    };
  };
}
