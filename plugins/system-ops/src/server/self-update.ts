import type { SelfUpdateOverview, SelfUpdateSettings, SelfUpdateState } from "../../schema.ts";
import { combineAbortSignals } from "./exec.ts";
import {
  buildFetchInit,
  type FetchImpl,
  type GitHubReleasePayload,
  type SelfUpdateInstallerFn,
} from "./self-update-installer.ts";
import { isNewerVersion } from "./tool-versions.ts";

export {
  atomicReplaceExecutable,
  createGitHubSelfUpdateInstaller,
  type FetchImpl,
  type SelfUpdateInstallerFn,
  verifySha256Sums,
} from "./self-update-installer.ts";

const DEFAULT_FETCH_TIMEOUT_MS = 15_000;
const DEFAULT_GITHUB_REPO = "MeteorSkyOne/AgentX";

function looksLikeSemverTag(v: string): boolean {
  const clean = v.trim().replace(/^v/i, "");
  return /^\d+\.\d+/.test(clean);
}

function selectReleaseForChannel(
  payload: GitHubReleasePayload | GitHubReleasePayload[],
  channel: SelfUpdateSettings["channel"],
): GitHubReleasePayload | undefined {
  if (!Array.isArray(payload)) {
    return payload;
  }
  if (channel === "dev") {
    return payload.find((r) => !r.draft && r.tag_name === "dev");
  }
  return payload.find((r) => !r.draft && !r.prerelease && Boolean(r.tag_name));
}

function resolveReleaseVersion(
  release: GitHubReleasePayload | undefined,
  channel: SelfUpdateSettings["channel"],
): string {
  if (!release) return "";
  if (channel === "dev" && release.tag_name === "dev") {
    const name = release.name?.trim() ?? "";
    if (looksLikeSemverTag(name)) return name;
    const commit = release.target_commitish?.trim() ?? "";
    if (commit) return `dev+${commit.slice(0, 12)}`;
    return "dev";
  }
  return release.tag_name?.trim() ?? "";
}

export class SelfUpdateManager {
  private readonly currentVersion: string;
  private readonly lifecycleSignal: AbortSignal;
  private readonly fetchImpl: FetchImpl;
  private readonly strictProxyCa: boolean;
  private readonly installer?: SelfUpdateInstallerFn;
  private readonly now: () => number;
  private state: Partial<SelfUpdateState>;
  private inFlight: Promise<SelfUpdateOverview> | null = null;

  constructor(options: {
    currentVersion: string;
    lifecycleSignal: AbortSignal;
    fetchImpl?: FetchImpl;
    installer?: SelfUpdateInstallerFn;
    now: () => number;
  }) {
    this.currentVersion = options.currentVersion;
    this.lifecycleSignal = options.lifecycleSignal;
    this.strictProxyCa = !options.fetchImpl;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
    this.installer = options.installer;
    this.now = options.now;
    this.state = {
      currentVersion: options.currentVersion,
      state: "idle",
      restartRequired: false,
    };
  }

  getOverview(settings: SelfUpdateSettings): SelfUpdateOverview {
    return {
      settings,
      status: {
        currentVersion: this.currentVersion,
        latestVersion: this.state.latestVersion,
        updateAvailable: this.state.updateAvailable ?? null,
        state: this.state.state ?? "idle",
        message: this.state.message,
        lastCheckedAt: this.state.lastCheckedAt ?? null,
        lastUpdatedAt: this.state.lastUpdatedAt ?? null,
        lastError: this.state.lastError,
        restartRequired: this.state.restartRequired ?? false,
        channel: settings.channel,
      },
    };
  }

