import type { Disposer } from "@agentx/plugin-sdk";
import type { UiSlotId } from "@agentx/protocol";
import type { ComponentType } from "react";
import { ROADMAP_PLUGIN_ID } from "../schema.ts";
import { RoadmapView, type RoadmapViewProps } from "./RoadmapView.tsx";

export { createRoadmapClient, type RoadmapClient } from "./client.ts";
export { enqueueRoadmapMutation, syncRoadmapAuthScope } from "./queue.ts";
export { RoadmapView, type RoadmapViewProps } from "./RoadmapView.tsx";

export const roadmapWebManifest = {
  pluginId: ROADMAP_PLUGIN_ID,
  slot: "nav.projectViews" as const,
  viewId: "roadmap",
  label: "Roadmap",
  order: 15,
};

export interface WebPluginHostRegistrar {
  registerSlot(
    slotId: UiSlotId,
    entry: {
      id: string;
      pluginId: string;
      label: string;
      order?: number;
      component: ComponentType<RoadmapViewProps>;
    },
  ): Disposer;
}

export function registerRoadmapWebPlugin(host: WebPluginHostRegistrar): Disposer {
  return host.registerSlot(roadmapWebManifest.slot, {
    id: roadmapWebManifest.viewId,
    pluginId: roadmapWebManifest.pluginId,
    label: roadmapWebManifest.label,
    order: roadmapWebManifest.order,
    component: RoadmapView,
  });
}
