import type { Disposer } from "@agentx/plugin-sdk";
import type { UiSlotGroup, UiSlotId } from "@agentx/protocol";
import type { ComponentType } from "react";
import { SYSTEM_OPS_PLUGIN_ID } from "../../manifest.ts";
import { SystemOpsView } from "./SystemOpsView.tsx";

export { createSystemOpsClient, SystemOpsApiError, type SystemOpsClient } from "./client.ts";
export { SelfUpdateCard, type SelfUpdateCardProps } from "./SelfUpdateCard.tsx";
export { ServerSettingsCard, type ServerSettingsCardProps } from "./ServerSettingsCard.tsx";
export { SystemOpsView, type SystemOpsViewProps } from "./SystemOpsView.tsx";
export { ToolUpdatesCard, type ToolUpdatesCardProps } from "./ToolUpdatesCard.tsx";

export const systemOpsWebManifest = {
  pluginId: SYSTEM_OPS_PLUGIN_ID,
  slot: "settings.sections" as const,
  viewId: "system-ops",
  label: "System & Updates",
  order: 50,
};

export interface WebPluginHostRegistrar {
  registerSlot(
    slotId: UiSlotId,
    entry: {
      id: string;
      pluginId: string;
      label: string;
      icon?: string;
      group?: UiSlotGroup;
      order?: number;
      component: ComponentType<Record<string, unknown>>;
    },
  ): Disposer;
}

export function registerSystemOpsWebPlugin(host: WebPluginHostRegistrar): Disposer {
  return host.registerSlot(systemOpsWebManifest.slot, {
    id: systemOpsWebManifest.viewId,
    pluginId: systemOpsWebManifest.pluginId,
    label: systemOpsWebManifest.label,
    icon: "Server",
    group: "admin",
    order: systemOpsWebManifest.order,
    component: SystemOpsView as ComponentType<Record<string, unknown>>,
  });
}
