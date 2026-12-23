import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { installDomTestEnvironment } from "./setup-dom.ts";

installDomTestEnvironment();

let rtl: typeof import("@testing-library/react/pure");
let AuthGate: typeof import("../src/components/AuthGate.tsx").AuthGate;
let PluginConfigForm: typeof import("../src/components/PluginConfigForm.tsx").PluginConfigForm;
let useAuthStore: typeof import("../src/stores/authStore.ts").useAuthStore;

const originalFetch = globalThis.fetch;

beforeAll(async () => {
  rtl = await import("@testing-library/react/pure");
  ({ AuthGate } = await import("../src/components/AuthGate.tsx"));
  ({ PluginConfigForm } = await import("../src/components/PluginConfigForm.tsx"));
  ({ useAuthStore } = await import("../src/stores/authStore.ts"));
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  useAuthStore.getState().clearSession();
});

function renderWithQuery(node: React.ReactNode) {
  const qc = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
    },
  });
  return {
    qc,
    ...rtl.render(<QueryClientProvider client={qc}>{node}</QueryClientProvider>),
  };
}

describe("AuthGate & PluginConfigForm UI rendering & interactions (TDD)", () => {
  test("AuthGate renders setup mode, preserves E2E selectors, and creates admin", async () => {
    const setups: unknown[] = [];
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/api/core/auth/status")) {
        return new Response(JSON.stringify({ needsSetup: true }), { status: 200 });
      }
      if (url.endsWith("/api/core/auth/setup") && init?.method === "POST") {
        setups.push(JSON.parse(String(init.body)));
        return new Response(
          JSON.stringify({
            token: "tok_setup",
            user: {
              id: "usr_1",
              username: "admin",
              displayName: "Admin",
              createdAt: 1,
              updatedAt: 1,
            },
            org: { id: "org_1", name: "My Workspace", slug: "my-workspace", createdAt: 1 },
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ error: "not found" }), { status: 404 });
    }) as typeof fetch;

    const { findByText, findByRole, container, queryByText } = renderWithQuery(
      <AuthGate>
        <div>Authenticated Shell</div>
      </AuthGate>,
    );

    await findByText("AgentX v2 Initial Setup");
    const setupInput = container.querySelector('input[name="setupToken"]') as HTMLInputElement;
    const orgInput = container.querySelector('input[name="orgName"]') as HTMLInputElement;
    const displayInput = container.querySelector('input[name="displayName"]') as HTMLInputElement;
    const userInput = container.querySelector('input[name="username"]') as HTMLInputElement;
    const passInput = container.querySelector('input[name="password"]') as HTMLInputElement;

    expect(setupInput).not.toBeNull();
    expect(orgInput).not.toBeNull();
    expect(displayInput).not.toBeNull();
    expect(userInput).not.toBeNull();
    expect(passInput).not.toBeNull();

    rtl.fireEvent.change(setupInput, { target: { value: "setup-secret" } });
    rtl.fireEvent.change(orgInput, { target: { value: "Acme Org" } });
    rtl.fireEvent.change(displayInput, { target: { value: "Root Admin" } });
    rtl.fireEvent.change(userInput, { target: { value: "root" } });
    rtl.fireEvent.change(passInput, { target: { value: "supersecret123" } });

    const submitBtn = await findByRole("button", { name: "Create Admin & Start" });
    rtl.fireEvent.click(submitBtn);

    await findByText("Authenticated Shell");
    expect(setups).toEqual([
      {
        setupToken: "setup-secret",
        orgName: "Acme Org",
        displayName: "Root Admin",
        username: "root",
        password: "supersecret123",
      },
    ]);
    expect(queryByText("AgentX v2 Initial Setup")).toBeNull();
    expect(useAuthStore.getState().token).toBe("tok_setup");
    expect(useAuthStore.getState().orgId).toBe("org_1");
  });

  test("AuthGate renders sign-in mode, surfaces error, and logs in cleanly", async () => {
    const attempts: unknown[] = [];
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/api/core/auth/status")) {
        return new Response(JSON.stringify({ needsSetup: false }), { status: 200 });
      }
      if (url.endsWith("/api/core/auth/login")) {
        attempts.push(JSON.parse(String(init?.body)));
        if (attempts.length === 1) {
          return new Response(JSON.stringify({ error: "Invalid credentials" }), { status: 401 });
        }
        return new Response(
          JSON.stringify({
            token: "tok_login",
            user: {
              id: "usr_2",
              username: "alice",
              displayName: "Alice",
              createdAt: 1,
              updatedAt: 1,
            },
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ error: "not found" }), { status: 404 });
    }) as typeof fetch;

    const { findByText, findByRole, container } = renderWithQuery(
      <AuthGate>
        <div>Workspace Ready</div>
      </AuthGate>,
    );

    await findByText("AgentX v2 Sign In");
    const userInput = container.querySelector('input[name="username"]') as HTMLInputElement;
    const passInput = container.querySelector('input[name="password"]') as HTMLInputElement;
    rtl.fireEvent.change(userInput, { target: { value: "alice" } });
    rtl.fireEvent.change(passInput, { target: { value: "wrongpass" } });
    rtl.fireEvent.click(await findByRole("button", { name: "Sign In" }));

    await findByText(/Invalid credentials/);

    rtl.fireEvent.change(passInput, { target: { value: "rightpass123" } });
    rtl.fireEvent.click(await findByRole("button", { name: "Sign In" }));

    await findByText("Workspace Ready");
    expect(attempts).toEqual([
      { username: "alice", password: "wrongpass" },
      { username: "alice", password: "rightpass123" },
    ]);
    expect(useAuthStore.getState().token).toBe("tok_login");
  });

  test("PluginConfigForm loads schema fields, edits values, saves, and handles retry", async () => {
    let failFirstGet = true;
    const writes: unknown[] = [];
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/config") && (!init?.method || init.method === "GET")) {
        if (failFirstGet) {
          failFirstGet = false;
          return new Response(JSON.stringify({ error: "Load failed" }), { status: 500 });
        }
        return new Response(
          JSON.stringify({
            config: { enabled: false, retries: 2, mode: "fast", label: "demo" },
            effectiveConfig: { enabled: false, retries: 2, mode: "fast", label: "demo" },
          }),
          { status: 200 },
        );
      }
      if (url.includes("/config") && init?.method === "PUT") {
        const body = JSON.parse(String(init.body));
        writes.push(body);
        return Response.json({ config: body.config, effectiveConfig: body.config });
      }
      return new Response(JSON.stringify({ error: "not found" }), { status: 404 });
    }) as typeof fetch;

    const schema = {
      type: "object",
      required: ["label"],
      properties: {
        enabled: { type: "boolean", title: "Enabled" },
        retries: { type: "integer", title: "Retries", minimum: 0, maximum: 10 },
        mode: { type: "string", title: "Mode", enum: ["fast", "safe"] },
        label: { type: "string", title: "Label", description: "Display label" },
      },
    };

    const { findByText, getByTestId, getByLabelText, getByRole } = rtl.render(
      <PluginConfigForm
        pluginId="demo-plugin"
        token="tok_1"
        orgId="org_1"
        configJsonSchema={schema}
      />,
    );

    expect(getByTestId("plugin-config-form-demo-plugin")).toBeDefined();
    await findByText(/Load failed/);

    rtl.fireEvent.click(getByRole("button", { name: "Retry" }));
    await findByText("Save Config");

    const labelInput = getByLabelText("Label") as HTMLInputElement;
    await rtl.waitFor(() => {
      expect(labelInput.disabled).toBe(false);
    });
    rtl.fireEvent.change(labelInput, { target: { value: "updated" } });
    rtl.fireEvent.click(getByLabelText("Enabled"));
    const retriesInput = getByLabelText("Retries") as HTMLInputElement;
    rtl.fireEvent.change(retriesInput, { target: { value: "" } });
    expect(retriesInput.value).toBe("");
    rtl.fireEvent.change(retriesInput, { target: { value: "5" } });
    rtl.fireEvent.change(getByLabelText("Mode"), { target: { value: "opt:1" } });
    rtl.fireEvent.click(getByRole("button", { name: "Save Config" }));
    await findByText("Configuration saved");
    expect(writes).toEqual([
      {
        scopeType: "org",
        scopeId: "org_1",
        config: { label: "updated", enabled: true, retries: 5, mode: "safe" },
      },
    ]);

    rtl.fireEvent.change(getByLabelText("Config scope for demo-plugin"), {
      target: { value: "global" },
    });
    await rtl.waitFor(() => expect(labelInput.value).toBe("demo"));
    rtl.fireEvent.click(getByRole("button", { name: "Save Config" }));
    await rtl.waitFor(() =>
      expect(writes[1]).toEqual({
        scopeType: "global",
        scopeId: "",
        config: { label: "demo", enabled: false, retries: 2, mode: "fast" },
      }),
    );
  });

  test("AuthGate restores session from token and destroys session on /me error", async () => {
    let meFails = false;
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/api/core/me")) {
        if (meFails) {
          return new Response(JSON.stringify({ error: "Unauthorized" }), { status: 401 });
        }
        return new Response(
          JSON.stringify({
            user: {
              id: "usr_me",
              username: "bob",
              displayName: "Bob",
              createdAt: 1,
              updatedAt: 1,
            },
          }),
          { status: 200 },
        );
      }
      if (url.endsWith("/api/core/auth/status")) {
        return new Response(JSON.stringify({ needsSetup: false }), { status: 200 });
      }
      return new Response(JSON.stringify({ error: "not found" }), { status: 404 });
    }) as typeof fetch;

    useAuthStore.setState({ token: "tok_restore", user: null });
    const first = renderWithQuery(
      <AuthGate>
        <div>Session Restored</div>
      </AuthGate>,
    );
    await first.findByText("Restoring session...");
    await first.findByText("Session Restored");
    await rtl.waitFor(() => expect(useAuthStore.getState().user?.username).toBe("bob"));
    first.unmount();

    meFails = true;
    useAuthStore.setState({ token: "tok_expired", user: null });
    const second = renderWithQuery(
      <AuthGate>
        <div>Should Not Show</div>
      </AuthGate>,
    );
    await second.findByText("AgentX v2 Sign In");
    expect(useAuthStore.getState().token).toBeNull();
  });

  test("PluginConfigForm handles raw JSON fallback, invalid JSON error, and onClose", async () => {
    let closed = false;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/config") && (!init?.method || init.method === "GET")) {
        return new Response(
          JSON.stringify({ config: { rawKey: 1 }, effectiveConfig: { rawKey: 1 } }),
          { status: 200 },
        );
      }
      if (url.includes("/config") && init?.method === "PUT") {
        const body = JSON.parse(String(init.body)) as { config: Record<string, unknown> };
        return new Response(JSON.stringify({ config: body.config, effectiveConfig: body.config }), {
          status: 200,
        });
      }
      return new Response(JSON.stringify({ error: "not found" }), { status: 404 });
    }) as typeof fetch;

    const { findByText, getByLabelText, getByRole } = rtl.render(
      <PluginConfigForm
        pluginId="raw-plugin"
        token="tok_1"
        orgId={null}
        onClose={() => {
          closed = true;
        }}
      />,
    );

    const textarea = getByLabelText("JSON configuration for raw-plugin") as HTMLTextAreaElement;
    await rtl.waitFor(() => expect(textarea.disabled).toBe(false));

    rtl.fireEvent.change(textarea, { target: { value: "[]" } });
    rtl.fireEvent.click(getByRole("button", { name: "Save Config" }));
    await findByText("Configuration must be a JSON object");

    rtl.fireEvent.change(textarea, { target: { value: '{"rawKey": 2}' } });
    rtl.fireEvent.click(getByRole("button", { name: "Save Config" }));
    await findByText("Configuration saved");

    rtl.fireEvent.click(getByRole("button", { name: "Close" }));
    expect(closed).toBe(true);
  });
});
