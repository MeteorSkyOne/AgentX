import json
import os
import subprocess

from ui import BINARY


def install(tmp_dir):
    # Install a real external plugin with configJsonSchema + web/entry.js via compiled `agentx plugin install`
    src_ext_dir = os.path.join(tmp_dir, "src-ext-widget")
    os.makedirs(os.path.join(src_ext_dir, "web"), exist_ok=True)
    with open(os.path.join(src_ext_dir, "index.js"), "w", encoding="utf-8") as f:
        f.write(
            """export default {
  manifest: {
    id: "e2e-ext-widget",
    name: "E2E External Widget",
    version: "1.0.0",
    description: "External plugin installed via CLI for Chromium E2E",
    engineVersion: "^2.0.0",
    mode: "in-process",
    provides: [],
    inject: { required: [], optional: [] },
    permissions: ["events:subscribe"],
    entry: { web: "web/entry.js" },
    configJsonSchema: {
      type: "object",
      additionalProperties: false,
      required: ["greeting"],
      properties: {
        greeting: { type: "string", title: "Greeting", minLength: 1 },
        retries: { type: "integer", title: "Retries", minimum: 0, maximum: 5 },
        rank: { type: "integer", title: "Rank", enum: [1, 2, 3] },
        emptyValue: { type: "string", title: "EmptyValue", enum: ["x", ""] },
        enableFeature: { type: "boolean", title: "Enable Feature" }
      }
    }
  },
  setup(ctx) {
    ctx.events.on("plugin.state_changed", async (e) => {
      if (e && e.pluginId === ctx.pluginId && e.state === "active") {
        await Bun.sleep(300);
      }
    });
  }
};
"""
        )
    with open(os.path.join(src_ext_dir, "web", "entry.js"), "w", encoding="utf-8") as f:
        f.write(
            """export function setupWeb(host) {
  const React = window.__AGENTX_SHARED__.React;
  window.__extMounts = (window.__extMounts || 0) + 1;
  window.__extLastHost = host;
  const deferredReady = new Promise((done) => { window.__extFinishLateTask = done; });
  deferredReady.then(() => {
    host.registerSlot("nav.projectViews", {
      id: "deferred-late-view",
      pluginId: "e2e-ext-widget",
      label: "Deferred Late",
      order: 95,
      component: () => React.createElement("div", null, "Deferred"),
    });
  });
  const Page = () => React.createElement("div", { "data-testid": "ext-widget-page" }, "External Widget Loaded");
  const Section = () => React.createElement("div", { "data-testid": "ext-widget-settings-body" }, "External Settings Active");
  const d1 = host.registerSlot("nav.projectViews", {
    id: "e2e-ext-widget-view",
    pluginId: "e2e-ext-widget",
    label: "Ext Widget",
    order: 90,
    component: Page,
  });
  const d2 = host.registerSlot("settings.sections", {
    id: "ext-widget-section",
    pluginId: "e2e-ext-widget",
    label: "Ext Widget Settings",
    order: 50,
    component: Section,
  });
  return () => { d1(); d2(); };
}
"""
        )

    install_res = subprocess.run(
        [BINARY, "plugin", "install", src_ext_dir, "--data-dir", tmp_dir, "--json"],
        cwd=tmp_dir,
        capture_output=True,
        text=True,
        timeout=15,
    )
    assert install_res.returncode == 0, f"agentx plugin install failed: {install_res.stderr}"
    installed_meta = json.loads(install_res.stdout)
    assert installed_meta["id"] == "e2e-ext-widget" and installed_meta["source"] == "local"

    # Also install a scoped plugin (@test/demo) via compiled `agentx plugin install`
    src_scoped_dir = os.path.join(tmp_dir, "src-scoped-demo")
    os.makedirs(src_scoped_dir, exist_ok=True)
    with open(os.path.join(src_scoped_dir, "index.js"), "w", encoding="utf-8") as f:
        f.write(
            """export default {
  manifest: {
    id: "@test/demo",
    name: "Scoped Demo Plugin",
    version: "1.0.0",
    engineVersion: "^2.0.0",
    mode: "in-process",
    provides: [],
    inject: { required: [], optional: [] },
    permissions: [],
    configJsonSchema: {
      type: "object",
      properties: { greeting: { type: "string", title: "Greeting" } }
    }
  },
  setup() {}
};
"""
        )
    scoped_inst = subprocess.run(
        [BINARY, "plugin", "install", src_scoped_dir, "--data-dir", tmp_dir, "--json"],
        cwd=tmp_dir,
        capture_output=True,
        text=True,
        timeout=15,
    )
    assert scoped_inst.returncode == 0, f"scoped plugin install failed: {scoped_inst.stderr}"
