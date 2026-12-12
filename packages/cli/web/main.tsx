import { registerExampleNotesWebPlugin } from "@agentx/plugin-example-notes/web";
import { registerRoadmapWebPlugin } from "@agentx/plugin-roadmap/web";
import { registerTerminalWebPlugin } from "@agentx/plugin-terminal/web";
import { registerWorkspaceFilesWebPlugin } from "@agentx/plugin-workspace-files/web";
import { mountAgentXApp } from "@agentx/web-core";

const el = document.getElementById("root");
if (el) {
  mountAgentXApp(el, [
    registerRoadmapWebPlugin,
    registerWorkspaceFilesWebPlugin,
    registerTerminalWebPlugin,
    registerExampleNotesWebPlugin,
  ]);
}
