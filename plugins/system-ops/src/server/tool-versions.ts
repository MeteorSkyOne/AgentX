import { existsSync } from "node:fs";
import type { OrchestratorServiceContract, RuntimeRegistryContract } from "@agentx/plugin-sdk";
import type { ToolName, ToolUpdatesState } from "../../schema.ts";
import type { ExecCommandFn } from "./exec.ts";
import type { FetchImpl } from "./self-update-installer.ts";

const DEFAULT_AGY_MANIFEST_BASE_URL =
  "https://antigravity-cli-auto-updater-974169037036.us-central1.run.app";
const NPM_REGISTRY_BASE_URL = "https://registry.npmjs.org";

const NPM_PACKAGE_BY_TOOL: Partial<Record<ToolName, string>> = {
  claude: "@anthropic-ai/claude-code",
  codex: "@openai/codex",
  pi: "@earendil-works/pi-coding-agent",
};

const VERSION_RE = /\bv?(\d+\.\d+(?:\.\d+)?(?:-[A-Za-z0-9.-]+)?(?:\+[A-Za-z0-9.-]+)?)\b/;

export function extractVersion(raw: string): string | undefined {
  const match = raw.match(VERSION_RE);
  return match?.[1];
}

interface ParsedSemver {
  core: number[];
  prerelease: string[];
}

function parseSemver(raw: string): ParsedSemver | null {
  const cleaned = raw.trim().replace(/^v/i, "").split("+")[0] ?? "";
  if (!cleaned) return null;
  const dashIdx = cleaned.indexOf("-");
  const corePart = dashIdx >= 0 ? cleaned.slice(0, dashIdx) : cleaned;
  const prePart = dashIdx >= 0 ? cleaned.slice(dashIdx + 1) : "";
  const coreSegments = corePart.split(".");
  if (coreSegments.length < 2 || coreSegments.some((s) => !/^\d+$/.test(s))) {
    return null;
  }
  const core = coreSegments.map((s) => Number.parseInt(s, 10));
  while (core.length < 3) core.push(0);
  const prerelease = prePart ? prePart.split(".") : [];
  return { core, prerelease };
}

/**
 * Compares two semantic versions: returns > 0 if `a > b`, < 0 if `a < b`, 0 if equal.
 * Returns `null` if either version cannot be parsed as numeric semver.
 */
export function compareSemver(a: string, b: string): number | null {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return null;
  const maxCore = Math.max(pa.core.length, pb.core.length);
  for (let i = 0; i < maxCore; i++) {
    const da = pa.core[i] ?? 0;
    const db = pb.core[i] ?? 0;
    if (da !== db) return da - db;
  }
  const aPre = pa.prerelease;
  const bPre = pb.prerelease;
  if (aPre.length === 0 && bPre.length === 0) return 0;
  if (aPre.length === 0) return 1;
  if (bPre.length === 0) return -1;
  const maxPre = Math.max(aPre.length, bPre.length);
  for (let i = 0; i < maxPre; i++) {
    const sa = aPre[i];
    const sb = bPre[i];
    if (sa === undefined) return -1;
    if (sb === undefined) return 1;
    if (sa === sb) continue;
    const aNum = /^\d+$/.test(sa);
    const bNum = /^\d+$/.test(sb);
    if (aNum && bNum) return Number.parseInt(sa, 10) - Number.parseInt(sb, 10);
    if (aNum !== bNum) return aNum ? -1 : 1;
    return sa < sb ? -1 : 1;
  }
  return 0;
}

/**
 * Returns true strictly when `latest` is newer than `current`.
 * Never returns true when `current` equals or exceeds `latest`.
 */
export function isNewerVersion(current: string, latest: string): boolean {
  const cur = current.trim().replace(/^v/i, "");
  const lat = latest.trim().replace(/^v/i, "");
  if (!cur || !lat || cur === lat) return false;
  const cmp = compareSemver(lat, cur);
  if (cmp !== null) return cmp > 0;
  return cur !== lat;
}

function isMuslLinux(): boolean {
  return existsSync("/lib/libc.musl-x86_64.so.1") || existsSync("/lib/libc.musl-aarch64.so.1");
}

export function agyManifestPlatform(
  platform: string = process.platform,
  arch: string = process.arch,
  muslCheck: () => boolean = isMuslLinux,
): string | null {
  const goArch = arch === "x64" ? "amd64" : arch === "arm64" ? "arm64" : null;
  if (!goArch) return null;
  if (platform === "darwin") return `darwin_${goArch}`;
  if (platform === "win32") return `windows_${goArch}`;
  if (platform === "android") return goArch === "arm64" ? "android_arm64" : null;
  if (platform === "linux") {
    return muslCheck() ? `linux_${goArch}_musl` : `linux_${goArch}`;
  }
  return null;
}

export interface LatestVersionResult {
  version?: string;
  error?: string;
}

