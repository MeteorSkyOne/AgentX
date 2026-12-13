import type { Disposer } from "@agentx/plugin-sdk";
import type { UiSlotId } from "@agentx/protocol";
import type { ComponentType } from "react";
import { MCP_BRIDGE_PLUGIN_ID } from "../schema.ts";
import { McpBridgeView, type McpBridgeViewProps } from "./McpBridgeView.tsx";

export { createMcpBridgeClient, McpBridgeApiError, type McpBridgeClient } from "./client.ts";
export { McpBridgeView, type McpBridgeViewProps } from "./McpBridgeView.tsx";
export { McpPolicyPanel, type McpPolicyPanelProps } from "./McpPolicyPanel.tsx";
export { McpServersPanel, type McpServersPanelProps } from "./McpServersPanel.tsx";

export const mcpBridgeWebManifest = {
  pluginId: MCP_BRIDGE_PLUGIN_ID,
  slot: "nav.projectViews" as const,
  viewId: "mcp-bridge",
  label: "MCP",
  order: 60,
};

export interface WebPluginHostRegistrar {
  registerSlot(
    slotId: UiSlotId,
    entry: {
      id: string;
      pluginId: string;
      label: string;
      order?: number;
      component: ComponentType<McpBridgeViewProps>;
    },
  ): Disposer;
}

export function registerMcpBridgeWebPlugin(host: WebPluginHostRegistrar): Disposer {
  return host.registerSlot(mcpBridgeWebManifest.slot, {
    id: mcpBridgeWebManifest.viewId,
    pluginId: mcpBridgeWebManifest.pluginId,
    label: mcpBridgeWebManifest.label,
    order: mcpBridgeWebManifest.order,
    component: McpBridgeView,
  });
}
