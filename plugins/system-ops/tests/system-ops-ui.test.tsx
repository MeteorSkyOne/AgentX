import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import {
  installDomTestEnvironment,
  stubFetch,
} from "../../../packages/web-core/tests/setup-dom.ts";
import type { SelfUpdateOverview, ServerSettings, ToolUpdatesOverview } from "../schema.ts";

installDomTestEnvironment();

let ReactMod: typeof import("react");
let rtl: typeof import("@testing-library/react/pure");
let userEventMod: typeof import("@testing-library/user-event");
let webCore: typeof import("@agentx/web-core");
let sysOpsWeb: typeof import("../src/web/index.ts");

beforeAll(async () => {
  ReactMod = await import("react");
  rtl = await import("@testing-library/react/pure");
  userEventMod = await import("@testing-library/user-event");
  webCore = await import("@agentx/web-core");
  sysOpsWeb = await import("../src/web/index.ts");
});

function createDefaultMockPayloads() {
  const serverSettings: ServerSettings = {
    organizationId: "org_1",
    listenIp: "127.0.0.1",
    listenPort: 3000,
    effectiveAddr: "127.0.0.1:3000",
    effectiveHttpAddr: "127.0.0.1:3000",
    restartRequired: false,
    runtimeCommands: {
      claude: "claude",
      codex: "codex",
      pi: "pi",
      agy: "agy",
    },
    maxConcurrentRuns: 4,
    tls: {
      enabled: false,
      listenPort: 8443,
      certFile: "",
      keyFile: "",
      certConfigured: false,
      keyConfigured: false,
    },
  };

  const toolUpdates: ToolUpdatesOverview = {
    settings: {
      autoEnabled: false,
      timeOfDay: "04:00",
      timezone: "UTC",
      claudeEnabled: true,
      codexEnabled: true,
      piEnabled: true,
      agyEnabled: true,
    },
    tools: [
      {
        tool: "claude" as const,
        displayName: "Claude Code",
        command: "claude",
        currentVersion: "2.1.0",
        latestVersion: "2.1.5",
        updateAvailable: true,
        state: "update_available" as const,
        activeRunCount: 0,
        runtimeResetPending: false,
      },
      {
        tool: "codex" as const,
        displayName: "Codex",
        command: "codex",
        state: "idle" as const,
        activeRunCount: 0,
        runtimeResetPending: false,
      },
      {
        tool: "pi" as const,
        displayName: "Pi",
        command: "pi",
        state: "idle" as const,
        activeRunCount: 0,
        runtimeResetPending: false,
      },
      {
        tool: "agy" as const,
        displayName: "Antigravity",
        command: "agy",
        state: "idle" as const,
        activeRunCount: 0,
        runtimeResetPending: false,
      },
    ],
  };

  const selfUpdate: SelfUpdateOverview = {
    settings: {
      proxyUrl: "",
      proxyCaFile: "",
      autoEnabled: false,
      timeOfDay: "04:00",
      timezone: "UTC",
      channel: "release" as const,
    },
    status: {
      currentVersion: "2.0.0",
      latestVersion: "v2.0.1",
      updateAvailable: true,
      state: "update_available" as const,
      restartRequired: false,
      channel: "release" as const,
    },
  };

  return { serverSettings, toolUpdates, selfUpdate };
}

