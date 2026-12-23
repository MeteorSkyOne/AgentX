import type { SelfUpdateOverview, SelfUpdateSettings, SelfUpdateState } from "../../schema.ts";
import { combineAbortSignals } from "./exec.ts";
import {
  buildFetchInit,
  type FetchImpl,
  type GitHubReleasePayload,
  releaseVersion,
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

export class SelfUpdateManager {
  private readonly currentVersion: string;
  private readonly lifecycleSignal: AbortSignal;
  private readonly fetchImpl: FetchImpl;
  private readonly strictProxyCa: boolean;
  private readonly installer?: SelfUpdateInstallerFn;
  private readonly now: () => number;
  private state: Partial<SelfUpdateState>;
  private restarting = false;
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
    if (this.restarting) return this.getOverview(settings);
    const checkedAt = new Date(this.now()).toISOString();
    const signal = combineAbortSignals([this.lifecycleSignal, reqSignal], DEFAULT_FETCH_TIMEOUT_MS);
    const endpoint =
      settings.channel === "release"
        ? `https://api.github.com/repos/${DEFAULT_GITHUB_REPO}/releases/latest`
        : `https://api.github.com/repos/${DEFAULT_GITHUB_REPO}/releases/tags/dev`;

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
      const release = (await res.json()) as GitHubReleasePayload;
      const latestTag = releaseVersion(release, settings.channel);
      const hasNewer = isNewerVersion(this.currentVersion, latestTag);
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
    // The old process still reports its previous version while it drains. A second
    // install during that window would overwrite the backup with the new binary.
    if (this.restarting) return this.getOverview(settings);
    if (this.inFlight) {
      return this.inFlight;
    }

    const execute = async (): Promise<SelfUpdateOverview> => {
      const { status } = await this.check(settings, reqSignal);
      if (status.state === "error") {
        return this.getOverview(settings);
      }
      if (!status.updateAvailable || !status.latestVersion) {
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
        const signal = combineAbortSignals([this.lifecycleSignal, reqSignal], 300_000);
        const installed = await this.installer({
          targetVersion: status.latestVersion,
          channel: settings.channel,
          signal,
          proxyUrl: settings.proxyUrl,
          proxyCaFile: settings.proxyCaFile,
        });
        this.restarting = installed.updated && installed.restarting === true;
        const updatedAt = new Date(this.now()).toISOString();
        this.state = {
          ...this.state,
          state: installed.updated ? "updated" : "up_to_date",
          updateAvailable: false,
          ...(installed.updated ? { lastUpdatedAt: updatedAt } : {}),
          restartRequired: installed.updated && !this.restarting,
          message:
            installed.message ??
            (this.restarting
              ? "AgentX is restarting automatically."
              : installed.updated
                ? "Updated. Restart AgentX to apply."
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
