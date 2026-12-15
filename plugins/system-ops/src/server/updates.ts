import type { PluginStorageContract, SystemRuntimeServiceContract } from "@agentx/plugin-sdk";
import {
  type SelfUpdateOverview,
  type SelfUpdateSettings,
  SelfUpdateSettingsSchema,
  TOOL_NAMES,
  type ToolName,
  ToolUpdateActionInputSchema,
  type ToolUpdateSettings,
  ToolUpdateSettingsSchema,
  type ToolUpdatesOverview,
  type ToolUpdatesState,
} from "../../schema.ts";
import { combineAbortSignals, defaultExecCommand, type ExecCommandFn } from "./exec.ts";
import { type FetchImpl, type SelfUpdateInstallerFn, SelfUpdateManager } from "./self-update.ts";
import { type ServerSettingsService, SystemOpsValidationError } from "./settings.ts";
import { extractVersion, fetchLatestToolVersion, isNewerVersion } from "./tool-versions.ts";

export type { FetchImpl, SelfUpdateInstallerFn } from "./self-update.ts";

const SCOPE_INSTANCE = "instance";
const KEY_TOOL_UPDATE_SETTINGS = "toolUpdateSettings";
const KEY_SELF_UPDATE_SETTINGS = "selfUpdateSettings";
const DEFAULT_CHECK_TIMEOUT_MS = 15_000;
const DEFAULT_UPDATE_TIMEOUT_MS = 300_000;

const TOOL_DISPLAY_NAMES: Record<ToolName, string> = {
  claude: "Claude Code",
  codex: "Codex",
  pi: "Pi",
  agy: "Antigravity",
};

function isToolEnabled(settings: ToolUpdateSettings, tool: ToolName): boolean {
  if (tool === "claude") return settings.claudeEnabled;
  if (tool === "codex") return settings.codexEnabled;
  if (tool === "pi") return settings.piEnabled;
  return settings.agyEnabled;
}

export interface SystemUpdatesServiceOptions {
  pluginId: string;
  storage: PluginStorageContract;
  systemRuntime: SystemRuntimeServiceContract;
  settingsService: ServerSettingsService;
  lifecycleSignal: AbortSignal;
  execCommand?: ExecCommandFn;
  fetchImpl?: FetchImpl;
  selfUpdateInstaller?: SelfUpdateInstallerFn;
  now?: () => number;
}

export class SystemUpdatesService {
  private readonly pluginId: string;
  private readonly storage: PluginStorageContract;
  private readonly settingsService: ServerSettingsService;
  private readonly lifecycleSignal: AbortSignal;
  private readonly execCommand: ExecCommandFn;
  private readonly fetchImpl: FetchImpl;
  private readonly now: () => number;
  private readonly toolStates = new Map<ToolName, Partial<ToolUpdatesState>>();
  private readonly selfUpdates: SelfUpdateManager;
  private toolUpdateInFlight: Promise<ToolUpdatesOverview> | null = null;

  constructor(options: SystemUpdatesServiceOptions) {
    this.pluginId = options.pluginId;
    this.storage = options.storage;
    this.settingsService = options.settingsService;
    this.lifecycleSignal = options.lifecycleSignal;
    this.execCommand = options.execCommand ?? defaultExecCommand;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
    this.now = options.now ?? (() => Date.now());
    this.selfUpdates = new SelfUpdateManager({
      currentVersion: options.systemRuntime.version,
      lifecycleSignal: options.lifecycleSignal,
      fetchImpl: this.fetchImpl,
      installer: options.selfUpdateInstaller,
      now: this.now,
    });
  }

  private readToolSettings(): ToolUpdateSettings {
    const stored = this.storage.getKv<unknown>(
      this.pluginId,
      SCOPE_INSTANCE,
      KEY_TOOL_UPDATE_SETTINGS,
    );
    const parsed = ToolUpdateSettingsSchema.safeParse(stored ?? {});
    return parsed.success ? parsed.data : ToolUpdateSettingsSchema.parse({});
  }

  private readSelfSettings(): SelfUpdateSettings {
    const stored = this.storage.getKv<unknown>(
      this.pluginId,
      SCOPE_INSTANCE,
      KEY_SELF_UPDATE_SETTINGS,
    );
    const parsed = SelfUpdateSettingsSchema.safeParse(stored ?? {});
    return parsed.success ? parsed.data : SelfUpdateSettingsSchema.parse({});
  }

