import type { Disposer } from "@agentx/plugin-sdk";
import type { UiSlotId } from "@agentx/protocol";
import type { ComponentType } from "react";
import { MCP_BRIDGE_PLUGIN_ID } from "../schema.ts";
import { McpBridgeView, type McpBridgeViewProps } from "./McpBridgeView.tsx";

export { createMcpBridgeClient, McpBridgeApiError, type McpBridgeClient } from "./client.ts";
export { McpBridgeView, type McpBridgeViewProps } from "./McpBridgeView.tsx";
export { McpPolicyPanel, type McpPolicyPanelProps } from "./McpPolicyPanel.tsx";
export { McpPolicySection, type McpPolicySectionProps } from "./McpPolicySection.tsx";
export { McpServersPanel, type McpServersPanelProps } from "./McpServersPanel.tsx";
export { McpServersSection, type McpServersSectionProps } from "./McpServersSection.tsx";
export { McpSetupSection, type McpSetupSectionProps } from "./McpSetupSection.tsx";

export const mcpBridgeWebManifest = {
  pluginId: MCP_BRIDGE_PLUGIN_ID,
  slot: "nav.projectViews" as const,
  viewId: "mcp-bridge",
  label: "MCP",
  icon: "Plug",
  order: 60,
};

export interface WebPluginHostRegistrar {
  registerSlot(
    slotId: UiSlotId,
    entry: {
      id: string;
      pluginId: string;
      label: string;
      icon?: string;
      order?: number;
      component: ComponentType<McpBridgeViewProps>;
    },
  ): Disposer;
}

export function registerMcpBridgeWebPlugin(host: WebPluginHostRegistrar): Disposer {
  const disposeNav = host.registerSlot(mcpBridgeWebManifest.slot, {
    id: mcpBridgeWebManifest.viewId,
    pluginId: mcpBridgeWebManifest.pluginId,
    label: mcpBridgeWebManifest.label,
    icon: mcpBridgeWebManifest.icon,
    order: mcpBridgeWebManifest.order,
    component: McpBridgeView,
  });

  const disposeSettings = host.registerSlot("settings.sections", {
    id: "mcp-bridge",
    pluginId: mcpBridgeWebManifest.pluginId,
    label: "MCP & Tools",
    icon: "Plug",
    order: 30,
    component: McpBridgeView,
  });

  return () => {
    void disposeSettings();
    void disposeNav();
  };
}
