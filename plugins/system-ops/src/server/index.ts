import { basename } from "node:path";
import { definePlugin } from "@agentx/plugin-sdk";
import { systemOpsManifest } from "../../manifest.ts";
import type { ExecCommandFn } from "./exec.ts";
import { createSystemOpsRouter } from "./routes.ts";
import {
  createGitHubSelfUpdateInstaller,
  type FetchImpl,
  type SelfUpdateInstallerFn,
} from "./self-update.ts";
import { ServerSettingsService } from "./settings.ts";
import { SystemUpdatesService } from "./updates.ts";

export { SYSTEM_OPS_PLUGIN_ID, systemOpsManifest } from "../../manifest.ts";
export * from "../../schema.ts";
export {
  defaultExecCommand,
  type ExecCommandFn,
  type ExecCommandResult,
} from "./exec.ts";
export {
  createSystemOpsRouter,
  SystemOpsHttpError,
  type SystemOpsRoutes,
} from "./routes.ts";
export { nextDailyRunMs } from "./schedule.ts";
export {
  atomicReplaceExecutable,
  createGitHubSelfUpdateInstaller,
  type FetchImpl,
  type SelfUpdateInstallerFn,
  verifySha256Sums,
} from "./self-update.ts";
export { ServerSettingsService, SystemOpsValidationError } from "./settings.ts";
export { SystemUpdatesService } from "./updates.ts";

export interface SystemOpsPluginOptions {
  execCommand?: ExecCommandFn;
  fetchImpl?: FetchImpl;
  selfUpdateInstaller?: SelfUpdateInstallerFn;
  enableSelfUpdateInstaller?: boolean;
  now?: () => number;
}

function isCompiledAgentXExecutable(): boolean {
  const exe = basename(process.execPath).toLowerCase();
  return exe === "agentx" || exe === "agentx.exe";
}

export function createSystemOpsPlugin(options: SystemOpsPluginOptions = {}) {
  return definePlugin({
    manifest: systemOpsManifest,
    async setup(ctx) {
      const routers = ctx.service("httpRouterRegistry");
      const auth = ctx.service("auth");
      const storage = ctx.service("storage");
      const systemRuntime = ctx.service("systemRuntime");
      const orchestrator = ctx.optionalService("orchestrator");
      const runtimes = ctx.optionalService("runtimes");

      const lifecycleAbort = new AbortController();
      await ctx.effect(() => () => {
        lifecycleAbort.abort();
      });

      const defaultInstaller =
        options.enableSelfUpdateInstaller || isCompiledAgentXExecutable()
          ? createGitHubSelfUpdateInstaller({
              fetchImpl: options.fetchImpl,
              strictProxyCa: !options.fetchImpl,
              onUpdated: () => systemRuntime.requestRestart(),
            })
          : undefined;

      const settingsService = new ServerSettingsService(ctx.pluginId, storage, systemRuntime);
      const updatesService = new SystemUpdatesService({
        pluginId: ctx.pluginId,
        storage,
        systemRuntime,
        settingsService,
        orchestrator,
        runtimes,
        lifecycleSignal: lifecycleAbort.signal,
        execCommand: options.execCommand,
        fetchImpl: options.fetchImpl,
        selfUpdateInstaller: options.selfUpdateInstaller ?? defaultInstaller,
        now: options.now,
      });

      await ctx.effect(() => updatesService.armSchedulers());
      ctx.onDrain(async () => {
        await updatesService.drain();
      });

      const routes = createSystemOpsRouter({
        auth,
        settingsService,
        updatesService,
        systemRuntime,
      });
      await ctx.effect(() => routers.register(ctx.pluginId, routes));
    },
  });
}

export const systemOpsPlugin = createSystemOpsPlugin();

export default systemOpsPlugin;