  getToolUpdatesOverview(): ToolUpdatesOverview {
    const settings = this.readToolSettings();
    const commands = this.settingsService.getEffectiveRuntimeCommands();
    const tools: ToolUpdatesState[] = TOOL_NAMES.map((tool) => {
      const current = this.toolStates.get(tool);
      return {
        tool,
        displayName: TOOL_DISPLAY_NAMES[tool],
        command: commands[tool],
        currentVersion: current?.currentVersion,
        latestVersion: current?.latestVersion,
        updateAvailable: current?.updateAvailable ?? null,
        state: current?.state ?? "idle",
        message: current?.message,
        lastCheckedAt: current?.lastCheckedAt ?? null,
        lastUpdatedAt: current?.lastUpdatedAt ?? null,
        lastError: current?.lastError,
        activeRunCount: current?.activeRunCount ?? 0,
        runtimeResetPending: current?.runtimeResetPending ?? false,
      };
    });
    return { settings, tools };
  }

  updateToolUpdateSettings(rawInput: unknown): ToolUpdatesOverview {
    const parsed = ToolUpdateSettingsSchema.safeParse(rawInput);
    if (!parsed.success) {
      throw new SystemOpsValidationError(
        parsed.error.issues[0]?.message ?? "Invalid tool update settings",
      );
    }
    this.storage.setKv(this.pluginId, SCOPE_INSTANCE, KEY_TOOL_UPDATE_SETTINGS, parsed.data);
    return this.getToolUpdatesOverview();
  }

  private async checkSingleTool(
    tool: ToolName,
    cmd: string,
    signal: AbortSignal,
  ): Promise<Partial<ToolUpdatesState>> {
    const checkedAt = new Date(this.now()).toISOString();
    const prev = this.toolStates.get(tool) ?? {};
    const res = await this.execCommand(cmd, ["--version"], { signal, timeoutMs: 10_000 });

    if (res.notFound) {
      const next: Partial<ToolUpdatesState> = {
        ...prev,
        currentVersion: undefined,
        updateAvailable: null,
        state: "unavailable",
        message: undefined,
        lastCheckedAt: checkedAt,
        lastError: res.error || `Executable "${cmd}" not found`,
      };
      this.toolStates.set(tool, next);
      return next;
    }

    const currentVersion = extractVersion(`${res.stdout}\n${res.stderr}`);
    if (res.exitCode !== 0 && !currentVersion) {
      const next: Partial<ToolUpdatesState> = {
        ...prev,
        updateAvailable: null,
        state: "error",
        message: undefined,
        lastCheckedAt: checkedAt,
        lastError: res.error || res.stderr.trim() || `Exited with code ${res.exitCode}`,
      };
      this.toolStates.set(tool, next);
      return next;
    }

    const latestRes = await fetchLatestToolVersion(tool, this.fetchImpl, signal);
    const effectiveCurrent = currentVersion ?? prev.currentVersion;
    const latestVersion = latestRes.version;

    if (effectiveCurrent && latestVersion) {
      const hasNewer = isNewerVersion(effectiveCurrent, latestVersion);
      const next: Partial<ToolUpdatesState> = {
        ...prev,
        currentVersion: effectiveCurrent,
        latestVersion,
        updateAvailable: hasNewer,
        state: hasNewer ? "update_available" : "up_to_date",
        message: hasNewer ? `Update ${latestVersion} available` : "Up to date",
        lastCheckedAt: checkedAt,
        lastError: undefined,
      };
      this.toolStates.set(tool, next);
      return next;
    }

    const next: Partial<ToolUpdatesState> = {
      ...prev,
      currentVersion: effectiveCurrent,
      latestVersion,
      updateAvailable: null,
      state: "idle",
      message: latestRes.error
        ? `Latest version unavailable: ${latestRes.error}`
        : "Version comparison unavailable",
      lastCheckedAt: checkedAt,
      lastError: undefined,
    };
    this.toolStates.set(tool, next);
    return next;
  }

  async checkToolUpdates(rawInput: unknown, reqSignal?: AbortSignal): Promise<ToolUpdatesOverview> {
    const parsed = ToolUpdateActionInputSchema.safeParse(rawInput ?? {});
    if (!parsed.success) {
      throw new SystemOpsValidationError(
        parsed.error.issues[0]?.message ?? "Invalid tool update request",
      );
    }
    const target = parsed.data.tool;
    const targets: readonly ToolName[] = target === "all" ? TOOL_NAMES : [target];
    const commands = this.settingsService.getEffectiveRuntimeCommands();
    const signal = combineAbortSignals([this.lifecycleSignal, reqSignal], DEFAULT_CHECK_TIMEOUT_MS);

    await Promise.all(targets.map((tool) => this.checkSingleTool(tool, commands[tool], signal)));
    return this.getToolUpdatesOverview();
  }

