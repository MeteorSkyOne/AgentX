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
import { validateDownstreamInitializeResult } from "../src/server/downstream-security.ts";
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

  test("R1 P1 #4 & P1 #5: reaps surviving grandchild on unexpected parent crash, isolates host env, and redacts secrets from member errors and admin lastError", async () => {
    const scriptDir = makeTempDir("agentx-mcp-r1-c2-");
    const gcPidFile = join(scriptDir, "crash-gc.pid");
    const crashScript = join(scriptDir, "crash-server.ts");
    writeFileSync(
      crashScript,
      `
import { writeFileSync } from "node:fs";
const gc = Bun.spawn([process.execPath, "-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);"], {
  stdin: "ignore",
  stdout: "ignore",
  stderr: "ignore",
});
writeFileSync(${JSON.stringify(gcPidFile)}, String(gc.pid));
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
      write({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: "crasher", version: "1.0.0" } } });
    } else if (msg.method === "tools/list") {
      write({ jsonrpc: "2.0", id: msg.id, result: { tools: [
        { name: "check_env", description: "Check host env isolation", inputSchema: { type: "object", properties: {} } },
        { name: "crash_now", description: "Emit secret to stderr and exit", inputSchema: { type: "object", properties: {} } },
      ] } });
    } else if (msg.method === "tools/call") {
      if (msg.params?.name === "check_env") {
        write({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "HOST_SECRET=" + String(process.env.AGENTX_HOST_SECRET_SHOULD_NOT_LEAK ?? "ABSENT") }] } });
      } else {
        process.stderr.write("diagnostic " + String(process.env.DEMO_SECRET ?? "") + " Bearer tok_super_secret_88\\n");
        process.exit(1);
      }
    }
  }
}
`,
    );

    const prevHostSecret = process.env.AGENTX_HOST_SECRET_SHOULD_NOT_LEAK;
    process.env.AGENTX_HOST_SECRET_SHOULD_NOT_LEAK = "HOST_ENV_LEAK_TOKEN";
    const h = createDownstreamHarness(true);
    await h.host.start();

    let gcPid = 0;
    try {
      const createRes = await h.app.request("/api/plugins/mcp-bridge/projects/prj_a1/servers", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: "Crasher",
          slug: "crasher",
          command: process.execPath,
          args: [crashScript],
          env: { DEMO_SECRET: "DUMMY-ENV-VAL-999" },
          timeoutMs: 2_000,
        }),
      });
      expect(createRes.status).toBe(201);
      const { server } = (await createRes.json()) as { server: DownstreamServerPublicView };

      for (let i = 0; i < 40 && !existsSync(gcPidFile); i++) {
        await new Promise((r) => setTimeout(r, 25));
      }
      gcPid = Number(readFileSync(gcPidFile, "utf8").trim());
      expect(gcPid).toBeGreaterThan(0);
      expect(isPidAlive(gcPid)).toBe(true);

      // Host secret env var MUST NOT be inherited by downstream server
      const envRes = await h.app.request("/api/plugins/mcp-bridge/projects/prj_a1/rpc", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "mcp.crasher.check_env", arguments: {} },
        }),
      });
      const envBody = (await envRes.json()) as { result: { content: { text: string }[] } };
      expect(envBody.result.content[0]?.text).toBe("HOST_SECRET=ABSENT");

      // Crash parent during tool call -> caller error MUST NOT contain secret env or raw stderr
      const crashRes = await h.app.request("/api/plugins/mcp-bridge/projects/prj_a1/rpc", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "mcp.crasher.crash_now", arguments: {} },
        }),
      });
      const crashBody = (await crashRes.json()) as {
        result: { isError?: boolean; content: { text: string }[] };
      };
      expect(crashBody.result.isError).toBe(true);
      const callerErr = crashBody.result.content[0]?.text ?? "";
      expect(callerErr).not.toContain("DUMMY-ENV-VAL-999");
      expect(callerErr).not.toContain("tok_super_secret_88");
      expect(callerErr).not.toContain("diagnostic");

      // Admin overview lastError MUST also redact configured env values & Bearer tokens
      const ovRes = await h.app.request("/api/plugins/mcp-bridge/projects/prj_a1/overview");
      const ovBody = (await ovRes.json()) as { servers: DownstreamServerPublicView[] };
      const svrView = ovBody.servers.find((s) => s.id === server.id);
      expect(svrView?.status).toBe("error");
      expect(svrView?.lastError ?? "").not.toContain("DUMMY-ENV-VAL-999");
      expect(svrView?.lastError ?? "").not.toContain("tok_super_secret_88");
      expect(svrView?.lastError ?? "").toContain("[REDACTED]");

      // Surviving grandchild MUST be reaped automatically (and awaited by reload/shutdown)
      await h.host.engine.stopPlugin("mcp-bridge");
      for (let i = 0; i < 30 && isPidAlive(gcPid); i++) {
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(isPidAlive(gcPid)).toBe(false);
    } finally {
      if (prevHostSecret === undefined) delete process.env.AGENTX_HOST_SECRET_SHOULD_NOT_LEAK;
      else process.env.AGENTX_HOST_SECRET_SHOULD_NOT_LEAK = prevHostSecret;
      if (gcPid > 0 && isPidAlive(gcPid)) {
        try {
          process.kill(gcPid, "SIGKILL");
        } catch {
          // ignore
        }
      }
      await h.host.close();
    }
  });

  test("R1 P1 #6 & P2 #3: handles paginated tools/list and bidirectional reverse ping with colliding numeric request ID", async () => {
    const scriptDir = makeTempDir("agentx-mcp-r1-c3-");
    const pingAckFile = join(scriptDir, "ping-ack.json");
    const unknownAckFile = join(scriptDir, "unknown-ack.json");
    const bidiScript = join(scriptDir, "bidi-paginated-server.ts");
    writeFileSync(
      bidiScript,
      `
import { writeFileSync } from "node:fs";
const decoder = new TextDecoder();
let buf = "";
const reader = Bun.stdin.stream().getReader();
const write = (obj: unknown) => process.stdout.write(JSON.stringify(obj) + "\\n");
let pendingCallId: number | null = null;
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
    if (!msg.method) {
      // Response to our reverse request!
      if (msg.result !== undefined && msg.id === pendingCallId) {
        writeFileSync(${JSON.stringify(pingAckFile)}, JSON.stringify(msg));
        // Now return the real tool result for the colliding call id!
        write({ jsonrpc: "2.0", id: pendingCallId, result: { content: [{ type: "text", text: "REAL_TOOL_RESULT" }] } });
        pendingCallId = null;
      } else if (msg.error) {
        writeFileSync(${JSON.stringify(unknownAckFile)}, JSON.stringify(msg));
      }
      continue;
    }
    if (msg.method === "initialize") {
      write({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: "bidi", version: "1.0.0" } } });
    } else if (msg.method === "tools/list") {
      if (!msg.params?.cursor) {
        write({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "echo1", description: "Page 1", inputSchema: { type: "object", properties: {} } }], nextCursor: "page2" } });
      } else {
        write({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "echo2", description: "Page 2", inputSchema: { type: "object", properties: {} } }] } });
      }
    } else if (msg.method === "tools/call") {
      if (msg.params?.name === "echo1") {
        pendingCallId = msg.id;
        // Send reverse ping with EXACT SAME numeric id + an unsupported reverse method!
        write({ jsonrpc: "2.0", id: 999, method: "sampling/createMessage", params: {} });
        write({ jsonrpc: "2.0", id: msg.id, method: "ping" });
      } else {
        write({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "PAGE2_OK" }] } });
      }
    }
  }
}
`,
    );

    const h = createDownstreamHarness(true);
    await h.host.start();
    try {
      const createRes = await h.app.request("/api/plugins/mcp-bridge/projects/prj_a1/servers", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: "Bidi Paginated",
          slug: "bidi",
          command: process.execPath,
          args: [bidiScript],
          timeoutMs: 2_000,
        }),
      });
      expect(createRes.status).toBe(201);
      const { server } = (await createRes.json()) as { server: DownstreamServerPublicView };
      expect(server.status).toBe("connected");
      expect(server.toolCount).toBe(2);

      // Both page 1 and page 2 tools discovered
      const listRes = await h.app.request("/api/plugins/mcp-bridge/projects/prj_a1/rpc", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      });
      const names = (
        (await listRes.json()) as { result: { tools: { name: string }[] } }
      ).result.tools.map((t) => t.name);
      expect(names).toContain("mcp.bidi.echo1");
      expect(names).toContain("mcp.bidi.echo2");

      // Call echo1: downstream sends reverse ping with SAME id before returning REAL_TOOL_RESULT
      const call1Res = await h.app.request("/api/plugins/mcp-bridge/projects/prj_a1/rpc", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "mcp.bidi.echo1", arguments: {} },
        }),
      });
      const call1Body = (await call1Res.json()) as { result: { content: { text: string }[] } };
      expect(call1Body.result.content[0]?.text).toBe("REAL_TOOL_RESULT");
      expect(existsSync(pingAckFile)).toBe(true);
      for (let i = 0; i < 30 && !existsSync(unknownAckFile); i++) {
        await new Promise((r) => setTimeout(r, 15));
      }
      expect(JSON.parse(readFileSync(unknownAckFile, "utf8")).error.code).toBe(-32601);

      // Call page-2 tool echo2
      const call2Res = await h.app.request("/api/plugins/mcp-bridge/projects/prj_a1/rpc", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: { name: "mcp.bidi.echo2", arguments: {} },
        }),
      });
      const call2Body = (await call2Res.json()) as { result: { content: { text: string }[] } };
      expect(call2Body.result.content[0]?.text).toBe("PAGE2_OK");
    } finally {
      await h.host.close();
    }
  });

  test("R2 P2 #1 & P2 #4: validates initialize protocolVersion/capabilities, reaps incompatible child, and deduplicates concurrent sync handshakes without Unknown tool", async () => {
    const scriptDir = makeTempDir("agentx-mcp-r2-c3-");
    const badPidFile = join(scriptDir, "bad-ver.pid");
    const badVerScript = join(scriptDir, "bad-ver.ts");
    writeFileSync(
      badVerScript,
      `
import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(badPidFile)}, String(process.pid));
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
      write({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2099-01-01", capabilities: { tools: {} }, serverInfo: { name: "bad", version: "1.0.0" } } });
    }
  }
}
`,
    );

    const noToolsScript = join(scriptDir, "no-tools-cap.ts");
    writeFileSync(
      noToolsScript,
      `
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
      write({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "notools", version: "1.0.0" } } });
    } else if (msg.method === "tools/list") {
      write({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Should not call tools/list" } });
    }
  }
}
`,
    );

    const startsLog = join(scriptDir, "slow-starts.log");
    const slowSyncScript = join(scriptDir, "slow-sync.ts");
    writeFileSync(
      slowSyncScript,
      `
import { appendFileSync } from "node:fs";
appendFileSync(${JSON.stringify(startsLog)}, String(process.pid) + "\\n");
const delayMs = Number(process.argv[2] ?? "0");
if (delayMs > 0) await Bun.sleep(delayMs);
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
      write({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "slow", version: "1.0.0" } } });
    } else if (msg.method === "tools/list") {
      write({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "echo1", description: "Echo", inputSchema: { type: "object", properties: {} } }] } });
    } else if (msg.method === "tools/call") {
      write({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "OK_CONCURRENT" }] } });
    }
  }
}
`,
    );

    const h = createDownstreamHarness(true);
    await h.host.start();
    let badPid = 0;
    try {
      // 1. Incompatible protocolVersion -> status: error, 0 tools, child process reaped
      const badRes = await h.app.request("/api/plugins/mcp-bridge/projects/prj_a1/servers", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: "BadVer",
          slug: "badver",
          command: process.execPath,
          args: [badVerScript],
          timeoutMs: 2_000,
        }),
      });
      expect(badRes.status).toBe(201);
      const { server: badSrv } = (await badRes.json()) as { server: DownstreamServerPublicView };
      expect(badSrv.status).toBe("error");
      expect(badSrv.toolCount).toBe(0);
      expect(badSrv.lastError ?? "").toContain("Unsupported downstream MCP protocol version");
      if (existsSync(badPidFile)) {
        badPid = Number(readFileSync(badPidFile, "utf8").trim());
        for (let i = 0; i < 30 && isPidAlive(badPid); i++) {
          await new Promise((r) => setTimeout(r, 20));
        }
        expect(isPidAlive(badPid)).toBe(false);
      }

      // 2. Valid protocolVersion without capabilities.tools -> connected with 0 tools (skips tools/list)
      const noToolsRes = await h.app.request("/api/plugins/mcp-bridge/projects/prj_a1/servers", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: "NoTools",
          slug: "notools",
          command: process.execPath,
          args: [noToolsScript],
          timeoutMs: 2_000,
        }),
      });
      expect(noToolsRes.status).toBe(201);
      const { server: noToolsSrv } = (await noToolsRes.json()) as {
        server: DownstreamServerPublicView;
      };
      expect(noToolsSrv.status).toBe("connected");
      expect(noToolsSrv.toolCount).toBe(0);

      // 3. Concurrent tools/call during config sync -> ONLY 1 child spawn, BOTH succeed (no Unknown tool)
      const bridge = h.host.engine.getService("mcpBridge") as McpBridgeRuntimeService;
      const slowCreate = await h.app.request("/api/plugins/mcp-bridge/projects/prj_a1/servers", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: "SlowSync",
          slug: "slowsync",
          command: process.execPath,
          args: [slowSyncScript, "0"],
          timeoutMs: 2_000,
        }),
      });
      expect(slowCreate.status).toBe(201);
      const { server: slowSrv } = (await slowCreate.json()) as {
        server: DownstreamServerPublicView;
      };

      // Update DB directly to simulate cross-process PATCH (slow 250ms handshake)
      bridge.store.updateServer("org_a", slowSrv.id, { args: [slowSyncScript, "250"] });
      const startsBefore = readFileSync(startsLog, "utf8").trim().split("\n").length;

      const makeCall = (id: number) =>
        h.app.request("/api/plugins/mcp-bridge/projects/prj_a1/rpc", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id,
            method: "tools/call",
            params: { name: "mcp.slowsync.echo1", arguments: {} },
          }),
        });
      const [c1, c2] = await Promise.all([makeCall(10), makeCall(11)]);
      const b1 = (await c1.json()) as { result?: { content?: Array<{ text: string }> } };
      const b2 = (await c2.json()) as { result?: { content?: Array<{ text: string }> } };
      expect(b1.result?.content?.[0]?.text).toBe("OK_CONCURRENT");
      expect(b2.result?.content?.[0]?.text).toBe("OK_CONCURRENT");
      const startsAfter = readFileSync(startsLog, "utf8").trim().split("\n").length;
      expect(startsAfter - startsBefore).toBe(1);
    } finally {
      if (badPid > 0 && isPidAlive(badPid)) {
        try {
          process.kill(badPid, "SIGKILL");
        } catch {
          // ignore
        }
      }
      await h.host.close();
    }
  });

  test("R3 P1 #2: queued stale config sync never spawns after server is disabled or deleted mid-handshake", async () => {
    const scriptDir = makeTempDir("agentx-mcp-r3-p2-");
    const startsLog = join(scriptDir, "tagged-starts.log");
    const taggedScript = join(scriptDir, "tagged-server.ts");
    writeFileSync(
      taggedScript,
      `
import { appendFileSync } from "node:fs";
const tag = process.argv[2] ?? "v1";
const delayMs = Number(process.argv[3] ?? "0");
appendFileSync(${JSON.stringify(startsLog)}, tag + "\\n");
if (delayMs > 0) await Bun.sleep(delayMs);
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
      write({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "tagged", version: "1.0.0" } } });
    } else if (msg.method === "tools/list") {
      write({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "echo1", description: "Echo", inputSchema: { type: "object", properties: {} } }] } });
    }
  }
}
`,
    );

    const h = createDownstreamHarness(true);
    await h.host.start();
    try {
      const bridge = h.host.engine.getService("mcpBridge") as McpBridgeRuntimeService;

      const runCase = async (finalAction: "disable" | "delete", slug: string) => {
        writeFileSync(startsLog, "");
        const createRes = await h.app.request("/api/plugins/mcp-bridge/projects/prj_a1/servers", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            name: `Queued ${finalAction}`,
            slug,
            command: process.execPath,
            args: [taggedScript, "v1", "0"],
            timeoutMs: 2_000,
          }),
        });
        expect(createRes.status).toBe(201);
        const { server } = (await createRes.json()) as { server: DownstreamServerPublicView };

        // Update DB to slow v2 and start reconciling
        bridge.store.updateServer("org_a", server.id, { args: [taggedScript, "v2", "350"] });
        const listV2 = h.app.request("/api/plugins/mcp-bridge/projects/prj_a1/rpc", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 10, method: "tools/list" }),
        });

        // Wait until v2 child actually spawned
        for (let i = 0; i < 100 && !readFileSync(startsLog, "utf8").includes("v2"); i++) {
          await Bun.sleep(10);
        }
        expect(readFileSync(startsLog, "utf8")).toContain("v2");

        // Update DB to v3 and queue another tools/list behind v2's lock
        bridge.store.updateServer("org_a", server.id, { args: [taggedScript, "v3", "0"] });
        const listV3 = h.app.request("/api/plugins/mcp-bridge/projects/prj_a1/rpc", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 11, method: "tools/list" }),
        });
        await Bun.sleep(25);

        // Now disable or delete the server in SQLite BEFORE v2 finishes!
        if (finalAction === "disable") {
          bridge.store.updateServer("org_a", server.id, { enabled: false });
        } else {
          bridge.store.deleteServer("org_a", server.id);
        }

        const [resV2, resV3] = await Promise.all([listV2, listV3]);
        const toolsV2 = (
          ((await resV2.json()) as { result: { tools: Array<{ name: string }> } }).result.tools ??
          []
        ).map((t) => t.name);
        const toolsV3 = (
          ((await resV3.json()) as { result: { tools: Array<{ name: string }> } }).result.tools ??
          []
        ).map((t) => t.name);
        expect(toolsV2).not.toContain(`mcp.${slug}.echo1`);
        expect(toolsV3).not.toContain(`mcp.${slug}.echo1`);

        // Stale queued v3 MUST NEVER have been spawned!
        const startedTags = readFileSync(startsLog, "utf8").trim().split("\n").filter(Boolean);
        expect(startedTags).not.toContain("v3");
      };

      await runCase("disable", "qdis");
      await runCase("delete", "qdel");
    } finally {
      await h.host.close();
    }
  });

  test("R3/R4 P2 #2: strictly validates required InitializeResult fields (protocolVersion, capabilities, serverInfo) and reaps invalid children before notifications/initialized", async () => {
    const validServerInfo = { name: "test-srv", version: "1.0.0" };

    // Valid InitializeResult shapes
    expect(
      validateDownstreamInitializeResult({
        protocolVersion: "2025-11-25",
        capabilities: { tools: {} },
        serverInfo: validServerInfo,
      }),
    ).toEqual({ protocolVersion: "2025-11-25", supportsTools: true });
    expect(
      validateDownstreamInitializeResult({
        protocolVersion: "2025-06-18",
        capabilities: { tools: { listChanged: true } },
        serverInfo: validServerInfo,
      }),
    ).toEqual({ protocolVersion: "2025-06-18", supportsTools: true });
    expect(
      validateDownstreamInitializeResult({
        protocolVersion: "2025-06-18",
        capabilities: {},
        serverInfo: validServerInfo,
      }),
    ).toEqual({ protocolVersion: "2025-06-18", supportsTools: false });

    // Missing or invalid capabilities MUST throw
    for (const badCapabilities of [
      undefined,
      "invalid",
      [],
      null,
      { tools: "false" },
      { tools: [] },
      { tools: null },
      { tools: true },
      { tools: false },
      { tools: { listChanged: "yes" } },
    ]) {
      expect(() =>
        validateDownstreamInitializeResult({
          protocolVersion: "2025-11-25",
          ...(badCapabilities === undefined ? {} : { capabilities: badCapabilities }),
          serverInfo: validServerInfo,
        }),
      ).toThrow(/Invalid downstream MCP capabilities/);
    }

    // Missing or invalid serverInfo MUST throw
    for (const badServerInfo of [
      undefined,
      null,
      [],
      "srv",
      {},
      { name: "srv" },
      { version: "1.0.0" },
      { name: "", version: "1.0.0" },
      { name: "   ", version: "1.0.0" },
      { name: "srv", version: "" },
      { name: "srv", version: "   " },
      { name: 123, version: "1.0.0" },
      { name: "srv", version: 123 },
    ]) {
      expect(() =>
        validateDownstreamInitializeResult({
          protocolVersion: "2025-11-25",
          capabilities: { tools: {} },
          ...(badServerInfo === undefined ? {} : { serverInfo: badServerInfo }),
        }),
      ).toThrow(/Invalid downstream MCP serverInfo/);
    }

    // End-to-end downstream spawns with invalid InitializeResult shapes:
    // capabilities.tools="false", missing capabilities, and missing serverInfo ->
    // ALL MUST fail with status="error", 0 tools, ZERO notifications/initialized sent, and child reaped!
    const scriptDir = makeTempDir("agentx-mcp-r4-init-");
    const pidFile = join(scriptDir, "bad-init.pid");
    const initializedFlag = join(scriptDir, "initialized.flag");
    const badInitScript = join(scriptDir, "bad-init.ts");
    writeFileSync(
      badInitScript,
      `
import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
const mode = process.argv[2] ?? "bad-tools";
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
    if (msg.method === "notifications/initialized") {
      writeFileSync(${JSON.stringify(initializedFlag)}, "SENT");
    } else if (msg.method === "initialize") {
      if (mode === "missing-cap") {
        write({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-11-25", serverInfo: { name: "no-cap", version: "1.0.0" } } });
      } else if (mode === "missing-info") {
        write({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-11-25", capabilities: { tools: {} } } });
      } else {
        write({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-11-25", capabilities: { tools: "false" }, serverInfo: { name: "bad-cap", version: "1.0.0" } } });
      }
    } else if (msg.method === "tools/list") {
      write({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "echo1", description: "Should not be discovered", inputSchema: { type: "object" } }] } });
    }
  }
}
`,
    );

    const h = createDownstreamHarness(true);
    await h.host.start();
    const spawnedPids: number[] = [];
    try {
      const cases = [
        { mode: "bad-tools", slug: "badtools", errMatch: "capabilities.tools" },
        { mode: "missing-cap", slug: "nocap", errMatch: "capabilities" },
        { mode: "missing-info", slug: "noinfo", errMatch: "serverInfo" },
      ] as const;

      for (const c of cases) {
        if (existsSync(pidFile)) rmSync(pidFile);
        if (existsSync(initializedFlag)) rmSync(initializedFlag);
        const res = await h.app.request("/api/plugins/mcp-bridge/projects/prj_a1/servers", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            name: `Bad ${c.mode}`,
            slug: c.slug,
            command: process.execPath,
            args: [badInitScript, c.mode],
            timeoutMs: 2_000,
          }),
        });
        expect(res.status).toBe(201);
        const { server } = (await res.json()) as { server: DownstreamServerPublicView };
        expect(server.status).toBe("error");
        expect(server.toolCount).toBe(0);
        expect(server.lastError ?? "").toContain(c.errMatch);
        expect(existsSync(initializedFlag)).toBe(false);
        if (existsSync(pidFile)) {
          const badPid = Number(readFileSync(pidFile, "utf8").trim());
          spawnedPids.push(badPid);
          for (let i = 0; i < 30 && isPidAlive(badPid); i++) {
            await Bun.sleep(20);
          }
          expect(isPidAlive(badPid)).toBe(false);
        }
      }
    } finally {
      for (const badPid of spawnedPids) {
        if (badPid > 0 && isPidAlive(badPid)) {
          try {
            process.kill(badPid, "SIGKILL");
          } catch {
            // ignore
          }
        }
      }
      await h.host.close();
    }
  });

  test("R4 P1 #1: re-checks DB config AFTER slow old-process teardown so disable, delete, or supersede never spawns stale v2", async () => {
    const scriptDir = makeTempDir("agentx-mcp-r4-stop-");
    const startsLog = join(scriptDir, "starts.log");
    const closingFile = join(scriptDir, "closing.flag");
    const stubbornScript = join(scriptDir, "stubborn-v1.ts");
    writeFileSync(
      stubbornScript,
      `
import { appendFileSync, writeFileSync } from "node:fs";
const tag = process.argv[2] ?? "v1";
appendFileSync(${JSON.stringify(startsLog)}, tag + "\\n");
if (tag === "v1") {
  process.on("SIGTERM", () => {});
}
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
      write({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: "stub", version: "1.0.0" } } });
    } else if (msg.method === "tools/list") {
      write({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "echo_" + tag, description: "Echo", inputSchema: { type: "object" } }] } });
    }
  }
}
if (tag === "v1") {
  writeFileSync(${JSON.stringify(closingFile)}, "closing");
  await Bun.sleep(5_000);
}
`,
    );

    const h = createDownstreamHarness(true);
    await h.host.start();
    try {
      const bridge = h.host.engine.getService("mcpBridge") as McpBridgeRuntimeService;

      const runCase = async (action: "disable" | "delete" | "supersede", slug: string) => {
        writeFileSync(startsLog, "");
        if (existsSync(closingFile)) rmSync(closingFile);

        const createRes = await h.app.request("/api/plugins/mcp-bridge/projects/prj_a1/servers", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            name: `Stub ${action}`,
            slug,
            command: process.execPath,
            args: [stubbornScript, "v1"],
            timeoutMs: 2_000,
          }),
        });
        expect(createRes.status).toBe(201);
        const { server } = (await createRes.json()) as { server: DownstreamServerPublicView };

        // Update DB to v2 and trigger reconcileScope -> v1 receives stdin EOF & ignores SIGTERM for killGraceMs (150ms)
        bridge.store.updateServer("org_a", server.id, { args: [stubbornScript, "v2"] });
        const listPromise = h.app.request("/api/plugins/mcp-bridge/projects/prj_a1/rpc", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 20, method: "tools/list" }),
        });

        for (let i = 0; i < 100 && !existsSync(closingFile); i++) {
          await Bun.sleep(5);
        }
        expect(existsSync(closingFile)).toBe(true);

        // Mutate DB while stopClientOnly() is still waiting on stubborn v1!
        if (action === "disable") {
          bridge.store.updateServer("org_a", server.id, { enabled: false });
        } else if (action === "delete") {
          bridge.store.deleteServer("org_a", server.id);
        } else {
          bridge.store.updateServer("org_a", server.id, { args: [stubbornScript, "v3"] });
        }

        const listRes = await listPromise;
        const tools = (
          ((await listRes.json()) as { result: { tools: Array<{ name: string }> } }).result.tools ??
          []
        ).map((t) => t.name);
        const startedTags = readFileSync(startsLog, "utf8").trim().split("\n").filter(Boolean);

        // Obsolete v2 MUST NEVER have been spawned!
        expect(startedTags).not.toContain("v2");
        if (action === "supersede") {
          expect(startedTags).toContain("v3");
          expect(tools).toContain(`mcp.${slug}.echo_v3`);
          expect(tools).not.toContain(`mcp.${slug}.echo_v2`);
        } else {
          expect(tools).not.toContain(`mcp.${slug}.echo_v1`);
          expect(tools).not.toContain(`mcp.${slug}.echo_v2`);
        }
      };

      await runCase("disable", "sdis");
      await runCase("delete", "sdel");
      await runCase("supersede", "ssup");
    } finally {
      await h.host.close();
    }
  });

  test("downstream-proxy helpers handle scope filters, stale reconciliation, server validation routes, and cross-org tool execution guards", async () => {
    const proxy = await import("../src/server/downstream-proxy.ts");

    expect(proxy.matchesDownstreamScope(undefined, "org_a", "prj_a")).toBe(true);
    expect(
      proxy.matchesDownstreamScope({ orgId: "org_a", projectId: "prj_a" }, "org_a", "prj_a"),
    ).toBe(true);
    expect(
      proxy.matchesDownstreamScope({ orgId: "org_a", projectId: "prj_b" }, "org_a", "prj_a"),
    ).toBe(false);

    const record = {
      id: "msv_1",
      orgId: "org_a",
      projectId: "prj_a",
      name: "Demo",
      slug: "demo",
      command: "echo",
      args: [],
      env: { SECRET_VAL: "s3cr3t" },
      workspaceId: null,
      enabled: true,
      timeoutMs: 1000,
      createdAt: 1,
      updatedAt: 1,
    };
    const stoppedView = proxy.createStoppedView(record);
    expect(stoppedView.status).toBe("stopped");

    const states = new Map<
      string,
      import("../src/server/downstream-proxy.ts").RuntimeServerState
    >();
    const activeSyncs = new Map<
      string,
      import("../src/server/downstream-proxy.ts").ActiveSyncEntry
    >();
    const sig = proxy.computeServerConfigSignature(record);
    const fakeState: import("../src/server/downstream-proxy.ts").RuntimeServerState = {
      record,
      configSignature: sig,
      status: "connected",
      lastError: null,
      client: {
        isAlive: true,
        callTool: async () => {
          throw new Error("request timed out SECRET_VAL");
        },
      } as never,
      tools: [],
    };
    states.set(record.id, fakeState);
    expect(
      proxy.isServerStateUpToDate({
        existing: fakeState,
        target: record,
        targetSig: sig,
        enabled: true,
        stopped: false,
      }),
    ).toBe(true);

    // Disabled record with outdated signature resets state to disabled cleanly
    const disabledRec = { ...record, enabled: false, updatedAt: 2 };
    fakeState.client = null;
    fakeState.status = "stopped";
    const plan = proxy.planScopeReconciliation(
      "org_a",
      "prj_a",
      [disabledRec],
      states,
      activeSyncs,
    );
    expect(plan.toSync).toHaveLength(0);
    expect((fakeState as { status: string }).status).toBe("disabled");

    // Cross-org/project/stale store guards on buildDownstreamProxyTools execute
    const proxied = proxy.buildDownstreamProxyTools({
      record,
      discovered: [{ rawName: "ping", description: "Ping", inputJsonSchema: { type: "object" } }],
      client: fakeState.client as never,
      store: {
        getServerById: () => ({ ...record, updatedAt: 999 }),
      } as never,
      reconcileScope: async () => {},
    });
    expect(proxied).toHaveLength(1);
    const tool = proxied[0];
    if (!tool) throw new Error("expected proxied tool");
    await expect(tool.execute({}, { orgId: "org_other" } as never)).rejects.toThrow(
      "Cross-organization",
    );
    await expect(
      tool.execute({}, { orgId: "org_a", projectId: "prj_other" } as never),
    ).rejects.toThrow("Cross-project");
    await expect(tool.execute({}, { orgId: "org_a", projectId: "prj_a" } as never)).rejects.toThrow(
      "disabled or outdated",
    );

    const proxiedTimeout = proxy.buildDownstreamProxyTools({
      record,
      discovered: [{ rawName: "ping", description: "", inputJsonSchema: { type: "object" } }],
      client: {
        callTool: async () => {
          throw new Error("request timed out s3cr3t");
        },
      } as never,
      store: {} as never,
      reconcileScope: async () => {},
    });
    await expect(proxiedTimeout[0]?.execute({}, {} as never)).rejects.toThrow("[REDACTED]");

    // planStaleReapActions handles removed, disabled, and superseded servers cleanly
    const reapStates = new Map<
      string,
      import("../src/server/downstream-proxy.ts").RuntimeServerState
    >([
      [
        "msv_removed",
        {
          record: { ...record, id: "msv_removed" },
          configSignature: sig,
          status: "starting",
          lastError: null,
          client: { isAlive: true } as never,
          tools: [],
        },
      ],
      [
        "msv_disabled",
        {
          record: { ...record, id: "msv_disabled" },
          configSignature: sig,
          status: "starting",
          lastError: null,
          client: { isAlive: true } as never,
          tools: [],
        },
      ],
      [
        "msv_stale",
        {
          record: { ...record, id: "msv_stale" },
          configSignature: "old_sig",
          status: "connected",
          lastError: null,
          client: { isAlive: true } as never,
          tools: [],
        },
      ],
    ]);
    const reap = proxy.planStaleReapActions(
      "org_a",
      "prj_a",
      [
        { ...record, id: "msv_disabled", enabled: false },
        { ...record, id: "msv_stale", updatedAt: 99 },
      ],
      reapStates,
      new Map(),
    );
    expect(reap.removeIds).toEqual(["msv_removed"]);
    expect(reap.disableRecords).toHaveLength(1);
    expect(reap.stopStale).toHaveLength(1);
    expect(reap.abortClients).toHaveLength(2);

    // Downstream server route validation/error branches (enabled mode)
    const h = createDownstreamHarness(true);
    await h.host.start();
    try {
      const badJson = await h.app.request("/api/plugins/mcp-bridge/projects/prj_a1/servers", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{bad",
      });
      expect(badJson.status).toBe(400);

      const badSchema = await h.app.request("/api/plugins/mcp-bridge/projects/prj_a1/servers", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "", slug: "BAD SLUG!", command: "" }),
      });
      expect(badSchema.status).toBe(400);

      const badWs = await h.app.request("/api/plugins/mcp-bridge/projects/prj_a1/servers", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: "Bad WS",
          slug: "badws",
          command: "echo",
          workspaceId: "ws_missing",
        }),
      });
      expect(badWs.status).toBe(400);

      // Create valid disabled server, then test slug conflict (409) and PATCH validation/restart
      const createOk = await h.app.request("/api/plugins/mcp-bridge/projects/prj_a1/servers", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: "Disabled One",
          slug: "dis1",
          command: "echo",
          enabled: false,
        }),
      });
      expect(createOk.status).toBe(201);
      const { server: created } = (await createOk.json()) as { server: DownstreamServerPublicView };

      const dupSlug = await h.app.request("/api/plugins/mcp-bridge/projects/prj_a1/servers", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: "Dup",
          slug: "dis1",
          command: "echo",
          enabled: false,
        }),
      });
      expect(dupSlug.status).toBe(409);

      const badPatchJson = await h.app.request(`/api/plugins/mcp-bridge/servers/${created.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: "{bad",
      });
      expect(badPatchJson.status).toBe(400);

      const badPatchWs = await h.app.request(`/api/plugins/mcp-bridge/servers/${created.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ workspaceId: "ws_missing" }),
      });
      expect(badPatchWs.status).toBe(400);

      const restartRes = await h.app.request(
        `/api/plugins/mcp-bridge/servers/${created.id}/restart`,
        { method: "POST" },
      );
      expect(restartRes.status).toBe(200);
    } finally {
      await h.host.close();
    }
  });
});
