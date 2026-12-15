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
  type MetricsOverviewStats,
  providerLabel,
  scopeLabel,
} from "./format.ts";
export { MetricsAgentCards, type MetricsAgentCardsProps } from "./MetricsAgentCards.tsx";
export { MetricsRunsTable, type MetricsRunsTableProps } from "./MetricsRunsTable.tsx";
export { MetricsSummaryCards, type MetricsSummaryCardsProps } from "./MetricsSummaryCards.tsx";
export { MetricsTable, type MetricsTableProps } from "./MetricsTable.tsx";
export { MetricsView, type MetricsViewProps } from "./MetricsView.tsx";

export const metricsWebManifest = {
  pluginId: METRICS_PLUGIN_ID,
  slot: "nav.projectViews" as const,
  viewId: "metrics",
  label: "Metrics",
  icon: "BarChart3",
  order: 35,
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
      component: ComponentType<MetricsViewProps>;
    },
  ): Disposer;
}

export function registerMetricsWebPlugin(host: WebPluginHostRegistrar): Disposer {
  return host.registerSlot(metricsWebManifest.slot, {
    id: metricsWebManifest.viewId,
    pluginId: metricsWebManifest.pluginId,
    label: metricsWebManifest.label,
    icon: metricsWebManifest.icon,
    order: metricsWebManifest.order,
    component: MetricsView,
  });
}
