import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  AuthServiceContract,
  ChatServiceContract,
  McpRegistryContract,
  McpToolRegistration,
  Organization,
  Project,
  User,
  Workspace,
} from "@agentx/plugin-sdk";
import { createTestHost } from "@agentx/plugin-sdk/testing";
import { Hono } from "hono";
import type { DownstreamServerPublicView } from "../src/schema.ts";
import { createMcpBridgePlugin, type McpBridgeRuntimeService } from "../src/server/index.ts";

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

function writeMockDownstreamServerScript(dir: string): string {
  const scriptPath = join(dir, "mock-mcp-server.ts");
  writeFileSync(
    scriptPath,
    `
import { writeFileSync } from "node:fs";

const grandchildPidFile = process.env.MOCK_GRANDCHILD_PID_FILE;
const cancelLogFile = process.env.MOCK_CANCEL_LOG_FILE;

if (grandchildPidFile) {
  // Spawn a stubborn grandchild in the same process group that ignores SIGTERM
  const gc = Bun.spawn([process.execPath, "-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);"], {
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
  });
  writeFileSync(grandchildPidFile, String(gc.pid));
}

const pending = new Map<number, ReturnType<typeof setTimeout>>();

const decoder = new TextDecoder();
let buf = "";
const reader = Bun.stdin.stream().getReader();
const write = (obj: unknown) => process.stdout.write(JSON.stringify(obj) + "\\n");

while (true) {
  const { value, done } = await reader.read();
  if (done) break;
  buf += decoder.decode(value, { stream: true });
  let nl = buf.indexOf("\\n");
  while (nl !== -1) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    nl = buf.indexOf("\\n");
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.method === "initialize") {
      write({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          protocolVersion: msg.params?.protocolVersion ?? "2025-11-25",
          capabilities: { tools: {} },
          serverInfo: { name: "mock-downstream", version: "1.0.0" },
        },
      });
    } else if (msg.method === "tools/list") {
      write({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          tools: [
            {
              name: "echo_env",
              description: "Echo message and custom env",
              inputSchema: { type: "object", properties: { msg: { type: "string" } } },
              annotations: { readOnlyHint: true },
            },
            {
              name: "hang",
              description: "Sleeps until cancelled or timeout",
              inputSchema: { type: "object", properties: { ms: { type: "number" } } },
            },
          ],
        },
      });
    } else if (msg.method === "tools/call") {
      const name = msg.params?.name;
      const args = msg.params?.arguments ?? {};
      if (name === "echo_env") {
        write({
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            content: [{ type: "text", text: "ECHO:" + String(args.msg ?? "") + "|TAG=" + String(process.env.CUSTOM_TAG ?? "") }],
          },
        });
      } else if (name === "hang") {
        const ms = Number(args.ms ?? 10000);
        const t = setTimeout(() => {
          pending.delete(msg.id);
          write({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "late" }] } });
        }, ms);
        pending.set(msg.id, t);
      }
    } else if (msg.method === "notifications/cancelled") {
      const reqId = msg.params?.requestId;
      if (cancelLogFile) {
        writeFileSync(cancelLogFile, String(reqId));
      }
      const t = pending.get(reqId);
      if (t) {
        clearTimeout(t);
        pending.delete(reqId);
      }
    }
  }
}
`,
  );
  return scriptPath;
}

