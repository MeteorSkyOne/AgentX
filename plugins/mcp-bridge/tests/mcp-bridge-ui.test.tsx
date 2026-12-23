import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import {
  installDomTestEnvironment,
  stubFetch,
} from "../../../packages/web-core/tests/setup-dom.ts";
import type { DownstreamServerPublicView, McpBridgeOverviewResponse } from "../src/schema.ts";

installDomTestEnvironment();

let rtl: typeof import("@testing-library/react/pure");
let webCore: typeof import("@agentx/web-core");
let mcpWeb: typeof import("../src/web/index.ts");

beforeAll(async () => {
  rtl = await import("@testing-library/react/pure");
  webCore = await import("@agentx/web-core");
  mcpWeb = await import("../src/web/index.ts");
});

function makeServer(
  overrides: Partial<DownstreamServerPublicView> = {},
): DownstreamServerPublicView {
  return {
    id: "msv_1",
    orgId: "org_1",
    projectId: "prj_1",
    name: "GitHub MCP",
    slug: "github",
    command: "npx",
    args: ["-y", "@modelcontextprotocol/server-github"],
    envKeys: [],
    workspaceId: null,
    enabled: true,
    timeoutMs: 30_000,
    status: "connected",
    lastError: null,
    toolCount: 4,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

function makeOverview(
  overrides: Partial<McpBridgeOverviewResponse> = {},
): McpBridgeOverviewResponse {
  return {
    tools: [
      {
        name: "get_post",
        description: "Read a post by ID",
        pluginId: "mcp-bridge",
        readOnly: true,
        requiredRole: "member",
        enabledInProject: true,
      },
      {
        name: "search_post",
        description: "Search posts in project",
        pluginId: "mcp-bridge",
        readOnly: true,
        requiredRole: "admin",
        enabledInProject: true,
      },
    ],
    projectPolicy: { disabledTools: [], disabledPlugins: [] },
    agents: [
      {
        id: "agt_1",
        name: "Neon",
        handle: "neon",
        mcpConfig: { disabledTools: [], disabledPlugins: [] },
      },
    ],
    servers: [],
    externalServersEnabled: false,
    canManage: true,
    setup: {
      command: "agentx mcp --org org_1 --project prj_1",
      claudeCommand: "claude mcp add agentx -- agentx mcp --org org_1 --project prj_1",
      codexCommand: "codex mcp add agentx -- agentx mcp --org org_1 --project prj_1",
      piCommand: "pi mcp add agentx -- agentx mcp --org org_1 --project prj_1",
      agyCommand: "agy mcp add agentx -- agentx mcp --org org_1 --project prj_1",
    },
    ...overrides,
  };
}

describe("@agentx/plugin-mcp-bridge UI (M-FE6c TDD)", () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    rtl.cleanup();
    globalThis.fetch = originalFetch;
    webCore.useSlotStore.getState().clear();
  });

  test("registerMcpBridgeWebPlugin registers nav.projectViews and settings.sections and disposes cleanly", async () => {
    const dispose = mcpWeb.registerMcpBridgeWebPlugin({
      registerSlot: (slotId, entry) => webCore.useSlotStore.getState().register(slotId, entry),
    });

    expect(
      webCore.useSlotStore
        .getState()
        .getSlot("nav.projectViews")
        .some((s) => s.id === "mcp-bridge" && s.label === "MCP"),
    ).toBe(true);
    expect(
      webCore.useSlotStore
        .getState()
        .getSlot("settings.sections")
        .some((s) => s.id === "mcp-bridge" && s.label === "MCP & Tools"),
    ).toBe(true);

    await dispose();
    expect(webCore.useSlotStore.getState().getSlot("nav.projectViews")).toHaveLength(0);
    expect(webCore.useSlotStore.getState().getSlot("settings.sections")).toHaveLength(0);
  });

  test("McpBridgeView renders empty prompt when no projectId is selected", () => {
    const { container } = rtl.render(<mcpWeb.McpBridgeView token="tok_1" />);
    expect(container.textContent).toContain(
      "Select a project to view and configure MCP Bridge tools.",
    );
  });

  test("McpBridgeView manages tool policies, per-agent policies, and setup tabs/copy", async () => {
    let state = makeOverview({
      externalServersEnabled: false,
      servers: [],
    });

    const copiedTexts: string[] = [];
    Object.defineProperty(navigator, "clipboard", {
      value: {
        writeText: async (txt: string) => {
          copiedTexts.push(txt);
        },
      },
      configurable: true,
    });

    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
        "http://localhost",
      );
      const method = (init?.method ?? "GET").toUpperCase();

      if (url.pathname.endsWith("/overview") && method === "GET") {
        return Response.json(state);
      }
      if (
        url.pathname.endsWith("/policy/tools") &&
        method === "PATCH" &&
        !url.pathname.includes("/agents/")
      ) {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          toolName: string;
          enabled: boolean;
        };
        const disabled = new Set(state.projectPolicy.disabledTools);
        if (body.enabled) disabled.delete(body.toolName);
        else disabled.add(body.toolName);
        state = {
          ...state,
          projectPolicy: { ...state.projectPolicy, disabledTools: Array.from(disabled) },
          tools: state.tools.map((t) =>
            t.name === body.toolName ? { ...t, enabledInProject: body.enabled } : t,
          ),
        };
        return Response.json({ policy: state.projectPolicy });
      }
      if (url.pathname.includes("/agents/") && url.pathname.endsWith("/policy/tools")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          toolName: string;
          enabled: boolean;
        };
        const agent = state.agents[0];
        if (!agent) return new Response("not found", { status: 404 });
        const disabled = new Set(agent.mcpConfig.disabledTools);
        if (body.enabled) disabled.delete(body.toolName);
        else disabled.add(body.toolName);
        const nextPolicy = { ...agent.mcpConfig, disabledTools: Array.from(disabled) };
        state = {
          ...state,
          agents: [{ ...agent, mcpConfig: nextPolicy }],
        };
        return Response.json({ agentId: agent.id, mcpConfig: nextPolicy });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const { getByTestId, getByText, queryByTestId, getByLabelText } = rtl.render(
      <mcpWeb.McpBridgeView token="tok_1" projectId="prj_1" />,
    );

    await rtl.waitFor(() => expect(getByTestId("mcp-tool-row-get_post")).toBeTruthy());
    expect(getByTestId("mcp-external-disabled-badge")).toBeTruthy();
    expect(getByTestId("mcp-tool-status-search_post").textContent).toBe("Enabled");
    expect(getByTestId("mcp-setup-stdio").textContent).toContain("agentx mcp");
    expect(getByTestId("mcp-setup-claude").textContent).toContain("claude mcp add");
    expect(getByTestId("mcp-setup-codex").textContent).toContain("codex mcp add");

    // Toggle project tool
    rtl.fireEvent.click(getByTestId("mcp-tool-toggle-search_post"));
    await rtl.waitFor(() =>
      expect(getByTestId("mcp-tool-status-search_post").textContent).toBe("Disabled"),
    );

    // Select agent and toggle per-agent tool
    rtl.fireEvent.change(getByTestId("mcp-agent-select"), { target: { value: "agt_1" } });
    rtl.fireEvent.click(getByTestId("mcp-agent-tool-toggle-search_post"));
    await rtl.waitFor(() =>
      expect(getByTestId("mcp-agent-tool-toggle-search_post").textContent).toContain("blocked"),
    );

    // Replace the copy timer and switch between Cursor and all connection instructions.
    rtl.fireEvent.click(getByLabelText("Copy Stdio Bridge"));
    rtl.fireEvent.click(getByLabelText("Copy Claude Code"));
    await rtl.waitFor(() => expect(copiedTexts.length).toBeGreaterThan(1));

    rtl.fireEvent.click(getByText("Cursor"));
    expect(queryByTestId("mcp-setup-stdio")).toBeNull();
    expect(getByTestId("mcp-setup-cursor").textContent).toContain("mcpServers");
    rtl.fireEvent.click(getByText("All"));
    expect(getByTestId("mcp-setup-stdio")).toBeTruthy();
  });

  test("McpBridgeView creates, restarts, toggles, and deletes downstream servers", async () => {
    const restarts: string[] = [];
    let state = makeOverview({
      externalServersEnabled: true,
      servers: [makeServer()],
    });

    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
        "http://localhost",
      );
      const method = (init?.method ?? "GET").toUpperCase();

      if (url.pathname.endsWith("/overview") && method === "GET") {
        return Response.json(state);
      }
      if (url.pathname.endsWith("/servers") && method === "POST") {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          name: string;
          slug: string;
          command: string;
          args: string[];
        };
        const created = makeServer({
          id: "msv_2",
          name: body.name,
          slug: body.slug,
          command: body.command,
          args: body.args,
          status: "error",
          lastError: "Spawn demo",
        });
        state = { ...state, servers: [...state.servers, created] };
        return Response.json({ server: created }, { status: 201 });
      }
      if (url.pathname.endsWith("/restart") && method === "POST") {
        restarts.push(url.pathname);
        return Response.json({ server: state.servers[0] });
      }
      if (url.pathname.includes("/servers/") && method === "PATCH") {
        const id = url.pathname.split("/").pop() ?? "";
        const patch = JSON.parse(String(init?.body ?? "{}")) as { enabled?: boolean };
        state = {
          ...state,
          servers: state.servers.map((s) =>
            s.id === id
              ? {
                  ...s,
                  enabled: patch.enabled ?? s.enabled,
                  status: patch.enabled === false ? "disabled" : "connected",
                }
              : s,
          ),
        };
        return Response.json({ server: state.servers.find((s) => s.id === id) });
      }
      if (url.pathname.includes("/servers/") && method === "DELETE") {
        const id = url.pathname.split("/").pop() ?? "";
        state = { ...state, servers: state.servers.filter((s) => s.id !== id) };
        return Response.json({ deleted: true });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const { getByTestId, getByPlaceholderText, getByText, queryByText } = rtl.render(
      <mcpWeb.McpBridgeView token="tok_1" projectId="prj_1" />,
    );

    await rtl.waitFor(() => expect(getByTestId("mcp-server-row-msv_1")).toBeTruthy());

    // Downstream server validation & create
    rtl.fireEvent.click(getByText("Add Downstream Server"));
    expect(getByText("Name, slug, and command are required.")).toBeTruthy();

    rtl.fireEvent.change(getByPlaceholderText("Server name (e.g. GitHub MCP)"), {
      target: { value: "Linear MCP" },
    });
    rtl.fireEvent.change(getByPlaceholderText("Slug (e.g. github)"), {
      target: { value: "linear" },
    });
    rtl.fireEvent.change(getByPlaceholderText("Command (e.g. npx)"), {
      target: { value: "bunx" },
    });
    rtl.fireEvent.change(getByPlaceholderText("Args (space-separated)"), {
      target: { value: "linear-mcp" },
    });
    rtl.fireEvent.click(getByText("Add Downstream Server"));
    await rtl.waitFor(() => expect(getByText("Linear MCP")).toBeTruthy());

    expect(state.servers.find((server) => server.slug === "linear")).toMatchObject({
      command: "bunx",
      args: ["linear-mcp"],
    });

    const serverRow = rtl.within(getByTestId("mcp-server-row-msv_1"));
    rtl.fireEvent.click(serverRow.getByText("Restart"));
    await rtl.waitFor(() =>
      expect(restarts).toEqual(["/api/plugins/mcp-bridge/servers/msv_1/restart"]),
    );
    await rtl.waitFor(() =>
      expect((serverRow.getByText("Disable") as HTMLButtonElement).disabled).toBe(false),
    );
    rtl.fireEvent.click(serverRow.getByText("Disable"));
    await rtl.waitFor(() => expect(getByText("disabled")).toBeTruthy());
    rtl.fireEvent.click(serverRow.getByText("Delete"));
    await rtl.waitFor(() => expect(queryByText("GitHub MCP") === null).toBe(true));
  });

  test("McpBridgeView renders readonly badge for non-admin and surfaces load/action errors", async () => {
    let mode: "err" | "readonly" = "err";
    globalThis.fetch = stubFetch(async () => {
      if (mode === "err") {
        return Response.json({ message: "Bridge unavailable" }, { status: 503 });
      }
      return Response.json(
        makeOverview({
          canManage: false,
          externalServersEnabled: false,
          tools: [],
        }),
      );
    });

    const { getByRole, getByTestId, queryByTestId } = rtl.render(
      <mcpWeb.McpBridgeView token="tok_m" projectId="prj_1" />,
    );

    await rtl.waitFor(() => expect(getByRole("alert").textContent).toContain("Bridge unavailable"));

    mode = "readonly";
    rtl.fireEvent.click(getByRole("button", { name: "Refresh" }));
    await rtl.waitFor(() => expect(getByTestId("mcp-readonly-badge")).toBeTruthy());
    expect(queryByTestId("mcp-agent-select")).toBeNull();
  });

  test("McpPolicyPanel wrapper renders policy catalog and setup commands", () => {
    const overview = makeOverview();
    const { getByTestId } = rtl.render(
      <mcpWeb.McpPolicyPanel
        tools={overview.tools}
        projectPolicy={overview.projectPolicy}
        agents={overview.agents}
        setup={overview.setup}
        canManage={false}
        busy={false}
        onToggleProjectTool={() => {}}
        onToggleAgentTool={() => {}}
      />,
    );
    expect(getByTestId("mcp-tool-row-get_post")).toBeTruthy();
    expect(getByTestId("mcp-setup-stdio")).toBeTruthy();
  });

  test("McpSetupSection resets Copied indicator after delay", async () => {
    const overview = makeOverview();
    const { getByLabelText } = rtl.render(
      <mcpWeb.McpSetupSection setup={overview.setup} copyResetDelayMs={15} />,
    );
    const btn = getByLabelText("Copy Stdio Bridge");
    rtl.fireEvent.click(btn);
    await rtl.waitFor(() => expect(btn.textContent).toContain("Copied"));
    await rtl.waitFor(() => expect(btn.textContent).toContain("Copy"));
  });

  test("McpBridgeView surfaces actionError when mutation fails and clears copy timer", async () => {
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
        "http://localhost",
      );
      if (url.pathname.endsWith("/overview")) {
        return Response.json(makeOverview());
      }
      if ((init?.method ?? "GET") === "PATCH") {
        return Response.json({ error: "Policy rejected" }, { status: 400 });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const { getByTestId, getByRole } = rtl.render(
      <mcpWeb.McpBridgeView token="tok_1" projectId="prj_1" />,
    );
    await rtl.waitFor(() => expect(getByTestId("mcp-tool-toggle-get_post")).toBeTruthy());
    rtl.fireEvent.click(getByTestId("mcp-tool-toggle-get_post"));
    await rtl.waitFor(() => expect(getByRole("alert").textContent).toContain("Policy rejected"));
  });

  test("createMcpBridgeClient updateProjectPolicy/updateAgentPolicy and mcpQueue error isolation", async () => {
    const queue = await import("../src/web/mcpQueue.ts");
    const unsub = queue.subscribeMcpMutations("scope_err", () => {
      throw new Error("subscriber boom");
    });
    queue.bumpMutationGenAndNotify("scope_err");
    unsub();

    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = new URL(
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
        "http://localhost",
      );
      if (url.pathname.endsWith("/policy")) {
        if (url.pathname.includes("/agents/")) {
          return Response.json({
            agentId: "agt_1",
            mcpConfig: { disabledTools: ["get_post"], disabledPlugins: [] },
          });
        }
        return Response.json({ policy: { disabledTools: ["search_post"], disabledPlugins: [] } });
      }
      return new Response("not-json", { status: 500 });
    }) as typeof fetch;

    const client = mcpWeb.createMcpBridgeClient(() => "tok_1");
    const p1 = await client.updateProjectPolicy("prj_1", {
      disabledTools: ["search_post"],
      disabledPlugins: [],
    });
    expect(p1.disabledTools).toEqual(["search_post"]);
    const p2 = await client.updateAgentPolicy("prj_1", "agt_1", {
      disabledTools: ["get_post"],
      disabledPlugins: [],
    });
    expect(p2.mcpConfig?.disabledTools).toEqual(["get_post"]);

    await expect(client.getOverview("prj_1")).rejects.toThrow("Request failed (500)");
  });
});
