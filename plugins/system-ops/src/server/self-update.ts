import type {
  SelfUpdateChannel,
  SelfUpdateOverview,
  SelfUpdateSettings,
  SelfUpdateState,
} from "../../schema.ts";
import { combineAbortSignals } from "./exec.ts";
import { isNewerVersion } from "./tool-versions.ts";

const DEFAULT_FETCH_TIMEOUT_MS = 15_000;
const DEFAULT_GITHUB_REPO = "MeteorSkyOne/AgentX";

export type FetchImpl = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export type SelfUpdateInstallerFn = (opts: {
  targetVersion: string;
  channel: SelfUpdateChannel;
  signal: AbortSignal;
}) => Promise<{ updated: boolean; version?: string; message?: string }>;

export class SelfUpdateManager {
  private readonly currentVersion: string;
  private readonly lifecycleSignal: AbortSignal;
  private readonly fetchImpl: FetchImpl;
  private readonly installer?: SelfUpdateInstallerFn;
  private readonly now: () => number;
  private state: Partial<SelfUpdateState>;
  private inFlight: Promise<SelfUpdateOverview> | null = null;

  constructor(options: {
    currentVersion: string;
    lifecycleSignal: AbortSignal;
    fetchImpl: FetchImpl;
    installer?: SelfUpdateInstallerFn;
    now: () => number;
  }) {
    this.currentVersion = options.currentVersion;
    this.lifecycleSignal = options.lifecycleSignal;
    this.fetchImpl = options.fetchImpl;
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
        : `https://api.github.com/repos/${DEFAULT_GITHUB_REPO}/releases?per_page=5`;

    try {
      const res = await this.fetchImpl(endpoint, {
        signal,
        headers: {
          Accept: "application/vnd.github+json",
          "User-Agent": "AgentX/self-update",
        },
      });
      if (!res.ok) {
        this.state = {
          ...this.state,
          state: "error",
          lastCheckedAt: checkedAt,
          lastError: `Release check failed (HTTP ${res.status})`,
        };
        return this.getOverview(settings);
      }
      const payload = (await res.json()) as
        | { tag_name?: string; draft?: boolean }
        | Array<{ tag_name?: string; draft?: boolean }>;
      const release = Array.isArray(payload)
        ? payload.find((r) => !r.draft && Boolean(r.tag_name))
        : payload;
      const latestTag = release?.tag_name?.trim() ?? "";
      const hasNewer = Boolean(latestTag) && isNewerVersion(this.currentVersion, latestTag);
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
      if (!this.state.latestVersion) {
        await this.check(settings, reqSignal);
      }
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

      const signal = combineAbortSignals([this.lifecycleSignal, reqSignal], 60_000);
      const installed = await this.installer({
        targetVersion: this.state.latestVersion,
        channel: settings.channel,
        signal,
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
          (installed.updated ? "Updated; restart AgentX to apply" : "AgentX is already up to date"),
        lastError: undefined,
      };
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
