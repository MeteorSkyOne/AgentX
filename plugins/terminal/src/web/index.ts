import type { Disposer } from "@agentx/plugin-sdk";
import type { UiSlotGroup, UiSlotId } from "@agentx/protocol";
import { subscribeWebAction, useLayoutStore } from "@agentx/web-core";
import type { ComponentType } from "react";
import { TERMINAL_PLUGIN_ID } from "../schema.ts";
import { terminalUiActions } from "./state.ts";
import { TerminalDock, TerminalHeaderAction } from "./TerminalDock.tsx";
import { TerminalView } from "./TerminalView.tsx";

export { createTerminalClient } from "./client.ts";
export { TerminalDock } from "./TerminalDock.tsx";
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
      icon?: string;
      group?: UiSlotGroup;
      shortcut?: string;
      order?: number;
      props?: Record<string, unknown>;
      component: ComponentType<Record<string, unknown>>;
    },
  ): Disposer;
}

export function registerTerminalWebPlugin(host: WebPluginHostRegistrar): Disposer {
  terminalUiActions.setPluginBridgeActive(true);

  const disposers: Disposer[] = [
    host.registerSlot(terminalWebManifest.slot, {
      id: terminalWebManifest.viewId,
      pluginId: terminalWebManifest.pluginId,
      label: terminalWebManifest.label,
      icon: "SquareTerminal",
      group: "tools",
      order: terminalWebManifest.order,
      props: { sidebarHidden: true },
      component: TerminalView as ComponentType<Record<string, unknown>>,
    }),
    host.registerSlot("shell.bottomDocks", {
      id: "terminal",
      pluginId: TERMINAL_PLUGIN_ID,
      label: "Terminal",
      icon: "SquareTerminal",
      order: 30,
      props: { selfHeader: true },
      component: TerminalDock as ComponentType<Record<string, unknown>>,
    }),
    host.registerSlot("conversation.headerActions", {
      id: "terminal-toggle",
      pluginId: TERMINAL_PLUGIN_ID,
      label: "Terminal",
      icon: "SquareTerminal",
      order: 30,
      component: TerminalHeaderAction as ComponentType<Record<string, unknown>>,
    }),
    subscribeWebAction("terminal:open", (payload) => {
      terminalUiActions.requestOpen(payload);
      useLayoutStore.getState().setBottomDock("terminal");
    }),
  ];

  return async () => {
    terminalUiActions.setPluginBridgeActive(false);
    for (const dispose of disposers.reverse()) {
      await dispose();
    }
  };
}
