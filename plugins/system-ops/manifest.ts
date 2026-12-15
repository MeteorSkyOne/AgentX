import type { PluginManifest } from "@agentx/protocol";

export const SYSTEM_OPS_PLUGIN_ID = "@agentx/plugin-system-ops";

export const systemOpsManifest: PluginManifest = {
  id: SYSTEM_OPS_PLUGIN_ID,
  name: "System & Updates",
  version: "2.0.0",
  description:
    "Instance-admin server network/TLS settings, runtime executable commands, CLI tool updates, and AgentX self-update management",
  engineVersion: "^2.0.0",
  mode: "in-process",
  provides: [],
  inject: {
    required: ["httpRouterRegistry", "auth", "storage", "systemRuntime"],
    optional: ["orchestrator", "runtimes"],
  },
  permissions: [
    "http:routes",
    "system:admin",
    "process:exec",
    "network:outbound",
    "storage:kv",
    "storage:secrets",
  ],
  contributes: {
    uiSlots: ["settings.sections"],
  },
};