  async check(settings: SelfUpdateSettings, reqSignal?: AbortSignal): Promise<SelfUpdateOverview> {
    const checkedAt = new Date(this.now()).toISOString();
    const signal = combineAbortSignals([this.lifecycleSignal, reqSignal], DEFAULT_FETCH_TIMEOUT_MS);
    const endpoint =
      settings.channel === "release"
        ? `https://api.github.com/repos/${DEFAULT_GITHUB_REPO}/releases/latest`
        : `https://api.github.com/repos/${DEFAULT_GITHUB_REPO}/releases?per_page=100`;

    try {
      const res = await this.fetchImpl(
        endpoint,
        buildFetchInit(signal, {
          headers: {
            Accept: "application/vnd.github+json",
            "User-Agent": "AgentX/self-update",
          },
          proxyUrl: settings.proxyUrl,
          proxyCaFile: settings.proxyCaFile,
          strictProxyCa: this.strictProxyCa,
        }),
      );
      if (!res.ok) {
        this.state = {
          ...this.state,
          state: "error",
          lastCheckedAt: checkedAt,
          lastError: `Release check failed (HTTP ${res.status})`,
        };
        return this.getOverview(settings);
      }
      const payload = (await res.json()) as GitHubReleasePayload | GitHubReleasePayload[];
      const release = selectReleaseForChannel(payload, settings.channel);
      const latestTag = resolveReleaseVersion(release, settings.channel);
      const hasNewer =
        Boolean(latestTag) &&
        (looksLikeSemverTag(latestTag)
          ? isNewerVersion(this.currentVersion, latestTag)
          : latestTag !== this.currentVersion);
      this.state = {
        ...this.state,
        latestVersion: latestTag || undefined,
        updateAvailable: latestTag ? hasNewer : false,
        state: hasNewer ? "update_available" : "up_to_date",
        message: hasNewer ? `Update ${latestTag} available` : "AgentX is up to date",
        lastCheckedAt: checkedAt,
        lastError: undefined,
      };
    } catch (err) {
      this.state = {
        ...this.state,
        state: "error",
        lastCheckedAt: checkedAt,
        lastError: err instanceof Error ? err.message : "Failed to check for updates",
      };
    }

    return this.getOverview(settings);
  }

  async run(settings: SelfUpdateSettings, reqSignal?: AbortSignal): Promise<SelfUpdateOverview> {
    if (this.inFlight) {
      return this.inFlight;
    }

    const execute = async (): Promise<SelfUpdateOverview> => {
      await this.check(settings, reqSignal);
      if (this.state.state === "error") {
        return this.getOverview(settings);
      }
      if (!this.state.updateAvailable || !this.state.latestVersion) {
        this.state = {
          ...this.state,
          state: "up_to_date",
          updateAvailable: false,
          restartRequired: false,
          message: "AgentX is already up to date",
          lastError: undefined,
        };
        return this.getOverview(settings);
      }
      if (!this.installer) {
        this.state = {
          ...this.state,
          state: "unsupported",
          restartRequired: false,
          message: "Self-update binary replacement is not supported in this build",
          lastError: undefined,
        };
        return this.getOverview(settings);
      }

      try {
        const signal = combineAbortSignals([this.lifecycleSignal, reqSignal], 60_000);
        const installed = await this.installer({
          targetVersion: this.state.latestVersion,
          channel: settings.channel,
          signal,
          proxyUrl: settings.proxyUrl,
          proxyCaFile: settings.proxyCaFile,
        });
        const updatedAt = new Date(this.now()).toISOString();
        this.state = {
          ...this.state,
          state: installed.updated ? "updated" : "up_to_date",
          updateAvailable: false,
          ...(installed.updated ? { lastUpdatedAt: updatedAt } : {}),
          restartRequired: installed.updated,
          message:
            installed.message ??
            (installed.updated
              ? "Updated; restart AgentX to apply"
              : "AgentX is already up to date"),
          lastError: undefined,
        };
      } catch (err) {
        this.state = {
          ...this.state,
          state: "error",
          restartRequired: false,
          lastError: err instanceof Error ? err.message : "Self-update failed",
        };
      }
      return this.getOverview(settings);
    };

    const promise = execute().finally(() => {
      if (this.inFlight === promise) {
        this.inFlight = null;
      }
    });
    this.inFlight = promise;
    return promise;
  }
}