  async runToolUpdates(rawInput: unknown, reqSignal?: AbortSignal): Promise<ToolUpdatesOverview> {
    const parsed = ToolUpdateActionInputSchema.safeParse(rawInput ?? {});
    if (!parsed.success) {
      throw new SystemOpsValidationError(
        parsed.error.issues[0]?.message ?? "Invalid tool update request",
      );
    }
    if (this.toolUpdateInFlight) {
      return this.toolUpdateInFlight;
    }

    const execute = async (): Promise<ToolUpdatesOverview> => {
      const settings = this.readToolSettings();
      const target = parsed.data.tool;
      const targets: readonly ToolName[] =
        target === "all" ? TOOL_NAMES.filter((t) => isToolEnabled(settings, t)) : [target];
      const commands = this.settingsService.getEffectiveRuntimeCommands();
      const checkSignal = combineAbortSignals(
        [this.lifecycleSignal, reqSignal],
        DEFAULT_CHECK_TIMEOUT_MS,
      );
      const updateSignal = combineAbortSignals(
        [this.lifecycleSignal, reqSignal],
        DEFAULT_UPDATE_TIMEOUT_MS,
      );

      for (const tool of targets) {
        const cmd = commands[tool];
        const checked = await this.checkSingleTool(tool, cmd, checkSignal);
        if (checked.state === "unavailable" || checked.state === "error") {
          continue;
        }
        if (checked.updateAvailable === null || !checked.latestVersion) {
          this.toolStates.set(tool, {
            ...checked,
            state: "error",
            lastError: checked.message || "Cannot verify latest version; skipping update",
            runtimeResetPending: false,
          });
          continue;
        }
        if (!checked.updateAvailable) {
          this.toolStates.set(tool, {
            ...checked,
            state: "up_to_date",
            updateAvailable: false,
            message: "Already up to date",
            lastError: undefined,
            runtimeResetPending: false,
          });
          continue;
        }

        const beforeVer = checked.currentVersion;
        const latestVer = checked.latestVersion;
        const updatedAt = new Date(this.now()).toISOString();
        const res = await this.execCommand(cmd, ["update"], {
          signal: updateSignal,
          timeoutMs: DEFAULT_UPDATE_TIMEOUT_MS,
        });
        if (res.notFound || res.exitCode !== 0) {
          this.toolStates.set(tool, {
            ...checked,
            state: res.notFound ? "unavailable" : "error",
            lastError: res.error || res.stderr.trim() || `Update failed (${res.exitCode})`,
            runtimeResetPending: false,
          });
          continue;
        }

        const verifyRes = await this.execCommand(cmd, ["--version"], {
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
        const stillOutdated = Boolean(afterVer && isNewerVersion(afterVer, latestVer));

        this.toolStates.set(tool, {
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
          runtimeResetPending: didUpdate,
        });
      }

      return this.getToolUpdatesOverview();
    };

    const promise = execute().finally(() => {
      if (this.toolUpdateInFlight === promise) {
        this.toolUpdateInFlight = null;
      }
    });
    this.toolUpdateInFlight = promise;
    return promise;
  }

  getSelfUpdateOverview(): SelfUpdateOverview {
    return this.selfUpdates.getOverview(this.readSelfSettings());
  }

  updateSelfUpdateSettings(rawInput: unknown): SelfUpdateOverview {
    const parsed = SelfUpdateSettingsSchema.safeParse(rawInput);
    if (!parsed.success) {
      throw new SystemOpsValidationError(
        parsed.error.issues[0]?.message ?? "Invalid self-update settings",
      );
    }
    this.storage.setKv(this.pluginId, SCOPE_INSTANCE, KEY_SELF_UPDATE_SETTINGS, parsed.data);
    return this.getSelfUpdateOverview();
  }

  async checkSelfUpdate(reqSignal?: AbortSignal): Promise<SelfUpdateOverview> {
    return this.selfUpdates.check(this.readSelfSettings(), reqSignal);
  }

  async runSelfUpdate(reqSignal?: AbortSignal): Promise<SelfUpdateOverview> {
    return this.selfUpdates.run(this.readSelfSettings(), reqSignal);
  }
}