function createDownstreamHarness(externalServersEnabled: boolean) {
  const now = Date.now();
  const wsA1 = makeTempDir("agentx-mcp-ds-wsa1-");
  const wsA2 = makeTempDir("agentx-mcp-ds-wsa2-");
  const wsB = makeTempDir("agentx-mcp-ds-wsb-");

  const alice: User = {
    id: "usr_alice",
    username: "alice",
    displayName: "Alice",
    createdAt: now,
    updatedAt: now,
  };
  const bob: User = {
    id: "usr_bob",
    username: "bob",
    displayName: "Bob",
    createdAt: now,
    updatedAt: now,
  };

  const orgA: Organization = {
    id: "org_a",
    name: "Org A",
    role: "owner",
    createdAt: now,
    updatedAt: now,
  };
  const orgB: Organization = {
    id: "org_b",
    name: "Org B",
    role: "owner",
    createdAt: now,
    updatedAt: now,
  };

  const workspaces = new Map<string, Workspace>([
    [
      "ws_a1",
      {
        id: "ws_a1",
        orgId: "org_a",
        type: "local",
        name: "WS A1",
        path: wsA1,
        config: {},
        createdBy: alice.id,
        createdAt: now,
        updatedAt: now,
      },
    ],
    [
      "ws_a2",
      {
        id: "ws_a2",
        orgId: "org_a",
        type: "local",
        name: "WS A2",
        path: wsA2,
        config: {},
        createdBy: alice.id,
        createdAt: now,
        updatedAt: now,
      },
    ],
    [
      "ws_b",
      {
        id: "ws_b",
        orgId: "org_b",
        type: "local",
        name: "WS B",
        path: wsB,
        config: {},
        createdBy: bob.id,
        createdAt: now,
        updatedAt: now,
      },
    ],
  ]);

  const projects = new Map<string, Project>([
    [
      "prj_a1",
      {
        id: "prj_a1",
        orgId: "org_a",
        name: "Proj A1",
        workspaceId: "ws_a1",
        createdBy: alice.id,
        createdAt: now,
        updatedAt: now,
      },
    ],
    [
      "prj_a2",
      {
        id: "prj_a2",
        orgId: "org_a",
        name: "Proj A2",
        workspaceId: "ws_a2",
        createdBy: alice.id,
        createdAt: now,
        updatedAt: now,
      },
    ],
    [
      "prj_b",
      {
        id: "prj_b",
        orgId: "org_b",
        name: "Proj B",
        workspaceId: "ws_b",
        createdBy: bob.id,
        createdAt: now,
        updatedAt: now,
      },
    ],
  ]);

  const mcpTools = new Map<string, McpToolRegistration>();
  const mcpRegistry: McpRegistryContract = {
    register(tool) {
      mcpTools.set(tool.name, tool);
      return () => {
        if (mcpTools.get(tool.name) === tool) mcpTools.delete(tool.name);
      };
    },
    get: (name) => mcpTools.get(name),
    list: () => Array.from(mcpTools.values()).map(({ execute: _, ...d }) => d),
  };

  const chatStub: ChatServiceContract = {
    getWorkspace: (id) => workspaces.get(id) ?? null,
    listWorkspaces: (orgId) => Array.from(workspaces.values()).filter((w) => w.orgId === orgId),
    getProject: (id) => projects.get(id) ?? null,
    listProjects: (orgId) => Array.from(projects.values()).filter((p) => p.orgId === orgId),
    getChannel: () => null,
    listChannels: () => [],
    getThread: () => null,
    listThreads: () => [],
    resolveConversationOrgId: () => null,
    resolveConversationProject: () => null,
  };

  const authStub: AuthServiceContract = {
    isOrgMember: (uid, oid) =>
      (uid === alice.id && oid === "org_a") || (uid === bob.id && oid === "org_b"),
    listOrganizationsForUser: (uid) => (uid === alice.id ? [orgA] : uid === bob.id ? [orgB] : []),
  };

  const host = createTestHost();
  host.engine.provideHostService("chat", chatStub);
  host.engine.provideHostService("auth", authStub);
  host.engine.provideHostService("mcp", mcpRegistry);
  host.register(
    createMcpBridgePlugin({
      externalServersEnabled,
      downstreamInitTimeoutMs: 5_000,
      downstreamKillGraceMs: 150,
    }),
  );

  const activeUser: { current: User | null } = { current: alice };
  const app = new Hono<{ Variables: { user?: User } }>();
  app.use("/api/plugins/*", async (c, next) => {
    if (activeUser.current) c.set("user", activeUser.current);
    await next();
  });
  app.route("/api/plugins", host.routers.createDispatcher());

  return { host, app, activeUser, alice, bob, wsA1 };
}

