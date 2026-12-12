import type { Disposer } from "@agentx/plugin-sdk";
import type { UiSlotId } from "@agentx/protocol";
import type { ComponentType } from "react";
import { SCHEDULED_TASKS_PLUGIN_ID } from "../schema.ts";
import { ScheduledTasksView, type ScheduledTasksViewProps } from "./ScheduledTasksView.tsx";

export { createScheduledTasksClient, type ScheduledTasksClient } from "./client.ts";
export { enqueueScheduleMutation, syncScheduleAuthScope } from "./queue.ts";
export { ScheduledTasksView, type ScheduledTasksViewProps } from "./ScheduledTasksView.tsx";

export const scheduledTasksWebManifest = {
  pluginId: SCHEDULED_TASKS_PLUGIN_ID,
  slot: "nav.projectViews" as const,
  viewId: "scheduled-tasks",
  label: "Schedules",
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
      component: ComponentType<ScheduledTasksViewProps>;
    },
  ): Disposer;
}

export function registerScheduledTasksWebPlugin(host: WebPluginHostRegistrar): Disposer {
  return host.registerSlot(scheduledTasksWebManifest.slot, {
    id: scheduledTasksWebManifest.viewId,
    pluginId: scheduledTasksWebManifest.pluginId,
    label: scheduledTasksWebManifest.label,
    order: scheduledTasksWebManifest.order,
    component: ScheduledTasksView,
  });
}
