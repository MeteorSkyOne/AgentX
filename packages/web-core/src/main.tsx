import { mountAgentXApp } from "./components/RootApp.tsx";

const el = document.getElementById("root");
if (el) {
  mountAgentXApp(el);
}