export async function fetchLatestToolVersion(
  tool: ToolName,
  fetchImpl: FetchImpl,
  signal: AbortSignal,
): Promise<LatestVersionResult> {
  let url: string;
  if (tool === "agy") {
    const plat = agyManifestPlatform();
    if (!plat) {
      return { error: `Unsupported Antigravity platform (${process.platform}/${process.arch})` };
    }
    url = `${DEFAULT_AGY_MANIFEST_BASE_URL}/manifests/${plat}.json`;
  } else {
    const pkg = NPM_PACKAGE_BY_TOOL[tool];
    if (!pkg) return { error: `No package registry configured for ${tool}` };
    url = `${NPM_REGISTRY_BASE_URL}/${encodeURIComponent(pkg)}/latest`;
  }

  try {
    const res = await fetchImpl(url, {
      signal,
      headers: {
        Accept: "application/json",
        "User-Agent": "AgentX/tool-update",
      },
    });
    if (!res.ok) {
      return { error: `Registry returned HTTP ${res.status}` };
    }
    const body = (await res.json()) as { version?: unknown };
    const rawVersion = typeof body.version === "string" ? body.version : "";
    const parsed = extractVersion(rawVersion);
    if (!parsed) {
      return { error: "Latest version missing in registry response" };
    }
    return { version: parsed };
  } catch (err) {
    return { error: err instanceof Error ? err.message : "Failed to fetch latest version" };
  }
}

export async function fetchLatestToolVersionWithFallback(
  tool: ToolName,
  fetchImpl: FetchImpl,
  execCommand: ExecCommandFn,
  signal: AbortSignal,
): Promise<LatestVersionResult> {
  const primary = await fetchLatestToolVersion(tool, fetchImpl, signal);
  if (primary.version) return primary;

  const pkg = NPM_PACKAGE_BY_TOOL[tool];
  if (!pkg) return primary;

  try {
    const res = await execCommand("npm", ["view", pkg, "version"], {
      signal,
      timeoutMs: 10_000,
    });
    if (!res.notFound && res.exitCode === 0) {
      const parsed = extractVersion(`${res.stdout}\n${res.stderr}`);
      if (parsed) return { version: parsed };
    }
  } catch {
    // Fall through to return original registry error
  }
  return primary;
}

export async function performSingleToolUpdate(params: {
  tool: ToolName;
  cmd: string;
  checked: Partial<ToolUpdatesState>;
  execCommand: ExecCommandFn;
  orchestrator?: OrchestratorServiceContract;
  runtimes?: RuntimeRegistryContract;
  checkSignal: AbortSignal;
  updateSignal: AbortSignal;
  updateTimeoutMs: number;
  updatedAt: string;
}): Promise<Partial<ToolUpdatesState>> {
  const {
    tool,
    cmd,
    checked,
    execCommand,
    orchestrator,
    runtimes,
    checkSignal,
    updateSignal,
    updateTimeoutMs,
    updatedAt,
  } = params;
  const beforeVer = checked.currentVersion;
  const latestVer = checked.latestVersion;
  const res = await execCommand(cmd, ["update"], {
    signal: updateSignal,
    timeoutMs: updateTimeoutMs,
  });
  if (res.notFound || res.exitCode !== 0) {
    return {
      ...checked,
      state: res.notFound ? "unavailable" : "error",
      lastError: res.error || res.stderr.trim() || `Update failed (${res.exitCode})`,
      runtimeResetPending: false,
    };
  }

  const verifyRes = await execCommand(cmd, ["--version"], {
    signal: checkSignal,
    timeoutMs: 10_000,
  });
  const verifiedVer =
    verifyRes.exitCode === 0
      ? extractVersion(`${verifyRes.stdout}\n${verifyRes.stderr}`)
      : undefined;
  const afterVer = verifiedVer ?? extractVersion(`${res.stdout}\n${res.stderr}`) ?? beforeVer;
  const didUpdate =
    Boolean(afterVer && beforeVer && isNewerVersion(beforeVer, afterVer)) ||
    Boolean(afterVer && beforeVer && afterVer !== beforeVer);
  const stillOutdated = Boolean(afterVer && latestVer && isNewerVersion(afterVer, latestVer));

  let runtimeResetPending = didUpdate;
  if (didUpdate && runtimes?.resetIdle) {
    const activeRuns = orchestrator?.getActiveRunCount?.() ?? 0;
    if (activeRuns === 0) {
      try {
        await runtimes.resetIdle(tool);
        runtimeResetPending = false;
      } catch {
        runtimeResetPending = true;
      }
    }
  }

  return {
    ...checked,
    currentVersion: afterVer,
    latestVersion: latestVer,
    updateAvailable: stillOutdated,
    state: didUpdate ? "updated" : stillOutdated ? "update_available" : "up_to_date",
    message: didUpdate
      ? `Updated to ${afterVer}`
      : stillOutdated
        ? `Update finished but ${cmd} is still ${afterVer} (latest ${latestVer})`
        : "Already up to date",
    ...(didUpdate ? { lastUpdatedAt: updatedAt } : {}),
    lastCheckedAt: updatedAt,
    lastError: undefined,
    runtimeResetPending,
  };
}
