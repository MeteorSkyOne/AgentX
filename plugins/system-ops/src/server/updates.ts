import type {
  Disposer,
  OrchestratorServiceContract,
  PluginStorageContract,
  RuntimeRegistryContract,
  SystemRuntimeServiceContract,
} from "@agentx/plugin-sdk";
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
import { DailyCronScheduler } from "./schedule.ts";
import { type FetchImpl, type SelfUpdateInstallerFn, SelfUpdateManager } from "./self-update.ts";
import { type ServerSettingsService, SystemOpsValidationError } from "./settings.ts";
import {
  extractVersion,
  fetchLatestToolVersionWithFallback,
  isNewerVersion,
  performSingleToolUpdate,
} from "./tool-versions.ts";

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
  orchestrator?: OrchestratorServiceContract;
  runtimes?: RuntimeRegistryContract;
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
  private readonly orchestrator?: OrchestratorServiceContract;
  private readonly runtimes?: RuntimeRegistryContract;
  private readonly lifecycleSignal: AbortSignal;
  private readonly execCommand: ExecCommandFn;
  private readonly fetchImpl: FetchImpl;
  private readonly now: () => number;
  private readonly toolStates = new Map<ToolName, Partial<ToolUpdatesState>>();
  private readonly selfUpdates: SelfUpdateManager;
  private readonly defaultSelfChannel: SelfUpdateSettings["channel"];
  private readonly toolCron: DailyCronScheduler;
  private readonly selfCron: DailyCronScheduler;
  private toolUpdateInFlight: Promise<ToolUpdatesOverview> | null = null;
  private readonly backgroundTasks = new Set<Promise<unknown>>();

  constructor(options: SystemUpdatesServiceOptions) {
    this.pluginId = options.pluginId;
    this.storage = options.storage;
    this.settingsService = options.settingsService;
    this.orchestrator = options.orchestrator;
    this.runtimes = options.runtimes;
    this.lifecycleSignal = options.lifecycleSignal;
    this.execCommand = options.execCommand ?? defaultExecCommand;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
    this.now = options.now ?? (() => Date.now());
    this.toolCron = new DailyCronScheduler(this.now);
    this.selfCron = new DailyCronScheduler(this.now);
    this.defaultSelfChannel = /-dev\.\d+\+g[0-9a-f]{12}$/.test(options.systemRuntime.version)
      ? "dev"
      : "release";
    this.selfUpdates = new SelfUpdateManager({
      currentVersion: options.systemRuntime.version,
      lifecycleSignal: options.lifecycleSignal,
      fetchImpl: options.fetchImpl,
      installer: options.selfUpdateInstaller,
      now: this.now,
    });
  }

  armSchedulers(): Disposer {
    const toolSettings = this.readToolSettings();
    this.toolCron.configure({
      enabled: toolSettings.autoEnabled,
      timeOfDay: toolSettings.timeOfDay,
      timezone: toolSettings.timezone,
      onTick: () => this.runToolUpdates({ tool: "all" }),
    });
    const selfSettings = this.readSelfSettings();
    this.selfCron.configure({
      enabled: selfSettings.autoEnabled,
      timeOfDay: selfSettings.timeOfDay,
      timezone: selfSettings.timezone,
      onTick: () => this.runSelfUpdate(),
    });
    return () => {
      this.toolCron.dispose();
      this.selfCron.dispose();
    };
  }

  async drain(timeoutMs = 2_000): Promise<void> {
    this.toolCron.dispose();
    this.selfCron.dispose();
    if (this.backgroundTasks.size === 0) return;
    await Promise.race([
      Promise.allSettled(Array.from(this.backgroundTasks)),
      Bun.sleep(Math.max(10, timeoutMs)),
    ]);
  }

  private trackBackground<T>(promise: Promise<T>): Promise<T> {
    this.backgroundTasks.add(promise);
    void promise.finally(() => {
      this.backgroundTasks.delete(promise);
    });
    return promise;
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
    const parsed = SelfUpdateSettingsSchema.safeParse(stored);
    return parsed.success
      ? parsed.data
      : SelfUpdateSettingsSchema.parse({ channel: this.defaultSelfChannel });
  }

  getToolUpdatesOverview(): ToolUpdatesOverview {
    const settings = this.readToolSettings();
    const commands = this.settingsService.getEffectiveRuntimeCommands();
    const activeCount = this.orchestrator?.getActiveRunCount?.() ?? 0;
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
        activeRunCount: activeCount,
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
    this.toolCron.configure({
      enabled: parsed.data.autoEnabled,
      timeOfDay: parsed.data.timeOfDay,
      timezone: parsed.data.timezone,
      onTick: () => this.runToolUpdates({ tool: "all" }),
    });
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

    const latestRes = await fetchLatestToolVersionWithFallback(
      tool,
      this.fetchImpl,
      this.execCommand,
      signal,
    );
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
      return parsed.data.async ? this.getToolUpdatesOverview() : this.toolUpdateInFlight;
    }

    const execute = async (): Promise<ToolUpdatesOverview> => {
      const settings = this.readToolSettings();
      const target = parsed.data.tool;
      const targets: readonly ToolName[] =
        target === "all" ? TOOL_NAMES.filter((t) => isToolEnabled(settings, t)) : [target];
      const commands = this.settingsService.getEffectiveRuntimeCommands();
      // Detach installer check/update from client HTTP abort so mid-update disconnects never corrupt CLIs
      const checkSignal = combineAbortSignals([this.lifecycleSignal], DEFAULT_CHECK_TIMEOUT_MS);
      const updateSignal = combineAbortSignals([this.lifecycleSignal], DEFAULT_UPDATE_TIMEOUT_MS);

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

        const updatedAt = new Date(this.now()).toISOString();
        this.toolStates.set(tool, { ...checked, state: "updating", message: `Updating ${cmd}...` });
        const nextStatus = await performSingleToolUpdate({
          tool,
          cmd,
          checked,
          execCommand: this.execCommand,
          orchestrator: this.orchestrator,
          runtimes: this.runtimes,
          checkSignal,
          updateSignal,
          updateTimeoutMs: DEFAULT_UPDATE_TIMEOUT_MS,
          updatedAt,
        });
        this.toolStates.set(tool, nextStatus);
      }

      return this.getToolUpdatesOverview();
    };

    const promise = this.trackBackground(
      execute().finally(() => {
        if (this.toolUpdateInFlight === promise) {
          this.toolUpdateInFlight = null;
        }
      }),
    );
    this.toolUpdateInFlight = promise;
    if (parsed.data.async) {
      return this.getToolUpdatesOverview();
    }
    // Keep reqSignal unused when detached: caller awaits background completion unless reqSignal aborts early
    void reqSignal;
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
    this.selfCron.configure({
      enabled: parsed.data.autoEnabled,
      timeOfDay: parsed.data.timeOfDay,
      timezone: parsed.data.timezone,
      onTick: () => this.runSelfUpdate(),
    });
    return this.getSelfUpdateOverview();
  }

  async checkSelfUpdate(reqSignal?: AbortSignal): Promise<SelfUpdateOverview> {
    return this.selfUpdates.check(this.readSelfSettings(), reqSignal);
  }

  async runSelfUpdate(reqSignal?: AbortSignal): Promise<SelfUpdateOverview> {
    return this.trackBackground(this.selfUpdates.run(this.readSelfSettings(), reqSignal));
  }
}
