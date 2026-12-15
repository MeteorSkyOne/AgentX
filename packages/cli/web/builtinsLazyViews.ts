import { type ComponentType, createElement, lazy, type ReactNode, Suspense } from "react";

function LazySlotFrame({ label, children }: { label: string; children?: ReactNode }) {
  return createElement(
    Suspense,
    {
      fallback: createElement(
        "div",
        { className: "p-4 text-xs text-muted-foreground" },
        `Loading ${label}…`,
      ),
    },
    children,
  );
}

const LazyRoadmapComp = lazy(() =>
  import("@agentx/plugin-roadmap/web").then((m) => ({ default: m.RoadmapView })),
);
export function LazyRoadmapView(props: Record<string, unknown>) {
  return createElement(LazySlotFrame, { label: "Roadmap" }, createElement(LazyRoadmapComp, props));
}

const LazyScheduledTasksComp = lazy(() =>
  import("@agentx/plugin-scheduled-tasks/web").then((m) => ({ default: m.ScheduledTasksView })),
);
export function LazyScheduledTasksView(props: Record<string, unknown>) {
  return createElement(
    LazySlotFrame,
    { label: "Schedules" },
    createElement(LazyScheduledTasksComp, props),
  );
}

const LazyMetricsComp = lazy(() =>
  import("@agentx/plugin-metrics/web").then((m) => ({ default: m.MetricsView })),
);
export function LazyMetricsView(props: Record<string, unknown>) {
  return createElement(LazySlotFrame, { label: "Metrics" }, createElement(LazyMetricsComp, props));
}

const LazyNotificationsComp = lazy(() =>
  import("@agentx/plugin-notifications/web").then((m) => ({ default: m.NotificationsView })),
);
export function LazyNotificationsView(props: Record<string, unknown>) {
  return createElement(
    LazySlotFrame,
    { label: "Notifications" },
    createElement(LazyNotificationsComp, props),
  );
}

const LazyDiagramsComp = lazy(() =>
  import("@agentx/plugin-diagrams/web").then((m) => ({ default: m.DiagramsView })),
);
export function LazyDiagramsView(props: Record<string, unknown>) {
  return createElement(
    LazySlotFrame,
    { label: "Diagrams" },
    createElement(LazyDiagramsComp, props),
  );
}

const LazyDiagramCodeBlockComp = lazy(() =>
  import("@agentx/plugin-diagrams/web").then((m) => ({ default: m.DiagramCodeBlock })),
);
export function LazyDiagramCodeBlock(props: Record<string, unknown>) {
  return createElement(
    LazySlotFrame,
    { label: "Diagram" },
    createElement(LazyDiagramCodeBlockComp as ComponentType<Record<string, unknown>>, props),
  );
}

const LazyMcpBridgeComp = lazy(() =>
  import("@agentx/plugin-mcp-bridge/web").then((m) => ({ default: m.McpBridgeView })),
);
export function LazyMcpBridgeView(props: Record<string, unknown>) {
  return createElement(LazySlotFrame, { label: "MCP" }, createElement(LazyMcpBridgeComp, props));
}

const LazyNotesComp = lazy(() =>
  import("@agentx/plugin-example-notes/web").then((m) => ({ default: m.NotesView })),
);
export function LazyNotesView(props: Record<string, unknown>) {
  return createElement(LazySlotFrame, { label: "Notes" }, createElement(LazyNotesComp, props));
}

const LazySystemOpsComp = lazy(() =>
  import("@agentx/plugin-system-ops/web").then((m) => ({ default: m.SystemOpsView })),
);
export function LazySystemOpsView(props: Record<string, unknown>) {
  return createElement(
    LazySlotFrame,
    { label: "System & Updates" },
    createElement(LazySystemOpsComp, props),
  );
}
