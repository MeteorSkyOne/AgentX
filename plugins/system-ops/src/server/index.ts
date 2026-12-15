import { definePlugin } from "@agentx/plugin-sdk";
import { systemOpsManifest } from "../../manifest.ts";
import type { ExecCommandFn } from "./exec.ts";
import { createSystemOpsRouter } from "./routes.ts";
import { ServerSettingsService } from "./settings.ts";
import { type FetchImpl, type SelfUpdateInstallerFn, SystemUpdatesService } from "./updates.ts";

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
export { ServerSettingsService, SystemOpsValidationError } from "./settings.ts";
export { type FetchImpl, type SelfUpdateInstallerFn, SystemUpdatesService } from "./updates.ts";

export interface SystemOpsPluginOptions {
  execCommand?: ExecCommandFn;
  fetchImpl?: FetchImpl;
  selfUpdateInstaller?: SelfUpdateInstallerFn;
  now?: () => number;
}

export function createSystemOpsPlugin(options: SystemOpsPluginOptions = {}) {
  return definePlugin({
    manifest: systemOpsManifest,
    async setup(ctx) {
      const routers = ctx.service("httpRouterRegistry");
      const auth = ctx.service("auth");
      const storage = ctx.service("storage");
      const systemRuntime = ctx.service("systemRuntime");

      const lifecycleAbort = new AbortController();
      await ctx.effect(() => () => {
        lifecycleAbort.abort();
      });

      const settingsService = new ServerSettingsService(ctx.pluginId, storage, systemRuntime);
      const updatesService = new SystemUpdatesService({
        pluginId: ctx.pluginId,
        storage,
        systemRuntime,
        settingsService,
        lifecycleSignal: lifecycleAbort.signal,
        execCommand: options.execCommand,
        fetchImpl: options.fetchImpl,
        selfUpdateInstaller: options.selfUpdateInstaller,
        now: options.now,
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
