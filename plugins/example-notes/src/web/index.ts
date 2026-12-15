import type { Disposer } from "@agentx/plugin-sdk";
import type { UiSlotId } from "@agentx/protocol";
import type { ComponentType } from "react";
import { NotesView, type NotesViewProps } from "./NotesView.tsx";

export { createNotesClient } from "./client.ts";
export { NotesView, type NotesViewProps } from "./NotesView.tsx";

export const exampleNotesWebManifest = {
  pluginId: "@agentx/plugin-example-notes",
  slot: "nav.projectViews" as const,
  viewId: "example-notes",
  label: "Notes",
  icon: "StickyNote",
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
      order?: number;
      component: ComponentType<NotesViewProps>;
    },
  ): Disposer;
}

export function registerExampleNotesWebPlugin(host: WebPluginHostRegistrar): Disposer {
  return host.registerSlot(exampleNotesWebManifest.slot, {
    id: exampleNotesWebManifest.viewId,
    pluginId: exampleNotesWebManifest.pluginId,
    label: exampleNotesWebManifest.label,
    icon: exampleNotesWebManifest.icon,
    order: exampleNotesWebManifest.order,
    component: NotesView,
  });
}
