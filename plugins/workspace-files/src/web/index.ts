import type { Disposer } from "@agentx/plugin-sdk";
import type { UiSlotGroup, UiSlotId } from "@agentx/protocol";
import {
  registerWorkspaceBrowser,
  registerWorkspaceFileFetcher,
  subscribeWebAction,
  useAuthStore,
  useLayoutStore,
  useNavStore,
} from "@agentx/web-core";
import type { ComponentType } from "react";
import { WORKSPACE_FILES_PLUGIN_ID } from "../schema.ts";
import {
  FilesHeaderAction,
  FilesOverlayHost,
  WorkspaceQuickOpenPaletteItem,
} from "./FilesOverlayHost.tsx";
import { workspaceFilesUiActions } from "./state.ts";
import { WorkspaceFilesView } from "./WorkspaceFilesView.tsx";

export { createWorkspaceFilesClient } from "./client.ts";
export { FilesOverlayHost } from "./FilesOverlayHost.tsx";
export { WorkspaceFilesView, type WorkspaceFilesViewProps } from "./WorkspaceFilesView.tsx";

export const workspaceFilesWebManifest = {
  pluginId: WORKSPACE_FILES_PLUGIN_ID,
  slot: "nav.projectViews" as const,
  viewId: "workspace-files",
  label: "Files",
  order: 25,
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

export function registerWorkspaceFilesWebPlugin(host: WebPluginHostRegistrar): Disposer {
  workspaceFilesUiActions.setPluginBridgeActive(true);

  const disposers: Disposer[] = [
    host.registerSlot("nav.projectViews", {
      id: workspaceFilesWebManifest.viewId,
      pluginId: workspaceFilesWebManifest.pluginId,
      label: workspaceFilesWebManifest.label,
      icon: "FolderOpen",
      group: "tools",
      order: workspaceFilesWebManifest.order,
      props: { sidebarHidden: true },
      component: WorkspaceFilesView as ComponentType<Record<string, unknown>>,
    }),
    host.registerSlot("shell.overlays", {
      id: "workspace-files",
      pluginId: WORKSPACE_FILES_PLUGIN_ID,
      label: "Workspace Files",
      icon: "FolderOpen",
      order: 20,
      component: FilesOverlayHost as ComponentType<Record<string, unknown>>,
    }),
    host.registerSlot("conversation.headerActions", {
      id: "workspace-files-toggle",
      pluginId: WORKSPACE_FILES_PLUGIN_ID,
      label: "Workspace Files",
      icon: "FolderOpen",
      order: 20,
      component: FilesHeaderAction as ComponentType<Record<string, unknown>>,
    }),
    host.registerSlot("shell.commandPalette", {
      id: "workspace-files-quick-open",
      pluginId: WORKSPACE_FILES_PLUGIN_ID,
      label: "Quick Open File in Workspace",
      icon: "FileSearch",
      shortcut: "Cmd/Ctrl+P",
      order: 20,
      component: WorkspaceQuickOpenPaletteItem as ComponentType<Record<string, unknown>>,
    }),
    subscribeWebAction("workspace:openPath", (payload) => {
      workspaceFilesUiActions.requestOpenPath(payload);
      if (useNavStore.getState().activeViewId !== "workspace-files") {
        useLayoutStore.getState().setActiveOverlay("workspace-files");
      }
    }),
    subscribeWebAction("workspace:openDiff", (payload) => {
      workspaceFilesUiActions.requestOpenDiff(payload);
      if (useNavStore.getState().activeViewId !== "workspace-files") {
        useLayoutStore.getState().setActiveOverlay("workspace-files");
      }
    }),
    registerWorkspaceFileFetcher(async (workspaceId, filePath) => {
      const token = useAuthStore.getState().token;
      const url = `/api/plugins/workspace-files/workspaces/${encodeURIComponent(workspaceId)}/files/content?path=${encodeURIComponent(filePath)}`;
      const res = await fetch(url, {
        headers: token ? { authorization: `Bearer ${token}` } : undefined,
      });
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }
      return res.blob();
    }),
    registerWorkspaceBrowser(WorkspaceFilesView),
  ];

  return async () => {
    workspaceFilesUiActions.setPluginBridgeActive(false);
    for (const dispose of disposers.reverse()) {
      await dispose();
    }
  };
}