describe("@agentx/plugin-system-ops UI (TDD)", () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    webCore.useSlotStore.getState().clear();
  });

  test("registers settings.sections slot and disposes cleanly", async () => {
    const dispose = sysOpsWeb.registerSystemOpsWebPlugin({
      registerSlot: (slotId, entry) => webCore.useSlotStore.getState().register(slotId, entry),
    });

    const entries = webCore.useSlotStore.getState().getSlot("settings.sections");
    expect(entries.map((e) => ({ id: e.id, label: e.label }))).toEqual([
      { id: "system-ops", label: "System & Updates" },
    ]);

    await dispose();
    expect(webCore.useSlotStore.getState().getSlot("settings.sections")).toEqual([]);
  });

  test("renders empty state without token/orgId and permission message on 403", async () => {
    const empty = rtl.render(ReactMod.createElement(sysOpsWeb.SystemOpsView, { token: null }));
    expect(empty.getByTestId("system-ops-view").textContent).toContain("Select an organization");
    empty.unmount();

    globalThis.fetch = stubFetch(async () =>
      Response.json({ error: "instance admin required" }, { status: 403 }),
    );

    const forbidden = rtl.render(
      ReactMod.createElement(sysOpsWeb.SystemOpsView, { token: "tok", orgId: "org_1" }),
    );
    await rtl.waitFor(() => {
      expect(forbidden.getByTestId("system-ops-view").textContent).toContain(
        "Instance administrator",
      );
    });
  });

  test("manages server/TLS settings, port conflict validation, restart, tool updates, and self-update", async () => {
    const user = userEventMod.default.setup({ document: globalThis.document });
    const state = createDefaultMockPayloads();
    const calls: Array<{ method: string; path: string; body?: unknown }> = [];
    const saved = (suffix: string) =>
      calls.find((call) => call.method === "PUT" && call.path.endsWith(suffix))?.body;

    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const pathname = new URL(url, "http://localhost").pathname;
      const method = (init?.method ?? "GET").toUpperCase();
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ method, path: pathname, body });

      if (pathname.endsWith("/server-settings") && method === "GET") {
        return Response.json(state.serverSettings);
      }
      if (pathname.endsWith("/server-settings") && method === "PUT") {
        const b = body as Record<string, unknown>;
        const tls = b.tls as Record<string, unknown>;
        state.serverSettings = {
          ...state.serverSettings,
          listenIp: String(b.listenIp),
          listenPort: Number(b.listenPort),
          effectiveHttpAddr: `${b.listenIp}:${b.listenPort}`,
          effectiveHttpsAddr: tls.enabled ? `${b.listenIp}:${tls.listenPort}` : undefined,
          restartRequired: true,
          maxConcurrentRuns: Number(b.maxConcurrentRuns ?? 4),
          tls: {
            enabled: Boolean(tls.enabled),
            listenPort: Number(tls.listenPort),
            certFile: String(tls.certFile ?? ""),
            keyFile: String(tls.keyFile ?? ""),
            certConfigured: Boolean(tls.certPem || tls.certFile),
            keyConfigured: Boolean(tls.keyPem || tls.keyFile),
          },
        };
        return Response.json(state.serverSettings);
      }
      if (pathname.endsWith("/server-settings/restart") && method === "POST") {
        return Response.json({ restarting: true });
      }
      if (pathname.endsWith("/tool-updates") && method === "GET") {
        return Response.json(state.toolUpdates);
      }
      if (pathname.endsWith("/tool-updates/settings") && method === "PUT") {
        state.toolUpdates = {
          ...state.toolUpdates,
          settings: { ...state.toolUpdates.settings, ...(body as Record<string, unknown>) },
        };
        return Response.json(state.toolUpdates);
      }
      if (pathname.endsWith("/tool-updates/check") && method === "POST") {
        return Response.json(state.toolUpdates);
      }
      if (pathname.endsWith("/tool-updates/update") && method === "POST") {
        state.toolUpdates = {
          ...state.toolUpdates,
          tools: state.toolUpdates.tools.map((t) =>
            t.tool === "claude"
              ? { ...t, state: "up_to_date" as const, runtimeResetPending: true }
              : t,
          ),
        };
        return Response.json(state.toolUpdates);
      }
      if (pathname.endsWith("/self-update") && method === "GET") {
        return Response.json(state.selfUpdate);
      }
      if (pathname.endsWith("/self-update/settings") && method === "PUT") {
        state.selfUpdate = {
          ...state.selfUpdate,
          settings: { ...state.selfUpdate.settings, ...(body as Record<string, unknown>) },
        };
        return Response.json(state.selfUpdate);
      }
      if (pathname.endsWith("/self-update/check") && method === "POST") {
        return Response.json(state.selfUpdate);
      }
      if (pathname.endsWith("/self-update/update") && method === "POST") {
        state.selfUpdate = {
          ...state.selfUpdate,
          status: {
            ...state.selfUpdate.status,
            updateAvailable: false,
            restartRequired: false,
            state: "updated",
            message: "Installed v2.0.1. AgentX is restarting automatically.",
          },
        };
        return Response.json(state.selfUpdate);
      }
      return Response.json({ error: "not found" }, { status: 404 });
    }) as typeof fetch;

    const view = rtl.render(
      ReactMod.createElement(sysOpsWeb.SystemOpsView, { token: "tok_admin", orgId: "org_1" }),
    );

    await rtl.waitFor(() => {
      expect(view.getByDisplayValue("127.0.0.1")).toBeTruthy();
      expect(view.getByText(/Claude Code/)).toBeTruthy();
    });

    // Enable HTTPS and test port conflict validation
    const httpsSwitch = view.getByRole("switch", { name: "Enable HTTPS" });
    await user.click(httpsSwitch);
    const httpPortInput = view.getByLabelText("HTTP port");
    await user.clear(httpPortInput);
    await user.type(httpPortInput, "8443");
    expect(view.getByText(/HTTP and HTTPS ports must be different/i)).toBeTruthy();

    // Fix HTTP port and enter PEMs (both file upload and textarea) + edit paths/commands
    const listenIpInput = view.getByLabelText("Listen IP");
    await user.clear(listenIpInput);
    await user.type(listenIpInput, "0.0.0.0");
    await user.clear(httpPortInput);
    await user.type(httpPortInput, "8080");
    await user.clear(view.getByLabelText("HTTPS port"));
    await user.type(view.getByLabelText("HTTPS port"), "9443");
    await user.type(view.getByLabelText("Certificate path"), "/etc/agentx/cert.pem");
    await user.type(view.getByLabelText("Private key path"), "/etc/agentx/key.pem");
    await user.clear(view.getByLabelText("claude executable"));
    await user.type(view.getByLabelText("claude executable"), "/usr/local/bin/claude");
    await user.clear(view.getByLabelText("Max concurrent runs"));
    await user.type(view.getByLabelText("Max concurrent runs"), "6");

    const certFile = new File(
      ["-----BEGIN CERTIFICATE-----\nCERT\n-----END CERTIFICATE-----"],
      "cert.pem",
      { type: "text/plain" },
    );
    const keyFile = new File(
      ["-----BEGIN PRIVATE KEY-----\nKEY\n-----END PRIVATE KEY-----"],
      "key.pem",
      { type: "text/plain" },
    );
    await user.upload(view.getByLabelText("Upload certificate PEM"), certFile);
    await user.upload(view.getByLabelText("Upload private key PEM"), keyFile);
    const certPem = await certFile.text();
    const keyPem = await keyFile.text();
    const certBox = view.getByLabelText("Certificate PEM");
    const keyBox = view.getByLabelText("Private key PEM");
    await rtl.waitFor(() => {
      expect(certBox).toHaveProperty("value", certPem);
      expect(keyBox).toHaveProperty("value", keyPem);
    });
    const editedCert = certPem.replace("\nCERT\n", "\nEDITED_CERT\n");
    const editedKey = keyPem.replace("\nKEY\n", "\nEDITED_KEY\n");
    rtl.fireEvent.change(certBox, { target: { value: editedCert } });
    rtl.fireEvent.change(keyBox, { target: { value: editedKey } });

    await user.click(view.getByTestId("system-ops-save-server-btn"));
    await rtl.waitFor(() => {
      expect(saved("/server-settings")).toMatchObject({
        listenIp: "0.0.0.0",
        listenPort: 8080,
        maxConcurrentRuns: 6,
        runtimeCommands: { claude: "/usr/local/bin/claude" },
        tls: {
          enabled: true,
          listenPort: 9443,
          certFile: "/etc/agentx/cert.pem",
          keyFile: "/etc/agentx/key.pem",
          certPem: editedCert,
          keyPem: editedKey,
        },
      });
    });

    await user.click(view.getByTestId("system-ops-restart-btn"));
    await rtl.waitFor(() => {
      expect(
        calls.some((c) => c.path.endsWith("/server-settings/restart") && c.method === "POST"),
      ).toBe(true);
    });

    // Tool updates actions (exercise all fields & toggles)
    await user.click(view.getByRole("switch", { name: "Enable automatic runtime updates" }));
    const toolTime = view.getByLabelText("Daily time", {
      selector: "#system-ops-tool-time",
    });
    await user.clear(toolTime);
    await user.type(toolTime, "05:30");
    const toolTz = view.getByLabelText("Timezone", {
      selector: "#system-ops-tool-tz",
    });
    await user.clear(toolTz);
    await user.type(toolTz, "Asia/Shanghai");
    await user.click(view.getByLabelText("Update Claude Code"));
    await user.click(view.getByLabelText("Update Codex"));
    await user.click(view.getByLabelText("Update Pi"));
    await user.click(view.getByLabelText("Update Antigravity"));
    await user.click(view.getByTestId("system-ops-tool-save-btn"));
    await user.click(view.getByTestId("system-ops-tool-check-btn"));
    await user.click(view.getByTestId("system-ops-tool-update-btn"));
    await rtl.waitFor(() => {
      expect(saved("/tool-updates/settings")).toMatchObject({
        autoEnabled: true,
        timeOfDay: "05:30",
        timezone: "Asia/Shanghai",
        claudeEnabled: false,
        codexEnabled: false,
        piEnabled: false,
        agyEnabled: false,
      });
      expect(calls.some((c) => c.path.endsWith("/tool-updates/check") && c.method === "POST")).toBe(
        true,
      );
      expect(
        calls.some((c) => c.path.endsWith("/tool-updates/update") && c.method === "POST"),
      ).toBe(true);
    });

    // Self-update actions (exercise all fields)
    await user.click(view.getByRole("switch", { name: "Enable automatic AgentX updates" }));
    const selfTime = view.getByLabelText("Daily time", {
      selector: "#system-ops-self-time",
    });
    await user.clear(selfTime);
    await user.type(selfTime, "06:15");
    const selfTz = view.getByLabelText("Timezone", {
      selector: "#system-ops-self-tz",
    });
    await user.clear(selfTz);
    await user.type(selfTz, "Europe/Paris");
    await user.selectOptions(view.getByLabelText("Channel"), "dev");
    await user.type(view.getByLabelText("Proxy URL"), "http://127.0.0.1:7890");
    await user.type(view.getByLabelText("Additional CA certificate file (PEM)"), "/etc/ssl/ca.pem");
    await user.click(view.getByTestId("system-ops-self-save-btn"));
    await user.click(view.getByTestId("system-ops-self-check-btn"));
    await user.click(view.getByTestId("system-ops-self-update-btn"));
    await rtl.waitFor(() => {
      expect(view.getByTestId("system-ops-self-card").textContent).toContain(
        "Installed v2.0.1. AgentX is restarting automatically.",
      );
      expect(view.getByTestId("system-ops-self-card").textContent).not.toContain(
        "restart required",
      );
      expect(saved("/self-update/settings")).toMatchObject({
        autoEnabled: true,
        timeOfDay: "06:15",
        timezone: "Europe/Paris",
        channel: "dev",
        proxyUrl: "http://127.0.0.1:7890",
        proxyCaFile: "/etc/ssl/ca.pem",
      });
      expect(calls.some((c) => c.path.endsWith("/self-update/check") && c.method === "POST")).toBe(
        true,
      );
      expect(calls.some((c) => c.path.endsWith("/self-update/update") && c.method === "POST")).toBe(
        true,
      );
    });
  });

  test("renders API error alerts for load failure and mutation failures", async () => {
    const user = userEventMod.default.setup({ document: globalThis.document });
    const state = createDefaultMockPayloads();

    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const pathname = new URL(url, "http://localhost").pathname;
      const method = (init?.method ?? "GET").toUpperCase();
      if (method !== "GET") {
        return Response.json({ message: `Rejected ${method} ${pathname}` }, { status: 500 });
      }
      if (pathname.endsWith("/server-settings")) return Response.json(state.serverSettings);
      if (pathname.endsWith("/tool-updates")) return Response.json(state.toolUpdates);
      if (pathname.endsWith("/self-update")) return Response.json(state.selfUpdate);
      return Response.json({ error: "boom" }, { status: 500 });
    }) as typeof fetch;

    const view = rtl.render(
      ReactMod.createElement(sysOpsWeb.SystemOpsView, { token: "tok_admin", orgId: "org_1" }),
    );
    await rtl.waitFor(() => {
      expect(view.getByDisplayValue("127.0.0.1")).toBeTruthy();
    });

    const actions = [
      ["server", "save-server", "PUT", "server-settings"],
      ["server", "restart", "POST", "server-settings/restart"],
      ["tools", "tool-save", "PUT", "tool-updates/settings"],
      ["tools", "tool-check", "POST", "tool-updates/check"],
      ["tools", "tool-update", "POST", "tool-updates/update"],
      ["self", "self-save", "PUT", "self-update/settings"],
      ["self", "self-check", "POST", "self-update/check"],
      ["self", "self-update", "POST", "self-update/update"],
    ] as const;
    for (const [section, action, method, endpoint] of actions) {
      const card = rtl.within(view.getByTestId(`system-ops-${section}-card`));
      await user.click(card.getByTestId(`system-ops-${action}-btn`));
      await rtl.waitFor(() =>
        expect(card.getByRole("alert").textContent).toContain(
          `Rejected ${method} /api/plugins/system-ops/orgs/org_1/${endpoint}`,
        ),
      );
    }
    view.unmount();

    // Non-403 initial load failure
    globalThis.fetch = stubFetch(async () =>
      Response.json({ error: "server exploded" }, { status: 500 }),
    );
    const failedLoad = rtl.render(
      ReactMod.createElement(sysOpsWeb.SystemOpsView, { token: "tok_admin", orgId: "org_1" }),
    );
    await rtl.waitFor(() => {
      expect(failedLoad.getByRole("alert").textContent).toContain("server exploded");
    });
  });
});
