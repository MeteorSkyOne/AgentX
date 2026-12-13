import { registerDiagramsWebPlugin } from "@agentx/plugin-diagrams/web";
import { registerExampleNotesWebPlugin } from "@agentx/plugin-example-notes/web";
import { registerMcpBridgeWebPlugin } from "@agentx/plugin-mcp-bridge/web";
import { registerMetricsWebPlugin } from "@agentx/plugin-metrics/web";
import { registerNotificationsWebPlugin } from "@agentx/plugin-notifications/web";
import { registerRoadmapWebPlugin } from "@agentx/plugin-roadmap/web";
import { registerScheduledTasksWebPlugin } from "@agentx/plugin-scheduled-tasks/web";
import { registerTerminalWebPlugin } from "@agentx/plugin-terminal/web";
import { registerWorkspaceFilesWebPlugin } from "@agentx/plugin-workspace-files/web";
import { mountAgentXApp } from "@agentx/web-core";

const el = document.getElementById("root");
if (el) {
  mountAgentXApp(el, [
    registerRoadmapWebPlugin,
    registerScheduledTasksWebPlugin,
    registerMetricsWebPlugin,
    registerNotificationsWebPlugin,
    registerDiagramsWebPlugin,
    registerMcpBridgeWebPlugin,
    registerWorkspaceFilesWebPlugin,
    registerTerminalWebPlugin,
    registerExampleNotesWebPlugin,
  ]);
}
