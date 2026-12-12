import { registerExampleNotesWebPlugin } from "@agentx/plugin-example-notes/web";
import { registerTerminalWebPlugin } from "@agentx/plugin-terminal/web";
import { registerWorkspaceFilesWebPlugin } from "@agentx/plugin-workspace-files/web";
import { mountAgentXApp } from "@agentx/web-core";

const el = document.getElementById("root");
if (el) {
  mountAgentXApp(el, [
    registerWorkspaceFilesWebPlugin,
    registerTerminalWebPlugin,
    registerExampleNotesWebPlugin,
  ]);
}
