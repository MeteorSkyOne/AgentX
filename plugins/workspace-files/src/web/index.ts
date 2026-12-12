import type { Disposer } from "@agentx/plugin-sdk";
import type { UiSlotId } from "@agentx/protocol";
import type { ComponentType } from "react";
import { WORKSPACE_FILES_PLUGIN_ID } from "../schema.ts";
import { WorkspaceFilesView, type WorkspaceFilesViewProps } from "./WorkspaceFilesView.tsx";

export { createWorkspaceFilesClient } from "./client.ts";
export { WorkspaceFilesView, type WorkspaceFilesViewProps } from "./WorkspaceFilesView.tsx";

export const workspaceFilesWebManifest = {
  pluginId: WORKSPACE_FILES_PLUGIN_ID,
  slot: "nav.projectViews" as const,
  viewId: "workspace-files",
  label: "Files",
  order: 20,
};

export interface WebPluginHostRegistrar {
  registerSlot(
    slotId: UiSlotId,
    entry: {
      id: string;
      pluginId: string;
      label: string;
      order?: number;
      component: ComponentType<WorkspaceFilesViewProps>;
    },
  ): Disposer;
}

export function registerWorkspaceFilesWebPlugin(host: WebPluginHostRegistrar): Disposer {
  return host.registerSlot(workspaceFilesWebManifest.slot, {
    id: workspaceFilesWebManifest.viewId,
    pluginId: workspaceFilesWebManifest.pluginId,
    label: workspaceFilesWebManifest.label,
    order: workspaceFilesWebManifest.order,
    component: WorkspaceFilesView,
  });
}
