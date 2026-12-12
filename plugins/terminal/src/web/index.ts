import type { Disposer } from "@agentx/plugin-sdk";
import type { UiSlotId } from "@agentx/protocol";
import type { ComponentType } from "react";
import { TERMINAL_PLUGIN_ID } from "../schema.ts";
import { TerminalView, type TerminalViewProps } from "./TerminalView.tsx";

export { createTerminalClient } from "./client.ts";
export {
  clearCachedTerminalSession,
  getCachedTerminalText,
  stripAnsiForDisplay,
  syncTerminalAuthScope,
} from "./stream.ts";
export { TerminalView, type TerminalViewProps } from "./TerminalView.tsx";

export const terminalWebManifest = {
  pluginId: TERMINAL_PLUGIN_ID,
  slot: "nav.projectViews" as const,
  viewId: "terminal",
  label: "Terminal",
  order: 30,
};

export interface WebPluginHostRegistrar {
  registerSlot(
    slotId: UiSlotId,
    entry: {
      id: string;
      pluginId: string;
      label: string;
      order?: number;
      component: ComponentType<TerminalViewProps>;
    },
  ): Disposer;
}

export function registerTerminalWebPlugin(host: WebPluginHostRegistrar): Disposer {
  return host.registerSlot(terminalWebManifest.slot, {
    id: terminalWebManifest.viewId,
    pluginId: terminalWebManifest.pluginId,
    label: terminalWebManifest.label,
    order: terminalWebManifest.order,
    component: TerminalView,
  });
}
