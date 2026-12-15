import "@agentx/web-core/styles";
import { ensureAgentXSharedRuntimeReady, mountAgentXApp } from "@agentx/web-core";
import { getBuiltinWebPlugins } from "./builtinsWeb.ts";

void ensureAgentXSharedRuntimeReady();

const el = document.getElementById("root");
if (el) {
  mountAgentXApp(el, getBuiltinWebPlugins());
}
