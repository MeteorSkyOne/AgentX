import { registerExampleNotesWebPlugin } from "@agentx/plugin-example-notes/web";
import { mountAgentXApp } from "@agentx/web-core";

const el = document.getElementById("root");
if (el) {
  mountAgentXApp(el, [registerExampleNotesWebPlugin]);
}
