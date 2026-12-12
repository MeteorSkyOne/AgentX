import type { Disposer } from "@agentx/plugin-sdk";
import type { UiSlotId } from "@agentx/protocol";
import type { ComponentType } from "react";
import { METRICS_PLUGIN_ID } from "../schema.ts";
import { MetricsView, type MetricsViewProps } from "./MetricsView.tsx";

export { createMetricsClient, type MetricsClient } from "./client.ts";
export {
  computeOverviewStats,
  formatCost,
  formatInteger,
  formatMilliseconds,
  formatPercent,
  formatTimestamp,
  formatTPS,
  providerLabel,
  scopeLabel,
} from "./format.ts";
export { MetricsTable, type MetricsTableProps } from "./MetricsTable.tsx";
export { MetricsView, type MetricsViewProps } from "./MetricsView.tsx";

export const metricsWebManifest = {
  pluginId: METRICS_PLUGIN_ID,
  slot: "nav.projectViews" as const,
  viewId: "metrics",
  label: "Metrics",
  order: 35,
};

export interface WebPluginHostRegistrar {
  registerSlot(
    slotId: UiSlotId,
    entry: {
      id: string;
      pluginId: string;
      label: string;
      order?: number;
      component: ComponentType<MetricsViewProps>;
    },
  ): Disposer;
}

export function registerMetricsWebPlugin(host: WebPluginHostRegistrar): Disposer {
  return host.registerSlot(metricsWebManifest.slot, {
    id: metricsWebManifest.viewId,
    pluginId: metricsWebManifest.pluginId,
    label: metricsWebManifest.label,
    order: metricsWebManifest.order,
    component: MetricsView,
  });
}