describe("@agentx/plugin-mcp-bridge downstream stdio MCP server lifecycle & isolation", () => {
  test("blocks external downstream servers by default when opt-in is disabled", async () => {
    const h = createDownstreamHarness(false);
    await h.host.start();
    try {
      const res = await h.app.request("/api/plugins/mcp-bridge/projects/prj_a1/servers", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: "Mock",
          slug: "mock",
          command: process.execPath,
          args: ["--version"],
        }),
      });
      expect(res.status).toBe(403);
      expect((await res.json()) as { error: string }).toEqual({ error: "external_mcp_disabled" });
    } finally {
      await h.host.close();
    }
  });

  test("spawns downstream server, proxies calls, enforces project/org isolation, cancels with notifications/cancelled, and kills stubborn grandchild on stop", async () => {
    const scriptDir = makeTempDir("agentx-mcp-script-");
    const scriptPath = writeMockDownstreamServerScript(scriptDir);
    const grandchildPidFile = join(scriptDir, "gc.pid");
    const cancelLogFile = join(scriptDir, "cancel.log");

    const h = createDownstreamHarness(true);
    await h.host.start();

    let grandchildPid = 0;
    try {
      // Dangerous env var rejected
      const badEnvRes = await h.app.request("/api/plugins/mcp-bridge/projects/prj_a1/servers", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: "Unsafe",
          slug: "unsafe",
          command: process.execPath,
          args: [scriptPath],
          env: { LD_PRELOAD: "/tmp/evil.so" },
        }),
      });
      expect(badEnvRes.status).toBe(400);

      // Create valid downstream server on prj_a1
      const createRes = await h.app.request("/api/plugins/mcp-bridge/projects/prj_a1/servers", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: "Mock Server",
          slug: "mock",
          command: process.execPath,
          args: [scriptPath],
          env: {
            CUSTOM_TAG: "secret-tag-42",
            MOCK_GRANDCHILD_PID_FILE: grandchildPidFile,
            MOCK_CANCEL_LOG_FILE: cancelLogFile,
          },
          timeoutMs: 2_000,
        }),
      });
      expect(createRes.status).toBe(201);
      const { server } = (await createRes.json()) as { server: DownstreamServerPublicView };
      expect(server.status).toBe("connected");
      expect(server.toolCount).toBe(2);
      // Env values MUST be redacted — only keys exposed
      expect(server.envKeys).toEqual([
        "CUSTOM_TAG",
        "MOCK_CANCEL_LOG_FILE",
        "MOCK_GRANDCHILD_PID_FILE",
      ]);

      // Wait briefly for grandchild PID file
      for (let i = 0; i < 40 && !existsSync(grandchildPidFile); i++) {
        await new Promise((r) => setTimeout(r, 25));
      }
      grandchildPid = Number(readFileSync(grandchildPidFile, "utf8").trim());
      expect(grandchildPid).toBeGreaterThan(0);
      expect(isPidAlive(grandchildPid)).toBe(true);

      // Call namespaced downstream tool in prj_a1
      const callRes = await h.app.request("/api/plugins/mcp-bridge/projects/prj_a1/rpc", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "mcp.mock.echo_env", arguments: { msg: "hello" } },
        }),
      });
      expect(callRes.status).toBe(200);
      const callBody = (await callRes.json()) as { result: { content: { text: string }[] } };
      expect(callBody.result.content[0]?.text).toBe("ECHO:hello|TAG=secret-tag-42");

      // Project A2 (same org!) and Org B MUST NOT see prj_a1's downstream tools
      const a2ListRes = await h.app.request("/api/plugins/mcp-bridge/projects/prj_a2/rpc", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
      });
      const a2Tools = (
        (await a2ListRes.json()) as { result: { tools: { name: string }[] } }
      ).result.tools.map((t) => t.name);
      expect(a2Tools).not.toContain("mcp.mock.echo_env");

      h.activeUser.current = h.bob;
      const orgBListRes = await h.app.request("/api/plugins/mcp-bridge/projects/prj_b/rpc", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list" }),
      });
      const orgBTools = (
        (await orgBListRes.json()) as { result: { tools: { name: string }[] } }
      ).result.tools.map((t) => t.name);
      expect(orgBTools).not.toContain("mcp.mock.echo_env");

      // Cross-org delete/restart returns 404
      const crossDel = await h.app.request(`/api/plugins/mcp-bridge/servers/${server.id}`, {
        method: "DELETE",
      });
      expect(crossDel.status).toBe(404);

      // Timeout sends notifications/cancelled to downstream child
      h.activeUser.current = h.alice;
      const hangRes = await h.app.request(
        "/api/plugins/mcp-bridge/projects/prj_a1/rpc?timeoutMs=150",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 4,
            method: "tools/call",
            params: { name: "mcp.mock.hang", arguments: { ms: 10_000 } },
          }),
        },
      );
      const hangBody = (await hangRes.json()) as { error?: { code: number; message: string } };
      expect(hangBody.error?.code).toBe(-32000);
      for (let i = 0; i < 40 && !existsSync(cancelLogFile); i++) {
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(existsSync(cancelLogFile)).toBe(true);

      // Stop plugin -> kills BOTH downstream child AND stubborn grandchild ignoring SIGTERM!
      const bridge = h.host.engine.getService("mcpBridge") as McpBridgeRuntimeService;
      expect(bridge).toBeDefined();
      await h.host.engine.stopPlugin("mcp-bridge");

      for (let i = 0; i < 30 && isPidAlive(grandchildPid); i++) {
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(isPidAlive(grandchildPid)).toBe(false);
    } finally {
      if (grandchildPid > 0 && isPidAlive(grandchildPid)) {
        try {
          process.kill(grandchildPid, "SIGKILL");
        } catch {
          // ignore
        }
      }
      await h.host.close();
    }
  });
});
