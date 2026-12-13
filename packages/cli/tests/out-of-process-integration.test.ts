import { describe, expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createKernel } from "@agentx/kernel";
import { createMcpBridgePlugin } from "@agentx/plugin-mcp-bridge";
import fakeRuntimePlugin from "@agentx/plugin-runtime-fake";
import { loadLocalDirectoryPlugins } from "../src/builtins.ts";
import { runCli } from "../src/cli.ts";
import { loadMcpToolLocalPlugins } from "../src/mcp-plugins.ts";

const EXAMPLE_PY_DIR = resolve(import.meta.dir, "../../../plugins/example-python-hello");

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe("Out-of-process Python plugin full Kernel + HTTP + Orchestrator + MCP CLI integration (M3 Batch 7)", () => {
  test("loads local Python plugin into Kernel, serves slash commands, hooks, HTTP routes, MCP bridge HTTP/CLI, hot-reload, and clean shutdown", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agentx-oop-kernel-"));
    const dataDir = join(dir, "data");
    const dbPath = join(dataDir, "agentx.db");
    const pluginsDir = join(dataDir, "plugins");
    mkdirSync(pluginsDir, { recursive: true });
    cpSync(EXAMPLE_PY_DIR, join(pluginsDir, "example-python-hello"), { recursive: true });

    // Also place an unrelated out-of-process plugin without contributes.mcpTools that writes a sentinel if spawned
    const nonMcpDir = join(pluginsDir, "non-mcp-py");
    const nonMcpSentinel = join(dir, "non-mcp.spawned");
    mkdirSync(nonMcpDir, { recursive: true });
    writeFileSync(
      join(nonMcpDir, "plugin.json"),
      JSON.stringify({
        id: "non-mcp-py",
        name: "Non MCP Python",
        version: "1.0.0",
        engineVersion: "^2.0.0",
        mode: "out-of-process",
        process: { command: "python3", args: ["-u", "plugin.py"] },
        inject: { required: [], optional: [] },
        provides: [],
        permissions: [],
      }),
    );
    writeFileSync(
      join(nonMcpDir, "plugin.py"),
      `import json, sys
with open(${JSON.stringify(nonMcpSentinel)}, "w") as f: f.write("spawned")
for line in sys.stdin:
    m = json.loads(line)
    if m.get("method") == "plugin/initialize":
        sys.stdout.write(json.dumps({"jsonrpc": "2.0", "id": m["id"], "result": {"protocolVersion": "2.0"}}) + "\\n")
        sys.stdout.flush()
`,
    );

    const kernel = createKernel({ dbPath, setupToken: "oop-setup-token" });
    kernel.engine.register(fakeRuntimePlugin);
    kernel.engine.register(createMcpBridgePlugin({ dbPath, dataDir }));

    const localPlugins = await loadLocalDirectoryPlugins(pluginsDir);
    expect(localPlugins.map((p) => p.manifest.id).sort()).toEqual([
      "example-python-hello",
      "non-mcp-py",
    ]);
    const pyPluginDef = localPlugins.find((p) => p.manifest.id === "example-python-hello");
    expect(pyPluginDef).toBeDefined();
    if (pyPluginDef) kernel.engine.register(pyPluginDef);

    const startRes = await kernel.start();
    expect(startRes.failed).toEqual([]);
    // non-mcp-py was not registered in this kernel yet -> sentinel must not exist
    expect(existsSync(nonMcpSentinel)).toBe(false);

    let firstPid = 0;
    let reloadedPid = 0;
    const server = kernel.listen(0, "127.0.0.1");
    const baseUrl = `http://127.0.0.1:${server.port}`;

    try {
      // Setup owner user, org, project, channel
      const setup = await kernel.auth.setupAdmin({
        setupToken: "oop-setup-token",
        username: "owner",
        displayName: "Owner",
        password: "password123",
        orgName: "OOP Org",
      });
      const token = setup.token;
      const org = setup.org;
      const ws = kernel.chat.createWorkspace({
        orgId: org.id,
        name: "OOP WS",
        path: dir,
        createdBy: setup.user.id,
      });
      const project = kernel.chat.createProject({
        orgId: org.id,
        name: "OOP Project",
        workspaceId: ws.id,
        createdBy: setup.user.id,
      });
      const channel = kernel.chat.createChannel({
        orgId: org.id,
        projectId: project.id,
        type: "text",
        name: "general",
      });

      // 1. Public & authenticated HTTP routes via live Kernel HTTP server
      const healthRes = await fetch(`${baseUrl}/api/plugins/example-python-hello/health`);
      expect(healthRes.status).toBe(200);
      const healthJson = (await healthRes.json()) as { status: string; pid: number };
      expect(healthJson.status).toBe("healthy");
      firstPid = healthJson.pid;
      expect(firstPid).toBeGreaterThan(0);

      const unauthRes = await fetch(`${baseUrl}/api/plugins/example-python-hello/status`);
      expect(unauthRes.status).toBe(401);

      const statusRes = await fetch(`${baseUrl}/api/plugins/example-python-hello/status`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      expect(statusRes.status).toBe(200);
      const statusJson = (await statusRes.json()) as {
        ok: boolean;
        pid: number;
        userId: string;
        hasAuthorizationHeader: boolean;
      };
      expect(statusJson.ok).toBe(true);
      expect(statusJson.pid).toBe(firstPid);
      expect(statusJson.userId).toBe(setup.user.id);
      expect(statusJson.hasAuthorizationHeader).toBe(false);

      // 2. Slash command `/pyhello` via real Kernel Orchestrator (persists counter in SQLite plugin_kv)
      const cmdMsg = await kernel.orchestrator.sendMessage({
        orgId: org.id,
        conversationType: "channel",
        conversationId: channel.id,
        senderId: setup.user.id,
        body: "/pyhello Kernel",
      });
      expect(cmdMsg.body).toContain(`pid=${firstPid}`);
      expect(cmdMsg.body).toContain("count=1): Kernel");

      // 3. Hook `message.beforeSend` transforms `[py-upper]` and blocks `[py-block]`
      const upperMsg = await kernel.orchestrator.sendMessage({
        orgId: org.id,
        conversationType: "channel",
        conversationId: channel.id,
        senderId: setup.user.id,
        body: "[py-upper] shout from python",
      });
      expect(upperMsg.body).toBe("SHOUT FROM PYTHON");

      await expect(
        kernel.orchestrator.sendMessage({
          orgId: org.id,
          conversationType: "channel",
          conversationId: channel.id,
          senderId: setup.user.id,
          body: "contains [py-block] marker",
        }),
      ).rejects.toThrow("Blocked by Python plugin hook");

      // 4. MCP Bridge HTTP JSON-RPC discovers & executes Python MCP tools
      const rpcHeaders = {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      };
      const listRpc = await fetch(`${baseUrl}/api/plugins/mcp-bridge/projects/${project.id}/rpc`, {
        method: "POST",
        headers: rpcHeaders,
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      });
      expect(listRpc.status).toBe(200);
      const listedTools = (
        (await listRpc.json()) as { result: { tools: Array<{ name: string }> } }
      ).result.tools.map((t) => t.name);
      expect(listedTools).toContain("py_echo");
      expect(listedTools).toContain("py_kv_counter");

      const callRpc = await fetch(`${baseUrl}/api/plugins/mcp-bridge/projects/${project.id}/rpc`, {
        method: "POST",
        headers: rpcHeaders,
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "py_kv_counter", arguments: { scopeKey: "mcp", key: "k1" } },
        }),
      });
      expect(callRpc.status).toBe(200);
      const callJson = (await callRpc.json()) as {
        result: { content: Array<{ text: string }> };
      };
      expect(JSON.parse(callJson.result.content[0]?.text ?? "{}")).toMatchObject({
        key: "k1",
        count: 1,
        pid: firstPid,
      });

      // 5. Hot reload replaces Python process cleanly and preserves SQLite KV state
      const reloadedList = await loadLocalDirectoryPlugins(pluginsDir);
      const reloadedDef = reloadedList.find((p) => p.manifest.id === "example-python-hello");
      expect(reloadedDef).toBeDefined();
      if (reloadedDef) {
        await kernel.engine.reloadPlugin("example-python-hello", reloadedDef);
      }
      await Bun.sleep(40);
      expect(isPidAlive(firstPid)).toBe(false);

      const cmdMsg2 = await kernel.orchestrator.sendMessage({
        orgId: org.id,
        conversationType: "channel",
        conversationId: channel.id,
        senderId: setup.user.id,
        body: "/pyhello Reloaded",
      });
      expect(cmdMsg2.body).toContain("count=2): Reloaded");
      const m = cmdMsg2.body.match(/pid=(\d+)/);
      reloadedPid = Number(m?.[1] ?? 0);
      expect(reloadedPid).toBeGreaterThan(0);
      expect(reloadedPid).not.toBe(firstPid);

      // 6. `agentx mcp` CLI mode loads ONLY MCP-advertising out-of-process plugins (skips non-mcp-py before spawn!)
      const mcpLocals = await loadMcpToolLocalPlugins(pluginsDir);
      expect(mcpLocals.map((p) => p.manifest.id)).toEqual(["example-python-hello"]);
      expect(existsSync(nonMcpSentinel)).toBe(false);

      const outLines: string[] = [];
      const encoder = new TextEncoder();
      const stdioInput = new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(
            encoder.encode(
              `${JSON.stringify({ jsonrpc: "2.0", id: 10, method: "tools/list" })}\n` +
                `${JSON.stringify({ jsonrpc: "2.0", id: 11, method: "tools/call", params: { name: "py_kv_counter", arguments: { scopeKey: "mcp", key: "k1" } } })}\n`,
            ),
          );
          c.close();
        },
      });
      const cliExit = await runCli(
        ["mcp", "--db", dbPath, "--data-dir", dataDir, "--org", org.id, "--project", project.id],
        {
          input: stdioInput,
          writeOut: (s) => outLines.push(s),
          writeErr: () => {},
        },
      );
      expect(cliExit).toBe(0);
      expect(existsSync(nonMcpSentinel)).toBe(false);
      const parsedOut = outLines
        .join("")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as Record<string, unknown>);
      const listResp = parsedOut.find((r) => r.id === 10) as {
        result: { tools: Array<{ name: string }> };
      };
      expect(listResp.result.tools.map((t) => t.name)).toContain("py_echo");
      expect(listResp.result.tools.map((t) => t.name)).toContain("py_kv_counter");

      const callResp = parsedOut.find((r) => r.id === 11) as {
        result: { content: Array<{ text: string }> };
      };
      // Persisted SQLite KV incremented from 1 (HTTP RPC) -> 2 (CLI stdio)!
      expect(JSON.parse(callResp.result.content[0]?.text ?? "{}").count).toBe(2);
    } finally {
      server.stop(true);
      await kernel.shutdown();
      await Bun.sleep(50);
      if (firstPid > 0) expect(isPidAlive(firstPid)).toBe(false);
      if (reloadedPid > 0) expect(isPidAlive(reloadedPid)).toBe(false);
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);
});
