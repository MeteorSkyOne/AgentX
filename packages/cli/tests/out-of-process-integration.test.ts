import { describe, expect, test } from "bun:test";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createKernel } from "@agentx/kernel";
import { createMcpBridgePlugin } from "@agentx/plugin-mcp-bridge";
import fakeRuntimePlugin from "@agentx/plugin-runtime-fake";
import { createOutOfProcessPlugin } from "@agentx/plugin-sdk";
import { loadLocalDirectoryPlugins } from "../src/builtins.ts";
import { assembleAgentX, runCli } from "../src/cli.ts";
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

      // 7. R1 P2 #2: Concurrent py_kv_counter & /pyhello calls never lose updates
      const counterTool = kernel.mcp.get("py_kv_counter");
      expect(counterTool).toBeDefined();
      for (const key of ["k-conc-1", "k-conc-2", "k-conc-3"]) {
        const batch = await Promise.all(
          Array.from(
            { length: 8 },
            () =>
              counterTool?.execute({ scopeKey: "concurrent", key }) as Promise<{
                content: Array<{ text: string }>;
              }>,
          ),
        );
        const counts = batch
          .map((r) => (JSON.parse(r.content[0]?.text ?? "{}") as { count: number }).count)
          .sort((a, b) => a - b);
        expect(counts).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
        const ninth = (await counterTool?.execute({ scopeKey: "concurrent", key })) as {
          content: Array<{ text: string }>;
        };
        expect((JSON.parse(ninth.content[0]?.text ?? "{}") as { count: number }).count).toBe(9);
      }

      const cmdBatch = await Promise.all(
        Array.from({ length: 6 }, (_, idx) =>
          kernel.orchestrator.sendMessage({
            orgId: org.id,
            conversationType: "channel",
            conversationId: channel.id,
            senderId: setup.user.id,
            body: `/pyhello burst-${idx}`,
          }),
        ),
      );
      const cmdCounts = cmdBatch
        .map((m) => Number(m.body.match(/count=(\d+)/)?.[1] ?? 0))
        .sort((a, b) => a - b);
      // Previously 2 (/pyhello AgentX + /pyhello Reloaded), so 6 concurrent calls must yield 3..8!
      expect(cmdCounts).toEqual([3, 4, 5, 6, 7, 8]);
    } finally {
      server.stop(true);
      await kernel.shutdown();
      await Bun.sleep(50);
      if (firstPid > 0) expect(isPidAlive(firstPid)).toBe(false);
      if (reloadedPid > 0) expect(isPidAlive(reloadedPid)).toBe(false);
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  test("R1 P2 #3: unexpected Python exit transitions plugin to failed, revokes tools/hooks/routes so chat continues, and reload restores full behavior", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agentx-oop-crash-"));
    const dataDir = join(dir, "data");
    const dbPath = join(dataDir, "agentx.db");
    const pluginsDir = join(dataDir, "plugins");
    const pyTargetDir = join(pluginsDir, "example-python-hello");
    mkdirSync(pyTargetDir, { recursive: true });
    cpSync(EXAMPLE_PY_DIR, pyTargetDir, { recursive: true });

    const kernel = await assembleAgentX({
      dbPath,
      dataDir,
      pluginsDir,
      setupToken: "setup-oop-crash",
    });
    const startRes = await kernel.start();
    expect(startRes.failed).toEqual([]);
    const server = kernel.listen(0, "127.0.0.1");
    const baseUrl = `http://127.0.0.1:${server.port}`;

    try {
      const setup = await kernel.auth.setupAdmin({
        setupToken: "setup-oop-crash",
        username: "admin",
        displayName: "Admin",
        password: "password123",
        orgName: "Crash Org",
      });
      const ws = kernel.chat.createWorkspace({
        orgId: setup.org.id,
        name: "ws",
        path: dir,
        createdBy: setup.user.id,
      });
      const project = kernel.chat.createProject({
        orgId: setup.org.id,
        name: "proj",
        workspaceId: ws.id,
        createdBy: setup.user.id,
      });
      const channel = kernel.chat.createChannel({
        orgId: setup.org.id,
        projectId: project.id,
        type: "text",
        name: "general",
      });

      const sendRegular = () =>
        kernel.orchestrator.sendMessage({
          orgId: setup.org.id,
          conversationType: "channel",
          conversationId: channel.id,
          senderId: setup.user.id,
          body: "regular message",
        });

      const healthBefore = (await fetch(`${baseUrl}/api/plugins/example-python-hello/health`).then(
        (r) => r.json(),
      )) as { pid: number };
      expect(healthBefore.pid).toBeGreaterThan(0);
      expect((await sendRegular()).body).toBe("regular message");
      expect(kernel.mcp.get("py_echo")).toBeDefined();

      // Kill Python child unexpectedly
      process.kill(healthBefore.pid, "SIGTERM");
      for (
        let i = 0;
        i < 60 && kernel.engine.getSnapshot("example-python-hello").state !== "failed";
        i++
      ) {
        await Bun.sleep(20);
      }

      // Plugin transitions to failed, MCP tool & HTTP route & fail_closed hook are cleanly revoked
      expect(kernel.engine.getSnapshot("example-python-hello").state).toBe("failed");
      expect(kernel.mcp.get("py_echo")).toBeUndefined();
      expect((await sendRegular()).body).toBe("regular message");
      const healthAfterCrash = await fetch(`${baseUrl}/api/plugins/example-python-hello/health`);
      expect(healthAfterCrash.status).toBe(404);

      // Reload restores plugin to active and re-enables fail_closed hook & tools
      await kernel.engine.reloadPlugin("example-python-hello");
      expect(kernel.engine.getSnapshot("example-python-hello").state).toBe("active");
      expect(kernel.mcp.get("py_echo")).toBeDefined();
      expect((await sendRegular()).body).toBe("regular message");
      await expect(
        kernel.orchestrator.sendMessage({
          orgId: setup.org.id,
          conversationType: "channel",
          conversationId: channel.id,
          senderId: setup.user.id,
          body: "blocked [py-block]",
        }),
      ).rejects.toThrow(/Blocked by Python plugin hook/);
      expect((await fetch(`${baseUrl}/api/plugins/example-python-hello/health`)).status).toBe(200);
    } finally {
      server.stop(true);
      await kernel.shutdown();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 20_000);

  test("R1 P1 #2: CLI start & mcp reap stubborn Python plugins on slow-init SIGTERM, double SIGTERM, and listen failure", async () => {
    const bundleDir = mkdtempSync(join(tmpdir(), "agentx-oop-cli-bundle-"));
    const bundleFile = join(bundleDir, "cli.js");
    const buildProc = Bun.spawn(
      [
        process.execPath,
        "build",
        resolve(import.meta.dir, "../src/index.ts"),
        "--target=bun",
        `--outfile=${bundleFile}`,
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    expect(await buildProc.exited).toBe(0);

    const makeStubbornPlugin = (pluginsDir: string, phase: "init" | "double") => {
      const pDir = join(pluginsDir, "probe");
      mkdirSync(pDir, { recursive: true });
      writeFileSync(
        join(pDir, "plugin.json"),
        JSON.stringify({
          id: "probe",
          name: "Probe",
          version: "1.0.0",
          mode: "out-of-process",
          process: {
            command: "python3",
            args: ["-u", "plugin.py", phase],
            startupTimeoutMs: 10_000,
            gracefulKillTimeoutMs: 250,
          },
          contributes: { mcpTools: ["probe_tool"] },
        }),
      );
      writeFileSync(
        join(pDir, "plugin.py"),
        `import json, os, pathlib, signal, subprocess, sys, time
signal.signal(signal.SIGTERM, signal.SIG_IGN)
gc = subprocess.Popen(["python3", "-u", "-c", "import signal, time; signal.signal(signal.SIGTERM, signal.SIG_IGN); time.sleep(30)"])
pathlib.Path("gc.pid").write_text(str(gc.pid))
for line in sys.stdin:
    m = json.loads(line)
    if m.get("method") == "plugin/initialize":
        pathlib.Path("pid").write_text(str(os.getpid()))
        if sys.argv[1] == "init":
            time.sleep(6)
        print(json.dumps({"jsonrpc": "2.0", "id": m["id"], "result": {"protocolVersion": "2.0"}}), flush=True)
    elif m.get("method") == "plugin/drain":
        print(json.dumps({"jsonrpc": "2.0", "id": m["id"], "result": {}}), flush=True)
    elif m.get("method") == "plugin/shutdown":
        pathlib.Path("shutdown").touch()
        time.sleep(6)
`,
      );
      return pDir;
    };

    const waitForFile = async (filePath: string, timeoutMs = 4_000) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (existsSync(filePath) && readFileSync(filePath, "utf8").trim().length > 0) return;
        await Bun.sleep(15);
      }
      throw new Error(`Timed out waiting for ${filePath}`);
    };

    const runScenario = async (mode: "start" | "mcp", phase: "init" | "double") => {
      const td = mkdtempSync(join(tmpdir(), `agentx-oop-sig-${mode}-${phase}-`));
      const pDir = makeStubbornPlugin(join(td, "plugins"), phase);
      const args = [
        process.execPath,
        bundleFile,
        mode,
        "--data-dir",
        td,
        ...(mode === "start" ? ["--port", "0"] : []),
      ];
      const proc = Bun.spawn(args, { stdin: "pipe", stdout: "pipe", stderr: "pipe" });
      let childPid = 0;
      let gcPid = 0;
      try {
        await waitForFile(join(pDir, "pid"));
        childPid = Number(readFileSync(join(pDir, "pid"), "utf8").trim());
        gcPid = Number(readFileSync(join(pDir, "gc.pid"), "utf8").trim());

        if (phase === "double") {
          const reader = proc.stdout.getReader();
          const dec = new TextDecoder();
          let buf = "";
          while (!buf.includes("listening on")) {
            const { value, done } = await reader.read();
            if (done) break;
            buf += dec.decode(value, { stream: true });
          }
          reader.releaseLock();
        }

        const t0 = Date.now();
        proc.kill("SIGTERM");
        if (phase === "double") {
          const deadline = Date.now() + 2_000;
          while (Date.now() < deadline && !existsSync(join(pDir, "shutdown"))) {
            await Bun.sleep(10);
          }
          proc.kill("SIGTERM");
        }
        const exitCode = await proc.exited;
        const elapsed = Date.now() - t0;
        expect(exitCode).toBe(0);
        expect(elapsed).toBeLessThan(2_500);
        await Bun.sleep(100);
        expect(isPidAlive(childPid)).toBe(false);
        expect(isPidAlive(gcPid)).toBe(false);
      } finally {
        try {
          proc.kill("SIGKILL");
        } catch {}
        if (childPid > 0) {
          try {
            process.kill(-childPid, "SIGKILL");
          } catch {}
        }
        rmSync(td, { recursive: true, force: true });
      }
    };

    try {
      await runScenario("start", "init");
      await runScenario("start", "double");
      await runScenario("mcp", "init");

      // Listen failure (port already occupied) cleans up started out-of-process child cleanly
      const occupied = Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        fetch: () => new Response("ok"),
      });
      const tdFail = mkdtempSync(join(tmpdir(), "agentx-oop-listen-fail-"));
      try {
        const pDir = makeStubbornPlugin(join(tdFail, "plugins"), "double");
        const errOut: string[] = [];
        const rc = await runCli(
          ["start", "--data-dir", tdFail, "--port", String(occupied.port), "--host", "127.0.0.1"],
          { writeOut: () => {}, writeErr: (s) => errOut.push(s) },
        );
        expect(rc).toBe(1);
        expect(errOut.join("")).toContain("AgentX start failed");
        const pid = Number(readFileSync(join(pDir, "pid"), "utf8").trim());
        await Bun.sleep(100);
        expect(isPidAlive(pid)).toBe(false);
      } finally {
        occupied.stop(true);
        rmSync(tdFail, { recursive: true, force: true });
      }
    } finally {
      rmSync(bundleDir, { recursive: true, force: true });
    }
  }, 45_000);

  test("R2 P1 #3: listen failure reaps stubborn Python plugins even when gracefulKillTimeoutMs is 3000ms, 10000ms, or shared across multiple plugins", async () => {
    const bundleDir = mkdtempSync(join(tmpdir(), "agentx-oop-p13-bundle-"));
    const bundleFile = join(bundleDir, "cli.js");
    const buildProc = Bun.spawn(
      [
        process.execPath,
        "build",
        resolve(import.meta.dir, "../src/index.ts"),
        "--target=bun",
        `--outfile=${bundleFile}`,
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    expect(await buildProc.exited).toBe(0);

    const writeStubborn = (pluginsDir: string, id: string, gracefulKillTimeoutMs: number) => {
      const pDir = join(pluginsDir, id);
      mkdirSync(pDir, { recursive: true });
      writeFileSync(
        join(pDir, "plugin.json"),
        JSON.stringify({
          id,
          name: id,
          version: "1.0.0",
          mode: "out-of-process",
          process: { command: "python3", args: ["-u", "plugin.py"], gracefulKillTimeoutMs },
        }),
      );
      writeFileSync(
        join(pDir, "plugin.py"),
        `import json, os, pathlib, signal, sys, time
signal.signal(signal.SIGTERM, signal.SIG_IGN)
pathlib.Path("pid").write_text(str(os.getpid()))
for line in sys.stdin:
    m = json.loads(line)
    if m.get("method") == "plugin/initialize":
        print(json.dumps({"jsonrpc": "2.0", "id": m["id"], "result": {"protocolVersion": "2.0"}}), flush=True)
    elif m.get("method") == "plugin/drain":
        print(json.dumps({"jsonrpc": "2.0", "id": m["id"], "result": {}}), flush=True)
    elif m.get("method") == "plugin/shutdown":
        break
time.sleep(30)
`,
      );
      return pDir;
    };

    const runListenFail = async (specs: Array<{ id: string; ms: number }>) => {
      const occupied = Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        fetch: () => new Response("busy"),
      });
      const td = mkdtempSync(join(tmpdir(), "agentx-oop-p13-"));
      const dirs = specs.map((s) => writeStubborn(join(td, "plugins"), s.id, s.ms));
      const proc = Bun.spawn(
        [
          process.execPath,
          bundleFile,
          "start",
          "--data-dir",
          td,
          "--host",
          "127.0.0.1",
          "--port",
          String(occupied.port),
        ],
        { stdout: "pipe", stderr: "pipe" },
      );
      try {
        const rc = await proc.exited;
        expect(rc).toBe(1);
        await Bun.sleep(150);
        for (const d of dirs) {
          const pid = Number(readFileSync(join(d, "pid"), "utf8").trim());
          expect(pid).toBeGreaterThan(0);
          expect(isPidAlive(pid)).toBe(false);
        }
      } finally {
        try {
          proc.kill("SIGKILL");
        } catch {}
        for (const d of dirs) {
          if (existsSync(join(d, "pid"))) {
            const pid = Number(readFileSync(join(d, "pid"), "utf8").trim());
            if (pid > 0) {
              try {
                process.kill(-pid, "SIGKILL");
              } catch {}
            }
          }
        }
        occupied.stop(true);
        rmSync(td, { recursive: true, force: true });
      }
    };

    try {
      await runListenFail([{ id: "stub-3s", ms: 3_000 }]);
      await runListenFail([{ id: "stub-10s", ms: 10_000 }]);
      await runListenFail([
        { id: "stub-a", ms: 3_000 },
        { id: "stub-b", ms: 3_000 },
      ]);
    } finally {
      rmSync(bundleDir, { recursive: true, force: true });
    }
  }, 45_000);

  test("R2 P1 #4: hanging plugin.state_changed(failed) listener cannot block kernel.shutdown() or leak sibling Python plugins", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agentx-r2-fault-shutdown-"));
    const kernel = createKernel({
      dbPath: join(dir, "store.db"),
      shutdownPluginTimeoutMs: 200,
    });
    const py = `import sys, json, pathlib, os
pathlib.Path(sys.argv[1]).write_text(str(os.getpid()))
for line in sys.stdin:
    m = json.loads(line)
    if m.get("method") == "plugin/initialize":
        print(json.dumps({"jsonrpc": "2.0", "id": m["id"], "result": {"protocolVersion": "2.0"}}))
    elif m.get("method") == "plugin/drain":
        print(json.dumps({"jsonrpc": "2.0", "id": m["id"], "result": {}}))
    elif m.get("method") == "plugin/shutdown":
        break`;

    for (const id of ["a-sibling", "z-subject"]) {
      kernel.engine.register(
        createOutOfProcessPlugin(
          {
            id,
            name: id,
            version: "1.0.0",
            engineVersion: "^2.0.0",
            mode: "out-of-process",
            inject: { required: [], optional: [] },
            provides: [],
            permissions: [],
            process: {
              command: "python3",
              args: ["-u", "-c", py, join(dir, id)],
              gracefulKillTimeoutMs: 100,
            },
          },
          { pluginDir: dir },
        ),
      );
    }

    let releaseListener!: () => void;
    const listenerGate = new Promise<void>((resolve) => {
      releaseListener = resolve;
    });
    let enteredFailed = false;
    const off = kernel.engine.events.subscribe("plugin.state_changed", "observer", async (raw) => {
      const p = raw as { pluginId?: string; state?: string };
      if (p.pluginId === "z-subject" && p.state === "failed") {
        enteredFailed = true;
        await listenerGate;
      }
    });

    const readPid = (id: string) => Number(readFileSync(join(dir, id), "utf8").trim());

    try {
      const startRes = await kernel.start();
      expect(startRes.failed).toEqual([]);

      const zPid = readPid("z-subject");
      const aPid = readPid("a-sibling");
      expect(isPidAlive(zPid)).toBe(true);
      expect(isPidAlive(aPid)).toBe(true);

      process.kill(zPid, "SIGTERM");
      for (let i = 0; i < 200 && !enteredFailed; i++) await Bun.sleep(10);
      expect(enteredFailed).toBe(true);

      const t0 = Date.now();
      await kernel.shutdown();
      const elapsed = Date.now() - t0;
      expect(elapsed).toBeLessThan(800);
      await Bun.sleep(80);
      expect(isPidAlive(aPid)).toBe(false);
      expect(isPidAlive(zPid)).toBe(false);
    } finally {
      releaseListener();
      off();
      await kernel.shutdown();
      for (const id of ["a-sibling", "z-subject"]) {
        const p = join(dir, id);
        if (existsSync(p)) {
          const pid = Number(readFileSync(p, "utf8").trim());
          if (pid > 0) {
            try {
              process.kill(-pid, "SIGKILL");
            } catch {}
          }
        }
      }
      rmSync(dir, { recursive: true, force: true });
    }
  }, 15_000);

  test("R3 P1 #4: reloadPlugin reaps stubborn long-graceful Python process before starting replacement, and stopPlugin -> kernel.shutdown tightens in-flight teardown", async () => {
    const py = `import json, os, pathlib, signal, sys, time
signal.signal(signal.SIGTERM, signal.SIG_IGN)
with open("pid", "a") as f:
    f.write(f"{os.getpid()}\\n")
def send(**m):
    print(json.dumps({"jsonrpc": "2.0", **m}), flush=True)
for line in sys.stdin:
    m = json.loads(line)
    name = m.get("method")
    if name == "plugin/initialize":
        send(id=m["id"], result={"protocolVersion": "2.0"})
    elif name == "plugin/drain":
        send(id=m["id"], result={})
    elif name == "plugin/shutdown":
        pathlib.Path("closing").touch()
while True:
    time.sleep(0.1)
`;
    const isNonZombieAlive = (pid: number): boolean => {
      try {
        return !readFileSync(`/proc/${pid}/stat`, "utf8").includes(") Z ");
      } catch {
        return false;
      }
    };

    // 1. Direct reloadPlugin with gracefulKillTimeoutMs (6500ms) > default dispose timeout (5000ms)
    const reloadDir = mkdtempSync(join(tmpdir(), "agentx-r3-reload-"));
    const kReload = createKernel({
      dbPath: join(reloadDir, "store.db"),
      shutdownPluginTimeoutMs: 400,
    });
    kReload.engine.register(
      createOutOfProcessPlugin(
        {
          id: "probe",
          name: "Probe",
          version: "1.0.0",
          engineVersion: "^2.0.0",
          mode: "out-of-process",
          inject: { required: [], optional: [] },
          provides: [],
          permissions: [],
          process: {
            command: "python3",
            args: ["-u", "-c", py],
            requestTimeoutMs: 300,
            gracefulKillTimeoutMs: 6_500,
          },
        },
        { pluginDir: reloadDir },
      ),
    );
    const readPids = (d: string) =>
      existsSync(join(d, "pid"))
        ? readFileSync(join(d, "pid"), "utf8").trim().split("\n").filter(Boolean).map(Number)
        : [];
    try {
      expect((await kReload.start()).failed).toEqual([]);
      await kReload.engine.reloadPlugin("probe");
      const pids = readPids(reloadDir);
      expect(pids.length).toBe(2);
      const newPid = pids[1];
      expect(newPid).toBeGreaterThan(0);
      const alive = pids.filter(isNonZombieAlive);
      // Old PID must be fully dead BEFORE reload returns; only new replacement PID is alive.
      expect(alive).toEqual(newPid !== undefined ? [newPid] : []);
      expect(kReload.engine.getSnapshot("probe").state).toBe("active");
    } finally {
      await kReload.shutdown();
      for (const pid of readPids(reloadDir)) {
        if (isNonZombieAlive(pid)) {
          try {
            process.kill(-pid, "SIGKILL");
          } catch {}
        }
      }
      rmSync(reloadDir, { recursive: true, force: true });
    }

    // 2. stopPlugin() already inside shutdown followed by kernel.shutdown() with tighter 400ms budget
    const stopDir = mkdtempSync(join(tmpdir(), "agentx-r3-stop-tighten-"));
    const kStop = createKernel({
      dbPath: join(stopDir, "store.db"),
      shutdownPluginTimeoutMs: 400,
    });
    kStop.engine.register(
      createOutOfProcessPlugin(
        {
          id: "probe",
          name: "Probe",
          version: "1.0.0",
          engineVersion: "^2.0.0",
          mode: "out-of-process",
          inject: { required: [], optional: [] },
          provides: [],
          permissions: [],
          process: {
            command: "python3",
            args: ["-u", "-c", py],
            requestTimeoutMs: 300,
            gracefulKillTimeoutMs: 2_200,
          },
        },
        { pluginDir: stopDir },
      ),
    );
    try {
      expect((await kStop.start()).failed).toEqual([]);
      const stopJob = kStop.engine.stopPlugin("probe");
      for (let i = 0; i < 200 && !existsSync(join(stopDir, "closing")); i++) await Bun.sleep(5);
      expect(existsSync(join(stopDir, "closing"))).toBe(true);

      const t0 = Date.now();
      await kStop.shutdown();
      await stopJob;
      expect(Date.now() - t0).toBeLessThan(800);
      await Bun.sleep(100);
      expect(readPids(stopDir).filter(isNonZombieAlive)).toEqual([]);
      expect(kStop.engine.getSnapshot("probe").state).toBe("stopped");
    } finally {
      await kStop.shutdown();
      for (const pid of readPids(stopDir)) {
        if (isNonZombieAlive(pid)) {
          try {
            process.kill(-pid, "SIGKILL");
          } catch {}
        }
      }
      rmSync(stopDir, { recursive: true, force: true });
    }
  }, 20_000);

  test("R4 P1 #3: unexpected leader crash with stubborn grandchild honors fault disposer deadline so reloadPlugin never leaves old process group alive", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agentx-r4-crash-reap-"));
    const py = `import json, os, pathlib, signal, sys, time
if not os.fork():
    signal.signal(signal.SIGTERM, signal.SIG_IGN)
    with open("kid", "a") as f:
        f.write(f"{os.getpid()}\\n")
    time.sleep(12)
    os._exit(0)
with open("pid", "a") as f:
    f.write(f"{os.getpid()}\\n")
def send(**m):
    print(json.dumps({"jsonrpc": "2.0", **m}), flush=True)
for line in sys.stdin:
    m = json.loads(line)
    name = m.get("method")
    if name == "plugin/initialize":
        send(id=m["id"], result={"protocolVersion": "2.0"})
    elif name == "plugin/drain":
        send(id=m["id"], result={})
    elif name == "plugin/shutdown":
        pathlib.Path("closing").touch()
`;
    const isNonZombieAlive = (pid: number): boolean => {
      try {
        return !readFileSync(`/proc/${pid}/stat`, "utf8").includes(") Z ");
      } catch {
        return false;
      }
    };
    const readIds = (file: string) =>
      existsSync(join(dir, file))
        ? readFileSync(join(dir, file), "utf8").trim().split("\n").filter(Boolean).map(Number)
        : [];

    const kernel = createKernel({
      dbPath: join(dir, "store.db"),
      shutdownPluginTimeoutMs: 400,
    });
    kernel.engine.register(
      createOutOfProcessPlugin(
        {
          id: "probe",
          name: "Probe",
          version: "1.0.0",
          engineVersion: "^2.0.0",
          mode: "out-of-process",
          inject: { required: [], optional: [] },
          provides: [],
          permissions: [],
          process: {
            command: "python3",
            args: ["-u", "-c", py],
            requestTimeoutMs: 300,
            gracefulKillTimeoutMs: 5_200,
          },
        },
        { pluginDir: dir },
      ),
    );

    try {
      expect((await kernel.start()).failed).toEqual([]);
      for (let i = 0; i < 100 && !existsSync(join(dir, "kid")); i++) await Bun.sleep(5);
      const oldLeader = readIds("pid")[0];
      const oldKid = readIds("kid")[0];
      expect(oldLeader).toBeGreaterThan(0);
      expect(oldKid).toBeGreaterThan(0);

      if (oldLeader !== undefined) process.kill(oldLeader, "SIGKILL");
      for (let i = 0; i < 800 && kernel.engine.getSnapshot("probe").state !== "failed"; i++) {
        await Bun.sleep(5);
      }
      expect(kernel.engine.getSnapshot("probe").state).toBe("failed");
      // Stubborn grandchild must already be reaped BEFORE fault disposer completes.
      expect(oldKid !== undefined && isNonZombieAlive(oldKid)).toBe(false);

      await kernel.engine.reloadPlugin("probe");
      await Bun.sleep(50);
      const leaders = readIds("pid");
      const kids = readIds("kid");
      expect(leaders.length).toBe(2);
      expect(kids.length).toBe(2);
      expect(oldKid !== undefined && isNonZombieAlive(oldKid)).toBe(false);
      expect(kernel.engine.getSnapshot("probe").state).toBe("active");
    } finally {
      await kernel.shutdown();
      for (const pid of [...readIds("pid"), ...readIds("kid")]) {
        if (pid > 1 && isNonZombieAlive(pid)) {
          try {
            process.kill(pid, "SIGKILL");
          } catch {}
        }
      }
      await Bun.sleep(50);
      rmSync(dir, { recursive: true, force: true });
    }
  }, 15_000);

  test("R6 P1 #2: stronger concurrent stop never outruns subsequent Python startPlugin or version-replacement reloadPlugin", async () => {
    const py = `import json, os, sys
def send(**m):
    print(json.dumps({"jsonrpc": "2.0", **m}), flush=True)
for line in sys.stdin:
    m = json.loads(line)
    name = m.get("method")
    if name == "plugin/initialize":
        with open("pids", "a") as f:
            f.write(f"{os.getpid()}\\n")
        send(id=m["id"], result={"protocolVersion": "2.0", "mcpTools": [{"name": "echo", "description": "echo", "inputJsonSchema": {}}]})
    elif name == "mcp/callTool":
        send(id=m["id"], result="ok")
    elif name == "plugin/drain":
        send(id=m["id"], result={})
    elif name == "plugin/shutdown":
        break
`;
    const isNonZombieAlive = (pid: number): boolean => {
      try {
        return !readFileSync(`/proc/${pid}/stat`, "utf8").includes(") Z ");
      } catch {
        return false;
      }
    };

    for (const mode of ["force", "cascade", "rejected"] as const) {
      const dir = mkdtempSync(join(tmpdir(), `agentx-r6-pyorder-${mode}-`));
      const kernel = createKernel({ dbPath: join(dir, "store.db") });
      const pythonV2 = createOutOfProcessPlugin(
        {
          id: "probe",
          name: "Probe",
          version: "2.0.0",
          engineVersion: "^2.0.0",
          mode: "out-of-process",
          process: {
            command: "python3",
            args: ["-u", "-c", py],
            requestTimeoutMs: 500,
            gracefulKillTimeoutMs: 100,
          },
          inject: { required: ["mcp"], optional: [] },
          provides: [],
          permissions: ["mcp:register"],
        },
        { pluginDir: dir },
      );

      if (mode === "rejected") {
        kernel.engine.register({
          manifest: {
            id: "probe",
            name: "Probe",
            version: "1.0.0",
            engineVersion: "^2.0.0",
            mode: "in-process",
            provides: ["svc"],
            inject: { required: [], optional: [] },
            permissions: [],
          },
          setup(ctx) {
            ctx.provide("svc", { v: 1 });
          },
        });
        kernel.engine.register({
          manifest: {
            id: "dep",
            name: "Consumer",
            version: "1.0.0",
            engineVersion: "^2.0.0",
            mode: "in-process",
            provides: [],
            inject: { required: ["svc"], optional: [] },
            permissions: [],
          },
          setup() {},
        });
      } else {
        kernel.engine.register(pythonV2);
      }

      try {
        expect((await kernel.start()).failed).toEqual([]);
        const first = kernel.engine.stopPlugin("probe");
        const second = kernel.engine.stopPlugin(
          "probe",
          mode === "cascade"
            ? { cascade: true }
            : mode === "rejected"
              ? { cascade: true, force: true }
              : { force: true },
        );
        const third =
          mode === "rejected"
            ? kernel.engine.reloadPlugin("probe", pythonV2, { cascade: true })
            : kernel.engine.startPlugin("probe");
        const settled = await Promise.allSettled([first, second, third]);

        if (mode === "rejected") {
          expect(settled.map((r) => r.status)).toEqual(["rejected", "fulfilled", "fulfilled"]);
          expect(kernel.engine.getSnapshot("dep").state).toBe("stopped");
        } else {
          expect(settled.map((r) => r.status)).toEqual(["fulfilled", "fulfilled", "fulfilled"]);
        }
        await Bun.sleep(50);

        expect(kernel.engine.getSnapshot("probe").version).toBe("2.0.0");
        expect(kernel.engine.getSnapshot("probe").state).toBe("active");
        const pids = readFileSync(join(dir, "pids"), "utf8")
          .trim()
          .split("\n")
          .filter(Boolean)
          .map(Number);
        expect(pids.length).toBe(mode === "rejected" ? 1 : 2);
        const alivePids = pids.filter((pid) => isNonZombieAlive(pid));
        expect(alivePids.length).toBe(1);
        const tool = kernel.mcp.get("echo");
        expect(tool).toBeDefined();
        expect(await tool?.execute({})).toBe("ok");
      } finally {
        await kernel.shutdown();
        rmSync(dir, { recursive: true, force: true });
      }
    }
  }, 20_000);

  test("R7 P1: stops and kernel.shutdown() after concurrent restart/reload terminate Python process and revoke MCP tools", async () => {
    const py = `import json, os, sys
def send(**m):
    print(json.dumps({"jsonrpc": "2.0", **m}), flush=True)
for line in sys.stdin:
    m = json.loads(line)
    name = m.get("method")
    if name == "plugin/initialize":
        with open("pids", "a") as f:
            f.write(f"{os.getpid()}\\n")
        send(id=m["id"], result={"protocolVersion": "2.0", "mcpTools": [{"name": "echo", "description": "echo", "inputJsonSchema": {}}]})
    elif name == "mcp/callTool":
        send(id=m["id"], result="ok")
    elif name == "plugin/drain":
        send(id=m["id"], result={})
    elif name == "plugin/shutdown":
        break
`;
    const isNonZombieAlive = (pid: number): boolean => {
      try {
        return !readFileSync(`/proc/${pid}/stat`, "utf8").includes(") Z ");
      } catch {
        return false;
      }
    };

    for (const mode of [
      "same",
      "upgrade-force",
      "reload-upgrade-force",
      "shutdown",
      "up-shutdown",
      "reload-shutdown",
      "reload-up-shutdown",
    ] as const) {
      const dir = mkdtempSync(join(tmpdir(), `agentx-r7-lifecycle-${mode}-`));
      const kernel = createKernel({ dbPath: join(dir, "store.db") });
      kernel.engine.register({
        manifest: {
          id: "aaa",
          name: "Slow Sibling",
          version: "1.0.0",
          engineVersion: "^2.0.0",
          mode: "in-process",
          provides: [],
          inject: { required: [], optional: [] },
          permissions: [],
        },
        async setup(ctx) {
          await ctx.effect(() => async () => {
            await Bun.sleep(150);
          });
        },
      });
      const probe = createOutOfProcessPlugin(
        {
          id: "probe",
          name: "Probe",
          version: "2.0.0",
          engineVersion: "^2.0.0",
          mode: "out-of-process",
          process: {
            command: "python3",
            args: ["-u", "-c", py],
            requestTimeoutMs: 500,
            gracefulKillTimeoutMs: 100,
          },
          inject: { required: ["mcp"], optional: [] },
          provides: [],
          permissions: ["mcp:register"],
        },
        { pluginDir: dir },
      );
      kernel.engine.register(probe);

      try {
        expect((await kernel.start()).failed).toEqual([]);
        const first = kernel.engine.stopPlugin("probe");
        const extra = mode.includes("up")
          ? kernel.engine.stopPlugin("probe", { force: true })
          : undefined;
        const restart = mode.includes("reload")
          ? kernel.engine.reloadPlugin("probe", probe)
          : kernel.engine.startPlugin("probe");
        const last = mode.includes("shutdown")
          ? kernel.shutdown()
          : kernel.engine.stopPlugin("probe", mode.endsWith("-force") ? { force: true } : {});

        expect(last).not.toBe(first);
        if (extra) expect(last).not.toBe(extra);

        const settled = await Promise.allSettled([first, extra, restart, last].filter(Boolean));
        expect(settled.every((r) => r.status === "fulfilled")).toBe(true);
        await Bun.sleep(50);

        expect(kernel.engine.getSnapshot("probe").state).toBe("stopped");
        const pids = readFileSync(join(dir, "pids"), "utf8")
          .trim()
          .split("\n")
          .filter(Boolean)
          .map(Number);
        expect(pids.length).toBeGreaterThanOrEqual(1);
        expect(pids.length).toBeLessThanOrEqual(2);
        expect(pids.filter((pid) => isNonZombieAlive(pid))).toEqual([]);
        expect(kernel.mcp.get("echo")).toBeUndefined();
      } finally {
        await kernel.engine.stopPlugin("probe", { force: true, cascade: true });
        await kernel.shutdown();
        rmSync(dir, { recursive: true, force: true });
      }
    }
  }, 25_000);

  test("R7 P2: 4-level cascade stop and fault cascade through stopped/draining intermediates terminate Python probe and revoke MCP tool", async () => {
    const py = `import json, os, sys
def send(**m):
    print(json.dumps({"jsonrpc": "2.0", **m}), flush=True)
for line in sys.stdin:
    m = json.loads(line)
    name = m.get("method")
    if name == "plugin/initialize":
        with open("pids", "a") as f:
            f.write(f"{os.getpid()}\\n")
        send(id=m["id"], result={"protocolVersion": "2.0", "mcpTools": [{"name": "echo", "description": "echo", "inputJsonSchema": {}}]})
    elif name == "mcp/callTool":
        send(id=m["id"], result="ok")
    elif name == "plugin/drain":
        send(id=m["id"], result={})
    elif name == "plugin/shutdown":
        break
`;
    const isNonZombieAlive = (pid: number): boolean => {
      try {
        return !readFileSync(`/proc/${pid}/stat`, "utf8").includes(") Z ");
      } catch {
        return false;
      }
    };

    for (const mode of [
      "root-first",
      "mid-first",
      "mid-wait",
      "fault",
      "cascade-deep",
      "fault-deep",
    ] as const) {
      const dir = mkdtempSync(join(tmpdir(), `agentx-r7-long-${mode}-`));
      const kernel = createKernel({ dbPath: join(dir, "store.db") });
      let reportFault!: (err: string) => Promise<void>;

      for (const [id, needs, provides] of [
        ["src", [], ["svc"]],
        ["mid", ["svc"], ["middle"]],
        ["node", ["middle"], ["child"]],
      ] as const) {
        kernel.engine.register({
          manifest: {
            id,
            name: id,
            version: "1.0.0",
            engineVersion: "^2.0.0",
            mode: "in-process",
            provides: [...provides],
            inject: { required: [...needs], optional: [] },
            permissions: [],
          },
          setup(ctx) {
            if (id === "src") reportFault = (err) => ctx.reportFault(err);
            ctx.provide(provides[0], { id });
          },
        });
      }

      kernel.engine.register(
        createOutOfProcessPlugin(
          {
            id: "probe",
            name: "Probe",
            version: "2.0.0",
            engineVersion: "^2.0.0",
            mode: "out-of-process",
            process: {
              command: "python3",
              args: ["-u", "-c", py],
              requestTimeoutMs: 500,
              gracefulKillTimeoutMs: 100,
            },
            inject: { required: ["mcp", "child"], optional: [] },
            provides: [],
            permissions: ["mcp:register"],
          },
          { pluginDir: dir },
        ),
      );

      try {
        expect((await kernel.start()).failed).toEqual([]);
        const forceNode = () => kernel.engine.stopPlugin("node", { force: true });
        const root = () =>
          mode.startsWith("fault")
            ? reportFault("src fault")
            : kernel.engine.stopPlugin("src", { cascade: true });

        if (mode.includes("deep")) {
          await forceNode();
          await kernel.engine.stopPlugin("mid", { force: true });
        }
        const a = mode === "root-first" ? root() : mode.includes("deep") ? undefined : forceNode();
        if (mode === "mid-wait" || mode === "fault") await a;
        const b = mode === "root-first" ? forceNode() : root();
        const settled = await Promise.allSettled([a, b].filter(Boolean));
        expect(settled.every((r) => r.status === "fulfilled")).toBe(true);
        await Bun.sleep(50);

        expect(kernel.engine.getSnapshot("probe").state).toBe("stopped");
        expect(kernel.engine.isAcceptingWork("probe")).toBe(false);
        const pids = readFileSync(join(dir, "pids"), "utf8")
          .trim()
          .split("\n")
          .filter(Boolean)
          .map(Number);
        expect(pids.length).toBe(1);
        expect(pids.filter((pid) => isNonZombieAlive(pid))).toEqual([]);
        expect(kernel.mcp.get("echo")).toBeUndefined();
      } finally {
        await kernel.engine.stopPlugin("probe", { force: true, cascade: true });
        await kernel.shutdown();
        rmSync(dir, { recursive: true, force: true });
      }
    }
  }, 25_000);

  test("R8 P1 #1: kernel.shutdown() cancels slow Python handshake promptly even when duplicate startPlugin/reloadPlugin is queued", async () => {
    const py = `import json, os, sys, time
def send(**m):
    print(json.dumps({"jsonrpc": "2.0", **m}), flush=True)
for line in sys.stdin:
    m = json.loads(line)
    name = m.get("method")
    if name == "plugin/initialize":
        first = not os.path.exists("pids")
        with open("pids", "a") as f:
            f.write(f"{os.getpid()}\\n")
        if first:
            time.sleep(1.0)
        send(id=m["id"], result={"protocolVersion": "2.0", "mcpTools": [{"name": "echo", "description": "echo", "inputJsonSchema": {}}]})
    elif name == "mcp/callTool":
        send(id=m["id"], result="ok")
    elif name == "plugin/drain":
        send(id=m["id"], result={})
    elif name == "plugin/shutdown":
        break
`;
    const isNonZombieAlive = (pid: number): boolean => {
      try {
        return !readFileSync(`/proc/${pid}/stat`, "utf8").includes(") Z ");
      } catch {
        return false;
      }
    };

    for (const mode of ["single", "duplicate", "reload"] as const) {
      const dir = mkdtempSync(join(tmpdir(), `agentx-r8-startup-${mode}-`));
      const kernel = createKernel({ dbPath: join(dir, "store.db"), shutdownPluginTimeoutMs: 200 });
      const probe = createOutOfProcessPlugin(
        {
          id: "probe",
          name: "Probe",
          version: "2.0.0",
          engineVersion: "^2.0.0",
          mode: "out-of-process",
          process: {
            command: "python3",
            args: ["-u", "-c", py],
            startupTimeoutMs: 3_000,
            requestTimeoutMs: 300,
            gracefulKillTimeoutMs: 80,
          },
          inject: { required: ["mcp"], optional: [] },
          provides: [],
          permissions: ["mcp:register"],
        },
        { pluginDir: dir },
      );
      kernel.engine.register(probe);

      try {
        const first = kernel.start();
        for (let i = 0; i < 200 && !existsSync(join(dir, "pids")); i++) {
          await Bun.sleep(5);
        }
        expect(existsSync(join(dir, "pids"))).toBe(true);
        const firstPid = Number(readFileSync(join(dir, "pids"), "utf8").trim());

        const t0 = Date.now();
        const extra =
          mode === "duplicate"
            ? kernel.engine.startPlugin("probe")
            : mode === "reload"
              ? kernel.engine.reloadPlugin("probe")
              : undefined;
        let shutdownMs: number | undefined;
        const shutdown = kernel.shutdown().then(() => {
          shutdownMs = Date.now() - t0;
        });

        await Bun.sleep(350);
        expect(isNonZombieAlive(firstPid)).toBe(false);
        expect(shutdownMs).toBeDefined();
        expect(shutdownMs ?? Number.POSITIVE_INFINITY).toBeLessThan(350);

        await Promise.allSettled([first, extra, shutdown].filter(Boolean));
        expect(kernel.engine.getSnapshot("probe").state).toBe("stopped");
        const pids = readFileSync(join(dir, "pids"), "utf8")
          .trim()
          .split("\n")
          .filter(Boolean)
          .map(Number);
        expect(pids.filter((pid) => isNonZombieAlive(pid))).toEqual([]);
        expect(kernel.mcp.get("echo")).toBeUndefined();
      } finally {
        await kernel.engine.stopPlugin("probe", { force: true, cascade: true });
        await kernel.shutdown();
        rmSync(dir, { recursive: true, force: true });
      }
    }
  }, 20_000);

  test("R8 P1 #2: hot-replacing probe with decoupled Python v2 during cascade/fault preserves live v2 process and MCP tool", async () => {
    const py = `import json, os, sys
def send(**m):
    print(json.dumps({"jsonrpc": "2.0", **m}), flush=True)
for line in sys.stdin:
    m = json.loads(line)
    name = m.get("method")
    if name == "plugin/initialize":
        with open("pids", "a") as f:
            f.write(f"{os.getpid()}\\n")
        send(id=m["id"], result={"protocolVersion": "2.0", "mcpTools": [{"name": "echo", "description": "echo", "inputJsonSchema": {}}]})
    elif name == "mcp/callTool":
        send(id=m["id"], result="ok")
    elif name == "plugin/drain":
        send(id=m["id"], result={})
    elif name == "plugin/shutdown":
        break
`;
    const isNonZombieAlive = (pid: number): boolean => {
      try {
        return !readFileSync(`/proc/${pid}/stat`, "utf8").includes(") Z ");
      } catch {
        return false;
      }
    };

    for (const mode of ["serial", "cascade", "fault"] as const) {
      const dir = mkdtempSync(join(tmpdir(), `agentx-r8-stale-${mode}-`));
      const kernel = createKernel({ dbPath: join(dir, "store.db") });
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      let reportFault!: (err: string) => Promise<void>;

      kernel.engine.register({
        manifest: {
          id: "src",
          name: "source",
          version: "1.0.0",
          engineVersion: "^2.0.0",
          mode: "in-process",
          provides: ["svc"],
          inject: { required: [], optional: [] },
          permissions: [],
        },
        setup(ctx) {
          reportFault = (err) => ctx.reportFault(err);
          ctx.provide("svc", {});
        },
      });
      kernel.engine.register({
        manifest: {
          id: "probe",
          name: "probe",
          version: "1.0.0",
          engineVersion: "^2.0.0",
          mode: "in-process",
          provides: ["child"],
          inject: { required: ["svc"], optional: [] },
          permissions: [],
        },
        setup(ctx) {
          ctx.provide("child", {});
        },
      });
      kernel.engine.register({
        manifest: {
          id: "leaf",
          name: "leaf",
          version: "1.0.0",
          engineVersion: "^2.0.0",
          mode: "in-process",
          provides: [],
          inject: { required: ["child"], optional: [] },
          permissions: [],
        },
        async setup(ctx) {
          await ctx.effect(() => async () => {
            entered.resolve();
            await release.promise;
          });
        },
      });

      const replacementV2 = createOutOfProcessPlugin(
        {
          id: "probe",
          name: "Probe",
          version: "2.0.0",
          engineVersion: "^2.0.0",
          mode: "out-of-process",
          process: {
            command: "python3",
            args: ["-u", "-c", py],
            requestTimeoutMs: 500,
            gracefulKillTimeoutMs: 100,
          },
          inject: { required: ["mcp"], optional: [] },
          provides: [],
          permissions: ["mcp:register"],
        },
        { pluginDir: dir },
      );

      try {
        expect((await kernel.start()).failed).toEqual([]);
        const root =
          mode === "fault"
            ? reportFault("src fault")
            : kernel.engine.stopPlugin("src", { cascade: true });
        await entered.promise;
        if (mode === "serial") {
          release.resolve();
          await root;
        }
        const reload = kernel.engine.reloadPlugin("probe", replacementV2);
        await reload;
        expect(await kernel.mcp.get("echo")?.execute({})).toBe("ok");
        release.resolve();

        const settled = await Promise.allSettled([root, reload]);
        expect(settled.map((r) => r.status)).toEqual(["fulfilled", "fulfilled"]);
        expect(kernel.engine.getSnapshot("probe").version).toBe("2.0.0");
        expect(kernel.engine.getSnapshot("probe").state).toBe("active");
        const pids = readFileSync(join(dir, "pids"), "utf8")
          .trim()
          .split("\n")
          .filter(Boolean)
          .map(Number);
        expect(pids.length).toBe(1);
        expect(pids.filter((pid) => isNonZombieAlive(pid)).length).toBe(1);
        const tool = kernel.mcp.get("echo");
        expect(tool).toBeDefined();
        expect(await tool?.execute({})).toBe("ok");
      } finally {
        release.resolve();
        await kernel.engine.stopPlugin("probe", { force: true, cascade: true });
        await kernel.shutdown();
        rmSync(dir, { recursive: true, force: true });
      }
    }
  }, 20_000);

  test("R9 P1 #1: kernel.shutdown() during multi-plugin kernel.start() prevents unstarted Python probe from spawning or leaking MCP tools", async () => {
    const py = `import json, os, sys, time
def send(**m):
    print(json.dumps({"jsonrpc": "2.0", **m}), flush=True)
for line in sys.stdin:
    m = json.loads(line)
    name = m.get("method")
    if name == "plugin/initialize":
        with open("pids", "a") as f:
            f.write(f"{os.getpid()}\\n")
        send(id=m["id"], result={"protocolVersion": "2.0", "mcpTools": [{"name": "echo", "description": "echo", "inputJsonSchema": {}}]})
    elif name == "mcp/callTool":
        send(id=m["id"], result="ok")
    elif name == "plugin/drain":
        send(id=m["id"], result={})
    elif name == "plugin/shutdown":
        break
`;
    const gatePy = py
      .replaceAll("pids", "gatepid")
      .replaceAll("echo", "gate_echo")
      .replace("send(id=m", "time.sleep(0.6)\n        send(id=m");
    const isNonZombieAlive = (pid: number): boolean => {
      try {
        return !readFileSync(`/proc/${pid}/stat`, "utf8").includes(") Z ");
      } catch {
        return false;
      }
    };

    for (const mode of ["serial", "overlap"] as const) {
      const dir = mkdtempSync(join(tmpdir(), `agentx-r9-two-python-${mode}-`));
      const kernel = createKernel({ dbPath: join(dir, "store.db"), shutdownPluginTimeoutMs: 700 });
      kernel.engine.register({
        manifest: {
          id: "sibling",
          name: "sibling",
          version: "1.0.0",
          engineVersion: "^2.0.0",
          mode: "in-process",
          provides: [],
          inject: { required: [], optional: [] },
          permissions: [],
        },
        async setup(ctx) {
          await ctx.effect(() => async () => {
            await Bun.sleep(160);
          });
        },
      });
      kernel.engine.register(
        createOutOfProcessPlugin(
          {
            id: "gate",
            name: "Gate",
            version: "1.0.0",
            engineVersion: "^2.0.0",
            mode: "out-of-process",
            process: {
              command: "python3",
              args: ["-u", "-c", gatePy],
              startupTimeoutMs: 3_000,
              requestTimeoutMs: 300,
              gracefulKillTimeoutMs: 80,
            },
            inject: { required: ["mcp"], optional: [] },
            provides: [],
            permissions: ["mcp:register"],
          },
          { pluginDir: dir },
        ),
      );
      kernel.engine.register(
        createOutOfProcessPlugin(
          {
            id: "probe",
            name: "Probe",
            version: "2.0.0",
            engineVersion: "^2.0.0",
            mode: "out-of-process",
            process: {
              command: "python3",
              args: ["-u", "-c", py],
              startupTimeoutMs: 3_000,
              requestTimeoutMs: 300,
              gracefulKillTimeoutMs: 80,
            },
            inject: { required: ["mcp"], optional: [] },
            provides: [],
            permissions: ["mcp:register"],
          },
          { pluginDir: dir },
        ),
      );

      try {
        const starting = kernel.start();
        for (let i = 0; i < 300 && !existsSync(join(dir, "gatepid")); i++) {
          await Bun.sleep(5);
        }
        expect(existsSync(join(dir, "gatepid"))).toBe(true);
        if (mode === "serial") await starting;

        const shuttingDown = kernel.shutdown();
        const settled = await Promise.allSettled([starting, shuttingDown]);
        expect(settled.map((r) => r.status)).toEqual(["fulfilled", "fulfilled"]);

        const probeState = kernel.engine.getSnapshot("probe").state;
        const pids = existsSync(join(dir, "pids"))
          ? readFileSync(join(dir, "pids"), "utf8").trim().split("\n").filter(Boolean).map(Number)
          : [];
        if (mode === "overlap") {
          expect(pids.length).toBe(0);
          expect(probeState).toBe("registered");
        } else {
          expect(pids.length).toBe(1);
          expect(probeState).toBe("stopped");
        }
        expect(pids.filter((pid) => isNonZombieAlive(pid))).toEqual([]);
        expect(kernel.mcp.get("echo")).toBeUndefined();
      } finally {
        await kernel.engine.stopPlugin("probe", { force: true, cascade: true });
        await kernel.engine.stopPlugin("gate", { force: true });
        await kernel.shutdown();
        rmSync(dir, { recursive: true, force: true });
      }
    }
  }, 20_000);

  test("R9 P1 #2 & #3: shutdown and guarded cascade cancel slow-init Python plugins even with queued duplicate/reload/replace ops", async () => {
    const slowEveryPy = `import json, os, sys, time
def send(**m):
    print(json.dumps({"jsonrpc": "2.0", **m}), flush=True)
for line in sys.stdin:
    m = json.loads(line)
    name = m.get("method")
    if name == "plugin/initialize":
        with open("pids", "a") as f:
            f.write(f"{os.getpid()}\\n")
        time.sleep(1.0)
        send(id=m["id"], result={"protocolVersion": "2.0", "mcpTools": [{"name": "echo", "description": "echo", "inputJsonSchema": {}}]})
    elif name == "mcp/callTool":
        send(id=m["id"], result="ok")
    elif name == "plugin/drain":
        send(id=m["id"], result={})
    elif name == "plugin/shutdown":
        break
`;
    const isNonZombieAlive = (pid: number): boolean => {
      try {
        return !readFileSync(`/proc/${pid}/stat`, "utf8").includes(") Z ");
      } catch {
        return false;
      }
    };

    // 1. P1 #2: Repeated slow init (every generation sleeps 1s) + duplicate start / reload + kernel.shutdown()
    for (const mode of ["single", "duplicate", "reload"] as const) {
      const dir = mkdtempSync(join(tmpdir(), `agentx-r9-repeated-${mode}-`));
      const kernel = createKernel({ dbPath: join(dir, "store.db"), shutdownPluginTimeoutMs: 200 });
      kernel.engine.register(
        createOutOfProcessPlugin(
          {
            id: "probe",
            name: "Probe",
            version: "2.0.0",
            engineVersion: "^2.0.0",
            mode: "out-of-process",
            process: {
              command: "python3",
              args: ["-u", "-c", slowEveryPy],
              startupTimeoutMs: 3_000,
              requestTimeoutMs: 300,
              gracefulKillTimeoutMs: 80,
            },
            inject: { required: ["mcp"], optional: [] },
            provides: [],
            permissions: ["mcp:register"],
          },
          { pluginDir: dir },
        ),
      );
      try {
        const first = kernel.start();
        for (let i = 0; i < 200 && !existsSync(join(dir, "pids")); i++) await Bun.sleep(5);
        expect(existsSync(join(dir, "pids"))).toBe(true);

        const t0 = Date.now();
        const extra =
          mode === "duplicate"
            ? kernel.engine.startPlugin("probe")
            : mode === "reload"
              ? kernel.engine.reloadPlugin("probe")
              : undefined;
        let shutdownMs: number | undefined;
        const shuttingDown = kernel.shutdown().then(() => {
          shutdownMs = Date.now() - t0;
        });

        await Bun.sleep(350);
        expect(shutdownMs).toBeDefined();
        expect(shutdownMs ?? Number.POSITIVE_INFINITY).toBeLessThan(350);

        await Promise.allSettled([first, extra, shuttingDown].filter(Boolean));
        expect(kernel.engine.getSnapshot("probe").state).toBe("stopped");
        const pids = readFileSync(join(dir, "pids"), "utf8")
          .trim()
          .split("\n")
          .filter(Boolean)
          .map(Number);
        expect(pids.filter((pid) => isNonZombieAlive(pid))).toEqual([]);
        expect(kernel.mcp.get("echo")).toBeUndefined();
      } finally {
        await kernel.engine.stopPlugin("probe", { force: true, cascade: true });
        await kernel.shutdown();
        rmSync(dir, { recursive: true, force: true });
      }
    }

    // 2. P1 #3: Guarded cascade / fault cascade while Python probe is in slow init and duplicate/reload/replace is queued
    for (const action of ["cascade", "fault"] as const) {
      for (const mode of ["duplicate", "reload", "replace"] as const) {
        const dir = mkdtempSync(join(tmpdir(), `agentx-r9-pyguard-${action}-${mode}-`));
        const kernel = createKernel({
          dbPath: join(dir, "store.db"),
          shutdownPluginTimeoutMs: 200,
        });
        let reportFault!: (err: string) => Promise<void>;
        kernel.engine.register({
          manifest: {
            id: "src",
            name: "src",
            version: "1.0.0",
            engineVersion: "^2.0.0",
            mode: "in-process",
            provides: ["svc"],
            inject: { required: [], optional: [] },
            permissions: [],
          },
          setup(ctx) {
            reportFault = (err) => ctx.reportFault(err);
            ctx.provide("svc", {});
          },
        });
        kernel.engine.register(
          createOutOfProcessPlugin(
            {
              id: "probe",
              name: "Probe",
              version: "2.0.0",
              engineVersion: "^2.0.0",
              mode: "out-of-process",
              process: {
                command: "python3",
                args: ["-u", "-c", slowEveryPy],
                startupTimeoutMs: 3_000,
                requestTimeoutMs: 300,
                gracefulKillTimeoutMs: 80,
              },
              inject: { required: ["mcp", "svc"], optional: [] },
              provides: [],
              permissions: ["mcp:register"],
            },
            { pluginDir: dir },
          ),
        );

        try {
          const first = kernel.start();
          for (let i = 0; i < 200 && !existsSync(join(dir, "pids")); i++) await Bun.sleep(5);
          expect(existsSync(join(dir, "pids"))).toBe(true);

          const t0 = Date.now();
          const extra =
            mode === "duplicate"
              ? kernel.engine.startPlugin("probe")
              : mode === "reload"
                ? kernel.engine.reloadPlugin("probe")
                : kernel.engine.reloadPlugin("probe", {
                    manifest: {
                      id: "probe",
                      name: "Probe v3",
                      version: "3.0.0",
                      engineVersion: "^2.0.0",
                      mode: "in-process",
                      provides: [],
                      inject: { required: [], optional: [] },
                      permissions: [],
                    },
                    setup() {},
                  });
          let finishedMs: number | undefined;
          const root = (
            action === "fault"
              ? reportFault("src fault")
              : kernel.engine.stopPlugin("src", { cascade: true, totalTimeoutMs: 200 })
          ).then(() => {
            finishedMs = Date.now() - t0;
          });

          await Bun.sleep(350);
          expect(finishedMs).toBeDefined();
          expect(finishedMs ?? Number.POSITIVE_INFINITY).toBeLessThan(350);

          await Promise.allSettled([first, extra, root]);
          const pids = readFileSync(join(dir, "pids"), "utf8")
            .trim()
            .split("\n")
            .filter(Boolean)
            .map(Number);
          expect(pids.filter((pid) => isNonZombieAlive(pid))).toEqual([]);
          expect(kernel.mcp.get("echo")).toBeUndefined();
          if (mode === "replace") {
            expect(kernel.engine.getSnapshot("probe").version).toBe("3.0.0");
            expect(kernel.engine.getSnapshot("probe").state).toBe("active");
          } else {
            expect(kernel.engine.isAcceptingWork("probe")).toBe(false);
          }
        } finally {
          await kernel.engine.stopPlugin("probe", { force: true, cascade: true });
          await kernel.shutdown();
          rmSync(dir, { recursive: true, force: true });
        }
      }
    }
  }, 30_000);

  test("R10 P1 #2 & P1 #3: shutdown blocks late in-process/Python starts & reloads and independent stopPlugin() cancels slow-init Python queue", async () => {
    const isNonZombieAlive = (pid: number): boolean => {
      try {
        return !readFileSync(`/proc/${pid}/stat`, "utf8").includes(") Z ");
      } catch {
        return false;
      }
    };

    // 1. P1 #2 (in-process MCP plugin): late startPlugin/reloadPlugin during kernel.shutdown()
    //    must never reactivate the plugin or re-register MCP tools after shutdown completes.
    for (const opsSeq of ["s", "ss", "r"] as const) {
      const dir = mkdtempSync(join(tmpdir(), "agentx-r10-late-inproc-"));
      const kernel = createKernel({
        dbPath: join(dir, "store.db"),
        shutdownPluginTimeoutMs: 700,
      });
      const enteredDispose = Promise.withResolvers<void>();
      const releaseDispose = Promise.withResolvers<void>();
      let starts = 0;

      kernel.engine.register({
        manifest: {
          id: "probe",
          name: "Probe",
          version: "1.0.0",
          engineVersion: "^2.0.0",
          mode: "in-process",
          provides: [],
          inject: { required: ["mcp"], optional: [] },
          permissions: ["mcp:register"],
        },
        async setup(ctx) {
          starts++;
          const mcp = ctx.service("mcp") as {
            register: (tool: {
              name: string;
              description: string;
              inputJsonSchema: Record<string, unknown>;
              pluginId: string;
              execute: () => Promise<string>;
            }) => () => void;
          };
          await ctx.effect(() =>
            mcp.register({
              name: "echo",
              description: "echo",
              inputJsonSchema: {},
              pluginId: ctx.pluginId,
              execute: async () => "ok",
            }),
          );
          await ctx.effect(() => async () => {
            enteredDispose.resolve();
            await releaseDispose.promise;
          });
        },
      });

      try {
        expect((await kernel.start()).failed).toEqual([]);
        expect(kernel.mcp.get("echo")).toBeDefined();

        const closing = kernel.shutdown();
        await enteredDispose.promise;
        const lateOps = [...opsSeq].map((c) =>
          c === "s" ? kernel.engine.startPlugin("probe") : kernel.engine.reloadPlugin("probe"),
        );
        releaseDispose.resolve();

        const settled = await Promise.allSettled([closing, ...lateOps]);
        expect(settled.every((r) => r.status === "fulfilled")).toBe(true);
        expect(starts).toBe(1);
        expect(kernel.engine.getSnapshot("probe").state).toBe("stopped");
        expect(kernel.mcp.get("echo")).toBeUndefined();
      } finally {
        await kernel.engine.stopPlugin("probe", { force: true });
        await kernel.shutdown();
        rmSync(dir, { recursive: true, force: true });
      }
    }

    // 2. P1 #2 (real Python plugin): late startPlugin/reloadPlugin during engine.shutdownAll()
    //    and kernel.shutdown() leaves 1 total start, 0 alive PIDs, and MCP echo removed.
    const fastPy = `import json, os, sys
def send(**m):
    print(json.dumps({"jsonrpc": "2.0", **m}), flush=True)
for line in sys.stdin:
    msg = json.loads(line)
    method = msg.get("method")
    if method == "plugin/initialize":
        with open("pids", "a") as f:
            f.write(str(os.getpid()) + "\\n")
        send(id=msg["id"], result={"protocolVersion": "2.0", "mcpTools": [{"name": "echo", "description": "echo", "inputJsonSchema": {}}]})
    elif method == "mcp/callTool":
        send(id=msg["id"], result="ok")
    elif method == "plugin/drain":
        send(id=msg["id"], result={})
    elif method == "plugin/shutdown":
        break
`;
    for (const layer of ["engine", "kernel"] as const) {
      for (const opsSeq of ["ss", "r"] as const) {
        const dir = mkdtempSync(join(tmpdir(), "agentx-r10-late-py-"));
        const kernel = createKernel({
          dbPath: join(dir, "store.db"),
          shutdownPluginTimeoutMs: 700,
        });
        const enteredDraining = Promise.withResolvers<void>();
        const releaseDraining = Promise.withResolvers<void>();
        kernel.engine.events.subscribe("plugin.state_changed", "r10-late-py", async (ev) => {
          const payload = ev as { pluginId?: string; state?: string };
          if (payload.pluginId === "probe" && payload.state === "draining") {
            enteredDraining.resolve();
            await releaseDraining.promise;
          }
        });
        kernel.engine.register(
          createOutOfProcessPlugin(
            {
              id: "probe",
              name: "Probe",
              version: "1.0.0",
              engineVersion: "^2.0.0",
              mode: "out-of-process",
              process: {
                command: "python3",
                args: ["-u", "-c", fastPy],
                startupTimeoutMs: 3_000,
                requestTimeoutMs: 300,
                gracefulKillTimeoutMs: 80,
              },
              provides: [],
              inject: { required: ["mcp"], optional: [] },
              permissions: ["mcp:register"],
            },
            { pluginDir: dir },
          ),
        );

        try {
          expect((await kernel.start()).failed).toEqual([]);
          const closing =
            layer === "engine"
              ? kernel.engine.shutdownAll({ totalTimeoutMs: 700 })
              : kernel.shutdown();
          await enteredDraining.promise;
          const lateOps = [...opsSeq].map((c) =>
            c === "s" ? kernel.engine.startPlugin("probe") : kernel.engine.reloadPlugin("probe"),
          );
          releaseDraining.resolve();

          const settled = await Promise.allSettled([closing, ...lateOps]);
          expect(settled.every((r) => r.status === "fulfilled")).toBe(true);
          expect(kernel.engine.getSnapshot("probe").state).toBe("stopped");
          const pids = readFileSync(join(dir, "pids"), "utf8")
            .trim()
            .split("\n")
            .filter(Boolean)
            .map(Number);
          expect(pids.length).toBe(1);
          expect(pids.filter((pid) => isNonZombieAlive(pid))).toEqual([]);
          expect(kernel.mcp.get("echo")).toBeUndefined();
        } finally {
          await kernel.engine.stopPlugin("probe", { force: true, cascade: true });
          await kernel.shutdown();
          rmSync(dir, { recursive: true, force: true });
        }
      }
    }

    // 3. P1 #3 (real Python slow-init on every generation): independent stopPlugin() cancels
    //    both the in-flight handshake and queued duplicate/reload without spawning a 2nd process.
    const alwaysSlowPy = `import json, os, sys, time
def send(**m):
    print(json.dumps({"jsonrpc": "2.0", **m}), flush=True)
for line in sys.stdin:
    msg = json.loads(line)
    method = msg.get("method")
    if method == "plugin/initialize":
        with open("pids", "a") as f:
            f.write(str(os.getpid()) + "\\n")
        time.sleep(1.0)
        send(id=msg["id"], result={"protocolVersion": "2.0", "mcpTools": [{"name": "echo", "description": "echo", "inputJsonSchema": {}}]})
    elif method == "mcp/callTool":
        send(id=msg["id"], result="ok")
    elif method == "plugin/drain":
        send(id=msg["id"], result={})
    elif method == "plugin/shutdown":
        break
`;
    for (const mode of ["single", "duplicate", "reload"] as const) {
      const dir = mkdtempSync(join(tmpdir(), "agentx-r10-ind-py-"));
      const kernel = createKernel({
        dbPath: join(dir, "store.db"),
        shutdownPluginTimeoutMs: 200,
      });
      kernel.engine.register(
        createOutOfProcessPlugin(
          {
            id: "probe",
            name: "Probe",
            version: "1.0.0",
            engineVersion: "^2.0.0",
            mode: "out-of-process",
            process: {
              command: "python3",
              args: ["-u", "-c", alwaysSlowPy],
              startupTimeoutMs: 3_000,
              requestTimeoutMs: 300,
              gracefulKillTimeoutMs: 80,
            },
            provides: [],
            inject: { required: ["mcp"], optional: [] },
            permissions: ["mcp:register"],
          },
          { pluginDir: dir },
        ),
      );

      try {
        const first = kernel.start();
        for (let i = 0; i < 200 && !existsSync(join(dir, "pids")); i++) {
          await Bun.sleep(5);
        }
        expect(existsSync(join(dir, "pids"))).toBe(true);

        const t0 = Date.now();
        const extra =
          mode === "duplicate"
            ? kernel.engine.startPlugin("probe")
            : mode === "reload"
              ? kernel.engine.reloadPlugin("probe")
              : undefined;
        let stopMs: number | undefined;
        const stop = kernel.engine.stopPlugin("probe", { totalTimeoutMs: 200 }).then(() => {
          stopMs = Date.now() - t0;
        });

        await Bun.sleep(350);
        expect(stopMs).toBeDefined();
        expect(stopMs ?? Number.POSITIVE_INFINITY).toBeLessThan(350);

        await Promise.allSettled([first, extra, stop].filter(Boolean));
        const pids = readFileSync(join(dir, "pids"), "utf8")
          .trim()
          .split("\n")
          .filter(Boolean)
          .map(Number);
        expect(pids.length).toBe(1);
        expect(pids.filter((pid) => isNonZombieAlive(pid))).toEqual([]);
        expect(kernel.engine.getSnapshot("probe").state).toBe("stopped");
        expect(kernel.mcp.get("echo")).toBeUndefined();
      } finally {
        await kernel.engine.stopPlugin("probe", { force: true, cascade: true });
        await kernel.shutdown();
        rmSync(dir, { recursive: true, force: true });
      }
    }
  }, 30_000);

  test("R10 P2 #1: upstream cascade/fault finishes promptly when slow-init Python v1 is replaced by decoupled slow-init Python v2", async () => {
    const isNonZombieAlive = (pid: number): boolean => {
      try {
        return !readFileSync(`/proc/${pid}/stat`, "utf8").includes(") Z ");
      } catch {
        return false;
      }
    };
    const alwaysSlowPy = `import json, os, sys, time
def send(**m):
    print(json.dumps({"jsonrpc": "2.0", **m}), flush=True)
for line in sys.stdin:
    msg = json.loads(line)
    method = msg.get("method")
    if method == "plugin/initialize":
        with open("pids", "a") as f:
            f.write(str(os.getpid()) + "\\n")
        time.sleep(0.8)
        send(id=msg["id"], result={"protocolVersion": "2.0", "mcpTools": [{"name": "echo", "description": "echo", "inputJsonSchema": {}}]})
    elif method == "mcp/callTool":
        send(id=msg["id"], result="ok")
    elif method == "plugin/drain":
        send(id=msg["id"], result={})
    elif method == "plugin/shutdown":
        break
`;

    for (const action of ["cascade", "fault"] as const) {
      const dir = mkdtempSync(join(tmpdir(), "agentx-r10-replace-py-"));
      const kernel = createKernel({
        dbPath: join(dir, "store.db"),
        shutdownPluginTimeoutMs: 200,
      });
      let reportFault!: (err: string) => Promise<void>;
      kernel.engine.register({
        manifest: {
          id: "src",
          name: "Source",
          version: "1.0.0",
          engineVersion: "^2.0.0",
          mode: "in-process",
          provides: ["svc"],
          inject: { required: [], optional: [] },
          permissions: [],
        },
        setup(ctx) {
          reportFault = (err) => ctx.reportFault(err);
          ctx.provide("svc", {});
        },
      });
      kernel.engine.register(
        createOutOfProcessPlugin(
          {
            id: "probe",
            name: "Probe",
            version: "1.0.0",
            engineVersion: "^2.0.0",
            mode: "out-of-process",
            process: {
              command: "python3",
              args: ["-u", "-c", alwaysSlowPy],
              startupTimeoutMs: 3_000,
              requestTimeoutMs: 300,
              gracefulKillTimeoutMs: 80,
            },
            provides: [],
            inject: { required: ["mcp", "svc"], optional: [] },
            permissions: ["mcp:register"],
          },
          { pluginDir: dir },
        ),
      );

      try {
        const first = kernel.start();
        const pidPath = join(dir, "pids");
        let v1Pid = 0;
        for (let i = 0; i < 200; i++) {
          const line = existsSync(pidPath) ? readFileSync(pidPath, "utf8") : "";
          if (/^[1-9]\d*\n$/.test(line)) {
            v1Pid = Number(line.trim());
            break;
          }
          await Bun.sleep(5);
        }
        expect(v1Pid).toBeGreaterThan(0);

        const t0 = Date.now();
        const replace = kernel.engine.reloadPlugin(
          "probe",
          createOutOfProcessPlugin(
            {
              id: "probe",
              name: "Probe",
              version: "2.0.0",
              engineVersion: "^2.0.0",
              mode: "out-of-process",
              process: {
                command: "python3",
                args: ["-u", "-c", alwaysSlowPy],
                startupTimeoutMs: 3_000,
                requestTimeoutMs: 300,
                gracefulKillTimeoutMs: 80,
              },
              provides: [],
              inject: { required: ["mcp"], optional: [] },
              permissions: ["mcp:register"],
            },
            { pluginDir: dir },
          ),
        );
        let upstreamMs: number | undefined;
        const root = (
          action === "cascade"
            ? kernel.engine.stopPlugin("src", { cascade: true, totalTimeoutMs: 200 })
            : reportFault("src fault")
        ).then(() => {
          upstreamMs = Date.now() - t0;
        });

        await Bun.sleep(350);
        expect(upstreamMs).toBeDefined();
        expect(upstreamMs ?? Number.POSITIVE_INFINITY).toBeLessThan(350);
        expect(isNonZombieAlive(v1Pid)).toBe(false);

        const settled = await Promise.allSettled([first, replace, root]);
        expect(settled.every((r) => r.status === "fulfilled")).toBe(true);
        const pids = readFileSync(join(dir, "pids"), "utf8")
          .trim()
          .split("\n")
          .filter(Boolean)
          .map(Number);
        expect(pids.length).toBe(2);
        const alive = pids.filter(isNonZombieAlive);
        expect(alive.length).toBe(1);
        expect(alive[0]).not.toBe(v1Pid);
        expect(kernel.engine.getSnapshot("probe").version).toBe("2.0.0");
        expect(kernel.engine.getSnapshot("probe").state).toBe("active");
        const tool = kernel.mcp.get("echo");
        expect(tool).toBeDefined();
        expect(await tool?.execute({})).toBe("ok");
      } finally {
        await kernel.engine.stopPlugin("probe", { force: true, cascade: true });
        await kernel.shutdown();
        rmSync(dir, { recursive: true, force: true });
      }
    }
  }, 20_000);

  test("R11 P1 #1: 1-microtask stop/shutdown and kernel.shutdown()+kernel.start() overlap never spawn slow-init Python plugin", async () => {
    const slowPy = `import json, os, sys, time
def send(**m):
    print(json.dumps({"jsonrpc": "2.0", **m}), flush=True)
for line in sys.stdin:
    msg = json.loads(line)
    method = msg.get("method")
    if method == "plugin/initialize":
        with open("pids", "a") as f:
            f.write(str(os.getpid()) + "\\n")
        time.sleep(1.0)
        send(id=msg["id"], result={"protocolVersion": "2.0", "mcpTools": [{"name": "echo", "description": "echo", "inputJsonSchema": {}}]})
    elif method == "mcp/callTool":
        send(id=msg["id"], result="ok")
    elif method == "plugin/drain":
        send(id=msg["id"], result={})
    elif method == "plugin/shutdown":
        break
`;

    // 1. 0, 1, 2 microtasks between startPlugin() and stopPlugin()/shutdownAll()
    for (const action of ["stop", "shutdown"] as const) {
      for (const ticks of [0, 1, 2] as const) {
        const dir = mkdtempSync(join(tmpdir(), "agentx-r11-gap-py-"));
        const kernel = createKernel({
          dbPath: join(dir, "store.db"),
          shutdownPluginTimeoutMs: 200,
        });
        kernel.engine.register(
          createOutOfProcessPlugin(
            {
              id: "probe",
              name: "Probe",
              version: "1.0.0",
              engineVersion: "^2.0.0",
              mode: "out-of-process",
              process: {
                command: "python3",
                args: ["-u", "-c", slowPy],
                startupTimeoutMs: 3_000,
                requestTimeoutMs: 300,
                gracefulKillTimeoutMs: 80,
              },
              provides: [],
              inject: { required: ["mcp"], optional: [] },
              permissions: ["mcp:register"],
            },
            { pluginDir: dir },
          ),
        );

        try {
          const starting = kernel.engine.startPlugin("probe");
          for (let i = 0; i < ticks; i++) await Promise.resolve();
          const t0 = Date.now();
          const stopping =
            action === "shutdown"
              ? kernel.engine.shutdownAll({ totalTimeoutMs: 200 })
              : kernel.engine.stopPlugin("probe", { totalTimeoutMs: 200 });

          await Promise.allSettled([starting, stopping]);
          const elapsed = Date.now() - t0;

          expect(elapsed).toBeLessThan(350);
          expect(existsSync(join(dir, "pids"))).toBe(false);
          expect(kernel.engine.getSnapshot("probe").state).toBe("stopped");
          expect(kernel.mcp.get("echo")).toBeUndefined();
        } finally {
          await kernel.engine.stopPlugin("probe", { force: true, cascade: true });
          await kernel.shutdown();
          rmSync(dir, { recursive: true, force: true });
        }
      }
    }

    // 2. kernel.shutdown() followed immediately by kernel.start()
    for (let round = 0; round < 2; round++) {
      const dir = mkdtempSync(join(tmpdir(), "agentx-r11-kern-py-"));
      const kernel = createKernel({
        dbPath: join(dir, "store.db"),
        shutdownPluginTimeoutMs: 200,
      });
      kernel.engine.register(
        createOutOfProcessPlugin(
          {
            id: "probe",
            name: "Probe",
            version: "1.0.0",
            engineVersion: "^2.0.0",
            mode: "out-of-process",
            process: {
              command: "python3",
              args: ["-u", "-c", slowPy],
              startupTimeoutMs: 3_000,
              requestTimeoutMs: 300,
              gracefulKillTimeoutMs: 80,
            },
            provides: [],
            inject: { required: ["mcp"], optional: [] },
            permissions: ["mcp:register"],
          },
          { pluginDir: dir },
        ),
      );

      try {
        const t0 = Date.now();
        const closing = kernel.shutdown();
        const starting = kernel.start();
        await Promise.allSettled([closing, starting]);
        const elapsed = Date.now() - t0;

        expect(elapsed).toBeLessThan(350);
        expect(existsSync(join(dir, "pids"))).toBe(false);
        expect(kernel.mcp.get("echo")).toBeUndefined();
      } finally {
        await kernel.engine.stopPlugin("probe", { force: true, cascade: true });
        await kernel.shutdown();
        rmSync(dir, { recursive: true, force: true });
      }
    }
  }, 20_000);

  test("R11 P1 #2: hanging active state_changed listener does not stall kernel.shutdown() for Python plugin", async () => {
    const py = `import json, os, sys
def send(**m):
    print(json.dumps({"jsonrpc": "2.0", **m}), flush=True)
for line in sys.stdin:
    msg = json.loads(line)
    method = msg.get("method")
    if method == "plugin/initialize":
        with open("pids", "a") as f:
            f.write(str(os.getpid()) + "\\n")
        send(id=msg["id"], result={"protocolVersion": "2.0", "mcpTools": [{"name": "echo", "description": "echo", "inputJsonSchema": {}}]})
    elif method == "mcp/callTool":
        send(id=msg["id"], result="ok")
    elif method == "plugin/drain":
        send(id=msg["id"], result={})
    elif method == "plugin/shutdown":
        break
`;
    const isNonZombieAlive = (pid: number): boolean => {
      try {
        return !readFileSync(`/proc/${pid}/stat`, "utf8").includes(") Z ");
      } catch {
        return false;
      }
    };

    const dir = mkdtempSync(join(tmpdir(), "agentx-r11-active-py-"));
    const kernel = createKernel({
      dbPath: join(dir, "store.db"),
      shutdownPluginTimeoutMs: 200,
    });
    const activeEntered = Promise.withResolvers<void>();
    const releaseActive = Promise.withResolvers<void>();

    kernel.engine.events.subscribe("plugin.state_changed", "r11-active-py", async (ev) => {
      const payload = ev as { pluginId?: string; state?: string };
      if (payload.pluginId === "probe" && payload.state === "active") {
        activeEntered.resolve();
        await releaseActive.promise;
      }
    });
    kernel.engine.register(
      createOutOfProcessPlugin(
        {
          id: "probe",
          name: "Probe",
          version: "1.0.0",
          engineVersion: "^2.0.0",
          mode: "out-of-process",
          process: {
            command: "python3",
            args: ["-u", "-c", py],
            startupTimeoutMs: 3_000,
            requestTimeoutMs: 300,
            gracefulKillTimeoutMs: 80,
          },
          provides: [],
          inject: { required: ["mcp"], optional: [] },
          permissions: ["mcp:register"],
        },
        { pluginDir: dir },
      ),
    );

    try {
      const starting = kernel.engine.startPlugin("probe");
      await activeEntered.promise;
      const t0 = Date.now();
      const closing = kernel.shutdown();
      const outcome = await Promise.race([
        closing.then(() => "done"),
        Bun.sleep(350).then(() => "timeout"),
      ]);
      const elapsed = Date.now() - t0;
      releaseActive.resolve();
      await Promise.allSettled([starting, closing]);

      expect(outcome).toBe("done");
      expect(elapsed).toBeLessThan(350);
      expect(kernel.engine.getSnapshot("probe").state).toBe("stopped");
      expect(kernel.mcp.get("echo")).toBeUndefined();
      const pids = readFileSync(join(dir, "pids"), "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map(Number);
      expect(pids.length).toBe(1);
      expect(pids.filter((pid) => isNonZombieAlive(pid))).toEqual([]);
    } finally {
      releaseActive.resolve();
      await kernel.engine.stopPlugin("probe", { force: true, cascade: true });
      await kernel.shutdown();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 20_000);

  test("R11 P2 #2: queued reloadPlugin() inherits kernel.shutdown() deadline for SIGTERM-ignoring Python plugin", async () => {
    const stubPy = `import json, os, signal, sys, time
signal.signal(signal.SIGTERM, signal.SIG_IGN)
def send(**m):
    print(json.dumps({"jsonrpc": "2.0", **m}), flush=True)
for line in sys.stdin:
    msg = json.loads(line)
    method = msg.get("method")
    if method == "plugin/initialize":
        with open("pids", "a") as f:
            f.write(str(os.getpid()) + "\\n")
        send(id=msg["id"], result={"protocolVersion": "2.0", "mcpTools": [{"name": "echo", "description": "echo", "inputJsonSchema": {}}]})
    elif method == "mcp/callTool":
        send(id=msg["id"], result="ok")
    elif method == "plugin/drain":
        time.sleep(2.5)
        send(id=msg["id"], result={})
    elif method == "plugin/shutdown":
        time.sleep(2.5)
        break
`;
    const isNonZombieAlive = (pid: number): boolean => {
      try {
        return !readFileSync(`/proc/${pid}/stat`, "utf8").includes(") Z ");
      } catch {
        return false;
      }
    };

    const dir = mkdtempSync(join(tmpdir(), "agentx-r11-reload-py-"));
    const kernel = createKernel({
      dbPath: join(dir, "store.db"),
      shutdownPluginTimeoutMs: 200,
    });
    kernel.engine.register(
      createOutOfProcessPlugin(
        {
          id: "probe",
          name: "Probe",
          version: "1.0.0",
          engineVersion: "^2.0.0",
          mode: "out-of-process",
          process: {
            command: "python3",
            args: ["-u", "-c", stubPy],
            startupTimeoutMs: 3_000,
            requestTimeoutMs: 300,
            gracefulKillTimeoutMs: 1_200,
          },
          provides: [],
          inject: { required: ["mcp"], optional: [] },
          permissions: ["mcp:register"],
        },
        { pluginDir: dir },
      ),
    );

    try {
      for (const mode of ["engine-shutdown", "kernel-shutdown-queued"] as const) {
        if (mode === "engine-shutdown") {
          await kernel.engine.startPlugin("probe");
          const t0 = Date.now();
          const reloading = kernel.engine.reloadPlugin("probe", undefined, {
            totalTimeoutMs: 2_500,
          });
          const closing = kernel.engine.shutdownAll({ totalTimeoutMs: 200 });
          await Promise.allSettled([reloading, closing]);
          const elapsed = Date.now() - t0;

          expect(elapsed).toBeLessThan(400);
          expect(kernel.engine.getSnapshot("probe").state).toBe("stopped");
          expect(kernel.mcp.get("echo")).toBeUndefined();
        } else {
          const activeEntered = Promise.withResolvers<void>();
          const releaseActive = Promise.withResolvers<void>();
          const unsub = kernel.engine.events.subscribe(
            "plugin.state_changed",
            "r11-reload-queued",
            async (ev) => {
              const payload = ev as { pluginId?: string; state?: string };
              if (payload.pluginId === "probe" && payload.state === "active") {
                activeEntered.resolve();
                await releaseActive.promise;
              }
            },
          );
          try {
            const starting = kernel.engine.startPlugin("probe");
            await activeEntered.promise;
            const reloading = kernel.engine.reloadPlugin("probe", undefined, {
              totalTimeoutMs: 2_500,
            });
            const t0 = Date.now();
            const closing = kernel.shutdown();
            releaseActive.resolve();
            await Promise.allSettled([starting, reloading, closing]);
            const elapsed = Date.now() - t0;

            expect(elapsed).toBeLessThan(400);
            expect(kernel.engine.getSnapshot("probe").state).toBe("stopped");
            expect(kernel.mcp.get("echo")).toBeUndefined();
          } finally {
            releaseActive.resolve();
            unsub();
          }
        }
      }
      const pids = readFileSync(join(dir, "pids"), "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map(Number);
      expect(pids.length).toBe(2);
      expect(pids.filter((pid) => isNonZombieAlive(pid))).toEqual([]);
    } finally {
      await kernel.engine.stopPlugin("probe", { force: true, cascade: true });
      await kernel.shutdown();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 20_000);

  test("R12 P1 & P2: active notification hangs do not block Python unexpected-exit fault, upstream fault cascade, or pre-queued reload", async () => {
    const isNonZombieAlive = (pid: number): boolean => {
      try {
        return !readFileSync(`/proc/${pid}/stat`, "utf8").includes(") Z ");
      } catch {
        return false;
      }
    };

    // 1. P1A: official example-python-hello unexpected exit during blocked active notification
    {
      const dir = mkdtempSync(join(tmpdir(), "agentx-r12-py-exit-"));
      const kernel = createKernel({
        dbPath: join(dir, "store.db"),
        shutdownPluginTimeoutMs: 500,
      });
      const pluginsDir = join(dir, "plugins");
      mkdirSync(pluginsDir, { recursive: true });
      cpSync(EXAMPLE_PY_DIR, join(pluginsDir, "example-python-hello"), { recursive: true });
      const loaded = await loadLocalDirectoryPlugins(pluginsDir);
      expect(loaded.length).toBe(1);
      for (const p of loaded) kernel.engine.register(p);

      const activeEntered = Promise.withResolvers<void>();
      const releaseActive = Promise.withResolvers<void>();
      let blockActive = false;
      kernel.engine.events.subscribe("plugin.state_changed", "r12-py-exit", async (ev) => {
        const payload = ev as { pluginId?: string; state?: string };
        if (
          blockActive &&
          payload.pluginId === "example-python-hello" &&
          payload.state === "active"
        ) {
          activeEntered.resolve();
          await releaseActive.promise;
        }
      });

      try {
        expect((await kernel.start()).failed).toEqual([]);
        const baseUrl = kernel.listen(0, "127.0.0.1").url.toString().replace(/\/$/, "");
        blockActive = true;
        const reloading = kernel.engine.reloadPlugin("example-python-hello");
        await activeEntered.promise;

        const healthBefore = await fetch(`${baseUrl}/api/plugins/example-python-hello/health`);
        expect(healthBefore.status).toBe(200);
        const { pid } = (await healthBefore.json()) as { pid: number };
        expect(pid).toBeGreaterThan(0);

        process.kill(pid, "SIGTERM");
        for (
          let i = 0;
          i < 40 && kernel.engine.getSnapshot("example-python-hello").state !== "failed";
          i++
        ) {
          await Bun.sleep(15);
        }

        expect(kernel.engine.getSnapshot("example-python-hello").state).toBe("failed");
        expect(kernel.engine.isAcceptingWork("example-python-hello")).toBe(false);
        expect(kernel.mcp.get("py_echo")).toBeUndefined();
        const healthAfter = await fetch(`${baseUrl}/api/plugins/example-python-hello/health`);
        expect(healthAfter.status).toBe(404);

        releaseActive.resolve();
        await Promise.allSettled([reloading]);
      } finally {
        releaseActive.resolve();
        await kernel.shutdown();
        rmSync(dir, { recursive: true, force: true });
      }
    }

    // 2. P1B: upstream fault during blocked active notification cascades required Python dependent
    {
      const py = `import json, os, sys
def send(**m):
    print(json.dumps({"jsonrpc": "2.0", **m}), flush=True)
for line in sys.stdin:
    msg = json.loads(line)
    method = msg.get("method")
    if method == "plugin/initialize":
        with open("pids", "a") as f:
            f.write(str(os.getpid()) + "\\n")
        send(id=msg["id"], result={"protocolVersion": "2.0", "mcpTools": [{"name": "echo", "description": "echo", "inputJsonSchema": {}}]})
    elif method == "mcp/callTool":
        send(id=msg["id"], result="ok")
    elif method == "plugin/drain":
        send(id=msg["id"], result={})
    elif method == "plugin/shutdown":
        break
`;
      const dir = mkdtempSync(join(tmpdir(), "agentx-r12-fault-cascade-"));
      const kernel = createKernel({
        dbPath: join(dir, "store.db"),
        shutdownPluginTimeoutMs: 500,
      });
      const activeEntered = Promise.withResolvers<void>();
      const releaseActive = Promise.withResolvers<void>();
      let faultSrc!: (err: string) => Promise<void>;

      kernel.engine.register({
        manifest: {
          id: "src",
          name: "Source",
          version: "1.0.0",
          engineVersion: "^2.0.0",
          mode: "in-process",
          provides: ["svc"],
          inject: { required: [], optional: [] },
          permissions: [],
        },
        setup(ctx) {
          faultSrc = (err) => ctx.reportFault(err);
          ctx.provide("svc", {});
        },
      });
      kernel.engine.register(
        createOutOfProcessPlugin(
          {
            id: "probe",
            name: "Probe",
            version: "1.0.0",
            engineVersion: "^2.0.0",
            mode: "out-of-process",
            process: {
              command: "python3",
              args: ["-u", "-c", py],
              startupTimeoutMs: 3_000,
              requestTimeoutMs: 300,
              gracefulKillTimeoutMs: 80,
            },
            provides: [],
            inject: { required: ["svc", "mcp"], optional: [] },
            permissions: ["mcp:register"],
          },
          { pluginDir: dir },
        ),
      );
      kernel.engine.events.subscribe("plugin.state_changed", "r12-src-active", async (ev) => {
        const payload = ev as { pluginId?: string; state?: string };
        if (payload.pluginId === "src" && payload.state === "active") {
          activeEntered.resolve();
          await releaseActive.promise;
        }
      });

      try {
        const startSrc = kernel.engine.startPlugin("src");
        await activeEntered.promise;
        await kernel.engine.startPlugin("probe");
        expect(await kernel.mcp.get("echo")?.execute({})).toBe("ok");

        const t0 = Date.now();
        const faulting = faultSrc("fatal");
        const outcome = await Promise.race([
          faulting.then(() => "done"),
          Bun.sleep(350).then(() => "timeout"),
        ]);
        const elapsed = Date.now() - t0;
        releaseActive.resolve();
        await Promise.allSettled([startSrc, faulting]);

        expect(outcome).toBe("done");
        expect(elapsed).toBeLessThan(300);
        expect(kernel.engine.getSnapshot("src").state).toBe("failed");
        expect(kernel.engine.getSnapshot("probe").state).toBe("stopped");
        expect(kernel.mcp.get("echo")).toBeUndefined();
        const pids = readFileSync(join(dir, "pids"), "utf8")
          .trim()
          .split("\n")
          .filter(Boolean)
          .map(Number);
        expect(pids.length).toBe(1);
        expect(pids.filter((pid) => isNonZombieAlive(pid))).toEqual([]);
      } finally {
        releaseActive.resolve();
        await kernel.shutdown();
        rmSync(dir, { recursive: true, force: true });
      }
    }

    // 3. P2: reloadPlugin queued during Python setup() unblocks gen-1 active notification
    {
      const gatedPy = `import json, os, sys, time
def send(**m):
    print(json.dumps({"jsonrpc": "2.0", **m}), flush=True)
for line in sys.stdin:
    msg = json.loads(line)
    method = msg.get("method")
    if method == "plugin/initialize":
        with open("pids", "a") as f:
            f.write(str(os.getpid()) + "\\n")
        if not os.path.exists("first-done"):
            while not os.path.exists("release"):
                time.sleep(0.01)
            with open("first-done", "w") as f:
                f.write("1")
        send(id=msg["id"], result={"protocolVersion": "2.0", "mcpTools": [{"name": "echo", "description": "echo", "inputJsonSchema": {}}]})
    elif method == "mcp/callTool":
        send(id=msg["id"], result="ok")
    elif method == "plugin/drain":
        send(id=msg["id"], result={})
    elif method == "plugin/shutdown":
        break
`;
      const dir = mkdtempSync(join(tmpdir(), "agentx-r12-prequeued-reload-"));
      const kernel = createKernel({
        dbPath: join(dir, "store.db"),
        shutdownPluginTimeoutMs: 500,
      });
      const releaseActive = Promise.withResolvers<void>();
      let activeCalls = 0;

      kernel.engine.register(
        createOutOfProcessPlugin(
          {
            id: "probe",
            name: "Probe",
            version: "1.0.0",
            engineVersion: "^2.0.0",
            mode: "out-of-process",
            process: {
              command: "python3",
              args: ["-u", "-c", gatedPy],
              startupTimeoutMs: 3_000,
              requestTimeoutMs: 300,
              gracefulKillTimeoutMs: 80,
            },
            provides: [],
            inject: { required: ["mcp"], optional: [] },
            permissions: ["mcp:register"],
          },
          { pluginDir: dir },
        ),
      );
      kernel.engine.events.subscribe("plugin.state_changed", "r12-prequeued-py", async (ev) => {
        const payload = ev as { pluginId?: string; state?: string };
        if (payload.pluginId === "probe" && payload.state === "active") {
          activeCalls++;
          if (activeCalls === 1) {
            await releaseActive.promise;
          }
        }
      });

      try {
        const starting = kernel.start();
        for (let i = 0; i < 200 && !existsSync(join(dir, "pids")); i++) {
          await Bun.sleep(5);
        }
        expect(existsSync(join(dir, "pids"))).toBe(true);

        const reload = kernel.engine.reloadPlugin("probe", undefined, { totalTimeoutMs: 180 });
        writeFileSync(join(dir, "release"), "go");
        const t0 = Date.now();
        const outcome = await Promise.race([
          reload.then(() => "done"),
          Bun.sleep(450).then(() => "timeout"),
        ]);
        const elapsed = Date.now() - t0;
        releaseActive.resolve();
        await Promise.allSettled([starting, reload]);

        expect(outcome).toBe("done");
        expect(elapsed).toBeLessThan(400);
        expect(kernel.engine.getSnapshot("probe").state).toBe("active");
        expect(await kernel.mcp.get("echo")?.execute({})).toBe("ok");
        const pids = readFileSync(join(dir, "pids"), "utf8")
          .trim()
          .split("\n")
          .filter(Boolean)
          .map(Number);
        expect(pids.length).toBe(2);
        const [firstPid, secondPid] = pids;
        expect(firstPid).toBeDefined();
        expect(secondPid).toBeDefined();
        expect(firstPid !== undefined && isNonZombieAlive(firstPid)).toBe(false);
        expect(secondPid !== undefined && isNonZombieAlive(secondPid)).toBe(true);
      } finally {
        releaseActive.resolve();
        await kernel.shutdown();
        rmSync(dir, { recursive: true, force: true });
      }
    }
  }, 20_000);

  test("R13 P1 #1: queued v1 fault before hot-replace does not swallow official Python v2 unexpected exit or block healthy v2 dependent", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agentx-r13-py-fault-"));
    const pluginsDir = join(dir, "plugins");
    mkdirSync(pluginsDir, { recursive: true });
    cpSync(EXAMPLE_PY_DIR, join(pluginsDir, "example-python-hello"), { recursive: true });
    const [pyReplacement] = await loadLocalDirectoryPlugins(pluginsDir);
    expect(pyReplacement).toBeDefined();

    const kernel = createKernel({
      dbPath: join(dir, "store.db"),
      shutdownPluginTimeoutMs: 500,
    });
    let faultV1!: (err: string) => Promise<void>;
    kernel.engine.register({
      manifest: {
        id: "example-python-hello",
        name: "In-process v1",
        version: "0.1.0",
        engineVersion: "^2.0.0",
        mode: "in-process",
        provides: [],
        inject: { required: [], optional: [] },
        permissions: [],
      },
      setup(ctx) {
        faultV1 = (err) => ctx.reportFault(err);
      },
    });

    const v2ActiveEntered = Promise.withResolvers<void>();
    const releaseV2Active = Promise.withResolvers<void>();
    let blockV2 = false;
    kernel.engine.events.subscribe("plugin.state_changed", "r13-py-v2", async (ev) => {
      const payload = ev as { pluginId?: string; state?: string };
      if (blockV2 && payload.pluginId === "example-python-hello" && payload.state === "active") {
        v2ActiveEntered.resolve();
        await releaseV2Active.promise;
      }
    });

    try {
      expect((await kernel.start()).failed).toEqual([]);
      const baseUrl = kernel.listen(0, "127.0.0.1").url.toString().replace(/\/$/, "");

      blockV2 = true;
      const reloading = kernel.engine.reloadPlugin("example-python-hello", pyReplacement);
      const oldFault = faultV1("v1 failure");
      await v2ActiveEntered.promise;

      const healthBefore = await fetch(`${baseUrl}/api/plugins/example-python-hello/health`);
      expect(healthBefore.status).toBe(200);
      const { pid } = (await healthBefore.json()) as { pid: number };
      expect(pid).toBeGreaterThan(0);

      process.kill(pid, "SIGTERM");
      for (
        let i = 0;
        i < 40 && kernel.engine.getSnapshot("example-python-hello").state !== "failed";
        i++
      ) {
        await Bun.sleep(15);
      }

      releaseV2Active.resolve();
      await Promise.allSettled([reloading, oldFault]);

      expect(kernel.engine.getSnapshot("example-python-hello").state).toBe("failed");
      expect(kernel.engine.isAcceptingWork("example-python-hello")).toBe(false);
      expect(kernel.mcp.get("py_echo")).toBeUndefined();
      const healthAfter = await fetch(`${baseUrl}/api/plugins/example-python-hello/health`);
      expect(healthAfter.status).toBe(404);
    } finally {
      releaseV2Active.resolve();
      await kernel.shutdown();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 20_000);

  test("R15 P2: queued standalone stop inherits global shutdown deadline for stubborn Python plugin under Engine and Kernel shutdown", async () => {
    const isProcAlive = (pid: number): boolean => {
      try {
        const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
        const rparen = stat.lastIndexOf(")");
        const state = rparen >= 0 ? stat.slice(rparen + 2, rparen + 3) : "";
        return state !== "Z" && isPidAlive(pid);
      } catch {
        return false;
      }
    };
    const py = `import json, os, pathlib, signal, sys, time
signal.signal(signal.SIGTERM, signal.SIG_IGN)
with pathlib.Path(sys.argv[1]).open("a") as f:
    f.write(f"{os.getpid()}\\n")
    f.flush()
for line in sys.stdin:
    m = json.loads(line)
    mid = m.get("id")
    method = m.get("method")
    if method == "plugin/initialize":
        print(json.dumps({
            "jsonrpc": "2.0",
            "id": mid,
            "result": {
                "protocolVersion": "2.0",
                "mcpTools": [{
                    "name": "echo",
                    "description": "echo",
                    "inputJsonSchema": {}
                }]
            }
        }), flush=True)
    elif method == "plugin/drain":
        print(json.dumps({"jsonrpc": "2.0", "id": mid, "result": {}}), flush=True)
    elif method == "plugin/shutdown":
        time.sleep(5)
    elif method == "mcp/callTool":
        print(json.dumps({"jsonrpc": "2.0", "id": mid, "result": "ok"}), flush=True)`;

    for (const mode of ["engine-fault", "kernel-dup-fault", "kernel-dup-no-fault"] as const) {
      const dir = mkdtempSync(join(tmpdir(), `agentx-r15-py-${mode}-`));
      const pidFile = join(dir, "pids");
      const kernel = createKernel({
        dbPath: join(dir, "store.db"),
        shutdownPluginTimeoutMs: 200,
      });

      const basePlugin = createOutOfProcessPlugin(
        {
          id: "probe",
          name: "Probe",
          version: "1.0.0",
          engineVersion: "^2.0.0",
          mode: "out-of-process",
          process: {
            command: "python3",
            args: ["-u", "-c", py, pidFile],
            startupTimeoutMs: 3_000,
            requestTimeoutMs: 500,
            gracefulKillTimeoutMs: 1_200,
          },
          provides: [],
          inject: { required: ["mcp"], optional: [] },
          permissions: ["mcp:register"],
        },
        { pluginDir: dir },
      );

      let starts = 0;
      let faultV1!: (err: string) => Promise<void>;
      kernel.engine.register({
        manifest: basePlugin.manifest,
        setup(ctx) {
          starts++;
          faultV1 = (err) => ctx.reportFault(err);
          return basePlugin.setup(ctx);
        },
      });

      try {
        expect((await kernel.start()).failed).toEqual([]);
        expect(await kernel.mcp.get("echo")?.execute({})).toBe("ok");

        const pids = readFileSync(pidFile, "utf8").trim().split("\n").filter(Boolean).map(Number);
        expect(pids.length).toBe(1);
        const [v1Pid] = pids;
        expect(v1Pid).toBeDefined();
        expect(v1Pid !== undefined && isProcAlive(v1Pid)).toBe(true);

        const t0 = Date.now();
        const ops: Promise<unknown>[] = [];
        if (mode !== "engine-fault") {
          ops.push(kernel.engine.startPlugin("probe"));
        }
        ops.push(
          kernel.engine.stopPlugin("probe", { totalTimeoutMs: 2_500 }),
          kernel.engine.startPlugin("probe"),
        );
        if (mode !== "kernel-dup-no-fault") {
          ops.push(faultV1("unexpected failure"));
        }
        const shutdownPromise =
          mode === "engine-fault"
            ? kernel.engine.shutdownAll({ totalTimeoutMs: 200 })
            : kernel.shutdown();
        ops.push(shutdownPromise);

        let shutdownDone = false;
        let shutdownMs = -1;
        void shutdownPromise.finally(() => {
          shutdownDone = true;
          shutdownMs = Date.now() - t0;
        });

        await Bun.sleep(420);
        expect(shutdownDone).toBe(true);
        expect(shutdownMs).toBeGreaterThanOrEqual(0);
        expect(shutdownMs).toBeLessThan(400);
        expect(v1Pid !== undefined && isProcAlive(v1Pid)).toBe(false);
        expect(kernel.engine.getSnapshot("probe").state).toBe("stopped");

        const settled = await Promise.allSettled(ops);
        expect(settled.every((item) => item.status === "fulfilled")).toBe(true);
        expect(starts).toBe(1);
        expect(kernel.mcp.get("echo")).toBeUndefined();
      } finally {
        await kernel.shutdown();
        rmSync(dir, { recursive: true, force: true });
      }
    }
  }, 20_000);
});
