import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PluginEngine } from "@agentx/core";
import type { PluginManifest } from "@agentx/protocol";
import {
  type AuthServiceContract,
  type CommandRegistryContract,
  createOutOfProcessPlugin,
  type McpRegistryContract,
  type McpToolRegistration,
  PluginRouterRegistry,
  type PluginStorageContract,
  type SlashCommandRegistration,
} from "../src/index.ts";

const EXAMPLE_PY_DIR = resolve(import.meta.dir, "../../../plugins/example-python-hello");
const EXAMPLE_PY_MANIFEST = JSON.parse(
  readFileSync(join(EXAMPLE_PY_DIR, "plugin.json"), "utf8"),
) as PluginManifest;

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function createMemoryHostEngine() {
  const engine = new PluginEngine();
  const commandsMap = new Map<string, SlashCommandRegistration>();
  const mcpMap = new Map<string, McpToolRegistration>();
  const kvMap = new Map<string, unknown>();
  const routers = new PluginRouterRegistry({
    isAcceptingWork: (pluginId) => engine.isAcceptingWork(pluginId),
  });

  const commands: CommandRegistryContract = {
    register(cmd) {
      commandsMap.set(cmd.name, cmd);
      return () => {
        if (commandsMap.get(cmd.name) === cmd) commandsMap.delete(cmd.name);
      };
    },
    get: (name) => commandsMap.get(name),
    list: () => Array.from(commandsMap.values()),
  };

  const mcp: McpRegistryContract = {
    register(tool) {
      mcpMap.set(tool.name, tool);
      return () => {
        if (mcpMap.get(tool.name) === tool) mcpMap.delete(tool.name);
      };
    },
    get: (name) => mcpMap.get(name),
    list: () => Array.from(mcpMap.values()),
  };

  const storage: PluginStorageContract = {
    setKv(pluginId, scopeKey, key, value) {
      kvMap.set(`${pluginId}\0${scopeKey}\0${key}`, value);
    },
    getKv<T>(pluginId: string, scopeKey: string, key: string) {
      return kvMap.get(`${pluginId}\0${scopeKey}\0${key}`) as T | undefined;
    },
    deleteKv(pluginId, scopeKey, key) {
      kvMap.delete(`${pluginId}\0${scopeKey}\0${key}`);
    },
    listKv<T>(pluginId: string, scopeKey: string, prefix = "") {
      const base = `${pluginId}\0${scopeKey}\0`;
      const out: Array<{ key: string; value: T }> = [];
      for (const [k, v] of kvMap.entries()) {
        if (!k.startsWith(base)) continue;
        const short = k.slice(base.length);
        if (short.startsWith(prefix)) out.push({ key: short, value: v as T });
      }
      return out;
    },
    setConfig() {},
    getMergedConfig: () => ({}),
  };

  const auth: AuthServiceContract = {
    isOrgMember: () => true,
    listOrganizationsForUser: (userId) =>
      userId === "usr_1"
        ? [{ id: "org_1", name: "Org 1", role: "owner", createdAt: 1, updatedAt: 1 }]
        : [],
  };

  engine.provideHostService("commands", commands);
  engine.provideHostService("mcp", mcp);
  engine.provideHostService("storage", storage);
  engine.provideHostService("httpRouterRegistry", routers);
  engine.provideHostService("auth", auth);

  const dispatcher = routers.createDispatcher(async (c, next) => {
    const token = c.req.header("authorization");
    if (token !== "Bearer valid-token") {
      return c.json({ error: "unauthorized" }, 401);
    }
    c.set("user" as never, { id: "usr_1", username: "alice" } as never);
    await next();
  });

  return { engine, commands, mcp, storage, routers, dispatcher };
}

describe("@agentx/plugin-sdk out-of-process JSON-RPC 2.0 bridge (M3 Batch 7)", () => {
  test("runs official Python example plugin end-to-end: command, MCP tools, hooks, events, HTTP auth/public, KV callbacks, and LIFO cleanup", async () => {
    const host = createMemoryHostEngine();
    const plugin = createOutOfProcessPlugin(EXAMPLE_PY_MANIFEST, { pluginDir: EXAMPLE_PY_DIR });
    host.engine.register(plugin);

    const startRes = await host.engine.startAll();
    expect(startRes.failed).toEqual([]);
    expect(startRes.started).toContain("example-python-hello");

    try {
      // 1. Slash command with bidirectional host/storage.kv callbacks
      const cmd = host.commands.get("pyhello");
      expect(cmd).toBeDefined();
      const r1 = await cmd?.execute({
        orgId: "org_1",
        conversationType: "channel",
        conversationId: "chn_1",
        senderId: "usr_1",
        rawArgs: "AgentX",
        targetHandles: [],
      });
      expect(r1?.body).toContain("Hello from Python");
      expect(r1?.body).toContain("count=1): AgentX");
      const pyPid = Number(r1?.metadata?.pid);
      expect(pyPid).toBeGreaterThan(0);

      const r2 = await cmd?.execute({
        orgId: "org_1",
        conversationType: "channel",
        conversationId: "chn_1",
        senderId: "usr_1",
        rawArgs: "Again",
        targetHandles: [],
      });
      expect(r2?.body).toContain("count=2): Again");

      // 2. MCP tools (py_echo + py_kv_counter + AbortSignal cancellation)
      const echoTool = host.mcp.get("py_echo");
      const kvTool = host.mcp.get("py_kv_counter");
      expect(echoTool).toBeDefined();
      expect(kvTool).toBeDefined();

      const echoRes = (await echoTool?.execute({ text: "ping" })) as {
        content: Array<{ text: string }>;
      };
      expect(echoRes.content[0]?.text).toBe("py_echo:ping");

      const kv1 = (await kvTool?.execute({ scopeKey: "proj:1", key: "hits" })) as {
        content: Array<{ text: string }>;
      };
      const kv2 = (await kvTool?.execute({ scopeKey: "proj:1", key: "hits" })) as {
        content: Array<{ text: string }>;
      };
      expect(JSON.parse(kv1.content[0]?.text ?? "{}").count).toBe(1);
      expect(JSON.parse(kv2.content[0]?.text ?? "{}").count).toBe(2);

      // Live AbortSignal cancellation of slow Python tool
      const abortCtrl = new AbortController();
      const startedAt = Date.now();
      setTimeout(() => abortCtrl.abort(new Error("user cancelled")), 50);
      await expect(
        echoTool?.execute({ text: "slow", delayMs: 5_000 }, { signal: abortCtrl.signal }),
      ).rejects.toThrow("Request cancelled");
      expect(Date.now() - startedAt).toBeLessThan(1_500);

      // 3. Hook transformation & abort
      const transformed = await host.engine.hooks.run("message.beforeSend", {
        orgId: "org_1",
        conversationType: "channel",
        conversationId: "chn_1",
        senderId: "usr_1",
        body: "[py-upper] hello python",
      });
      expect(transformed.body).toBe("HELLO PYTHON");

      await expect(
        host.engine.hooks.run("message.beforeSend", {
          orgId: "org_1",
          conversationType: "channel",
          conversationId: "chn_1",
          senderId: "usr_1",
          body: "please [py-block] this",
        }),
      ).rejects.toThrow("Blocked by Python plugin hook");

      // 4. Event subscription (message.created -> observedMessages)
      await host.engine.events.emit("message.created", {
        orgId: "org_1",
        conversationType: "channel",
        conversationId: "chn_1",
        message: {
          id: "msg_1",
          orgId: "org_1",
          conversationType: "channel",
          conversationId: "chn_1",
          senderType: "user",
          senderId: "usr_1",
          kind: "text",
          body: "hi",
          content: null,
          metadata: null,
          replyToId: null,
          createdAt: Date.now(),
          updatedAt: Date.now(),
        },
      });
      await Bun.sleep(40);

      // 5. HTTP routes: public route bypasses auth, private route enforces auth & strips credentials
      const healthRes = await host.dispatcher.fetch(
        new Request("http://local/api/plugins/example-python-hello/health"),
      );
      expect(healthRes.status).toBe(200);
      expect(healthRes.headers.get("x-plugin-lang")).toBe("python");
      expect(await healthRes.json()).toEqual({ status: "healthy", pid: pyPid });

      const unauthStatus = await host.dispatcher.fetch(
        new Request("http://local/api/plugins/example-python-hello/status"),
      );
      expect(unauthStatus.status).toBe(401);

      const authStatus = await host.dispatcher.fetch(
        new Request("http://local/api/plugins/example-python-hello/status", {
          headers: {
            Authorization: "Bearer valid-token",
            Cookie: "session=top-secret-cookie",
          },
        }),
      );
      expect(authStatus.status).toBe(200);
      const statusBody = (await authStatus.json()) as {
        ok: boolean;
        plugin: string;
        pid: number;
        observedMessages: number;
        userId: string;
        hasAuthorizationHeader: boolean;
        hasCookieHeader: boolean;
      };
      expect(statusBody).toEqual({
        ok: true,
        plugin: "example-python-hello",
        pid: pyPid,
        observedMessages: 1,
        userId: "usr_1",
        hasAuthorizationHeader: false,
        hasCookieHeader: false,
      });

      const echoHttp = await host.dispatcher.fetch(
        new Request("http://local/api/plugins/example-python-hello/echo?tag=v2", {
          method: "POST",
          headers: {
            Authorization: "Bearer valid-token",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ hello: "bridge" }),
        }),
      );
      expect(echoHttp.status).toBe(200);
      expect(await echoHttp.json()).toEqual({
        echo: { hello: "bridge" },
        query: { tag: "v2" },
        userId: "usr_1",
      });

      // 6. LIFO stop unregisters all capabilities and terminates Python process
      await host.engine.stopPlugin("example-python-hello");
      expect(host.commands.get("pyhello")).toBeUndefined();
      expect(host.mcp.get("py_echo")).toBeUndefined();
      expect(host.mcp.get("py_kv_counter")).toBeUndefined();
      expect(host.routers.has("example-python-hello")).toBe(false);
      expect(isPidAlive(pyPid)).toBe(false);
    } finally {
      await host.engine.shutdownAll({ force: true });
    }
  });

  test("enforces permission guardrails, env isolation, secret redaction, cwd confinement, and stubborn grandchild cleanup on stop & crash", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agentx-oop-sec-"));
    try {
      // 1. Forbidden env var and cwd path traversal rejected before spawning
      expect(() =>
        createOutOfProcessPlugin(
          {
            id: "bad-env",
            name: "Bad Env",
            version: "1.0.0",
            engineVersion: "^2.0.0",
            mode: "out-of-process",
            inject: { required: [], optional: [] },
            provides: [],
            permissions: [],
            process: {
              command: "python3",
              args: ["-c", "pass"],
              env: { LD_PRELOAD: "/tmp/evil.so" },
            },
          },
          { pluginDir: dir },
        ),
      ).not.toThrow();

      const host0 = createMemoryHostEngine();
      host0.engine.register(
        createOutOfProcessPlugin(
          {
            id: "bad-env",
            name: "Bad Env",
            version: "1.0.0",
            engineVersion: "^2.0.0",
            mode: "out-of-process",
            inject: { required: [], optional: [] },
            provides: [],
            permissions: [],
            process: {
              command: "python3",
              args: ["-c", "pass"],
              env: { LD_PRELOAD: "/tmp/evil.so" },
            },
          },
          { pluginDir: dir },
        ),
      );
      host0.engine.register(
        createOutOfProcessPlugin(
          {
            id: "bad-cwd",
            name: "Bad Cwd",
            version: "1.0.0",
            engineVersion: "^2.0.0",
            mode: "out-of-process",
            inject: { required: [], optional: [] },
            provides: [],
            permissions: [],
            process: {
              command: "python3",
              args: ["-c", "pass"],
              cwd: "../../outside",
            },
          },
          { pluginDir: dir },
        ),
      );
      const badStart = await host0.engine.startAll();
      expect(badStart.failed.map((f) => f.id).sort()).toEqual(["bad-cwd", "bad-env"]);
      await host0.engine.shutdownAll({ force: true });

      // 2. Permission enforcement on host RPC + host env isolation + stubborn grandchild cleanup on stop & crash
      const grandchildFile = join(dir, "grandchild.pid");
      const probePy = join(dir, "probe.py");
      writeFileSync(
        probePy,
        `import json, os, signal, subprocess, sys, threading
signal.signal(signal.SIGTERM, signal.SIG_IGN)
gc_file = ${JSON.stringify(grandchildFile)}
gc = subprocess.Popen([sys.executable, "-c", "import signal, time; signal.signal(signal.SIGTERM, signal.SIG_IGN); time.sleep(60)"])
with open(gc_file, "w") as f:
    f.write(str(gc.pid))
lock = threading.Lock()
pending = {}
def send(o):
    with lock:
        sys.stdout.write(json.dumps(o) + "\\n")
        sys.stdout.flush()
def call_host(method, params):
    ev = threading.Event()
    box = {}
    pending["h1"] = (ev, box)
    send({"jsonrpc": "2.0", "id": "h1", "method": method, "params": params})
    ev.wait(5)
    return box
def handle(req_id, method, params):
    if method == "plugin/initialize":
        send({"jsonrpc": "2.0", "id": req_id, "result": {
            "protocolVersion": "2.0",
            "mcpTools": [
                {"name": "probe_sec", "description": "probe", "inputJsonSchema": {"type": "object"}},
                {"name": "probe_crash", "description": "crash", "inputJsonSchema": {"type": "object"}},
                {"name": "probe_slow", "description": "slow", "inputJsonSchema": {"type": "object"}}
            ]
        }})
        return
    if method == "mcp/callTool":
        name = params.get("name")
        if name == "probe_sec":
            kv_res = call_host("host/storage.kv.set", {"scopeKey": "g", "key": "k", "value": 1})
            send({"jsonrpc": "2.0", "id": req_id, "result": {
                "kvErrorCode": kv_res.get("error", {}).get("code"),
                "leakedHostSecret": "AGENTX_SUPER_SECRET" in os.environ,
                "declaredSafeEnv": os.environ.get("PLUGIN_SAFE_KEY"),
            }})
            return
        if name == "probe_slow":
            threading.Event().wait(5)
            send({"jsonrpc": "2.0", "id": req_id, "result": "late"})
            return
        if name == "probe_crash":
            sys.stderr.write("fatal token=MY_DECLARED_SECRET_9999\\n")
            sys.stderr.flush()
            os._exit(2)
    send({"jsonrpc": "2.0", "id": req_id, "result": {}})
for line in sys.stdin:
    m = json.loads(line)
    if "method" in m and "id" in m:
        threading.Thread(target=handle, args=(m["id"], m["method"], m.get("params") or {}), daemon=True).start()
    elif "id" in m and str(m["id"]) in pending:
        ev, box = pending.pop(str(m["id"]))
        box.update(m)
        ev.set()
`,
      );

      // Case A: plugin declares mcp:register ONLY (no storage:kv), stops cleanly and reaps stubborn child + grandchild
      const hostA = createMemoryHostEngine();
      hostA.engine.register(
        createOutOfProcessPlugin(
          {
            id: "probe-stop",
            name: "Probe Stop",
            version: "1.0.0",
            engineVersion: "^2.0.0",
            mode: "out-of-process",
            inject: { required: ["mcp", "storage"], optional: [] },
            provides: [],
            permissions: ["mcp:register"],
            process: {
              command: "python3",
              args: ["-u", probePy],
              env: { PLUGIN_SAFE_KEY: "MY_DECLARED_SECRET_9999" },
              requestTimeoutMs: 250,
              gracefulKillTimeoutMs: 120,
            },
          },
          {
            pluginDir: dir,
            hostEnv: { ...process.env, AGENTX_SUPER_SECRET: "do-not-leak" },
          },
        ),
      );
      const startA = await hostA.engine.startAll();
      expect(startA.failed).toEqual([]);
      const gcPidA = Number(readFileSync(grandchildFile, "utf8").trim());
      expect(isPidAlive(gcPidA)).toBe(true);

      const secTool = hostA.mcp.get("probe_sec");
      const secRes = (await secTool?.execute({})) as {
        kvErrorCode: number;
        leakedHostSecret: boolean;
        declaredSafeEnv: string;
      };
      expect(secRes.kvErrorCode).toBe(-32003);
      expect(secRes.leakedHostSecret).toBe(false);
      expect(secRes.declaredSafeEnv).toBe("MY_DECLARED_SECRET_9999");

      // Request timeout rejects slow tool without breaking subsequent calls
      const slowTool = hostA.mcp.get("probe_slow");
      await expect(slowTool?.execute({})).rejects.toThrow("timed out");
      const secRes2 = (await secTool?.execute({})) as { kvErrorCode: number };
      expect(secRes2.kvErrorCode).toBe(-32003);

      // Stopping plugin reaps BOTH SIGTERM-ignoring child and SIGTERM-ignoring grandchild via SIGKILL -pid
      await hostA.engine.stopPlugin("probe-stop", { force: true });
      await Bun.sleep(50);
      expect(isPidAlive(gcPidA)).toBe(false);

      // Case B: unexpected crash mid-call rejects with redacted stderr and reaps surviving grandchild
      const hostB = createMemoryHostEngine();
      hostB.engine.register(
        createOutOfProcessPlugin(
          {
            id: "probe-crash",
            name: "Probe Crash",
            version: "1.0.0",
            engineVersion: "^2.0.0",
            mode: "out-of-process",
            inject: { required: ["mcp", "storage"], optional: [] },
            provides: [],
            permissions: ["mcp:register"],
            process: {
              command: "python3",
              args: ["-u", probePy],
              env: { PLUGIN_SAFE_KEY: "MY_DECLARED_SECRET_9999" },
              gracefulKillTimeoutMs: 120,
            },
          },
          { pluginDir: dir },
        ),
      );
      expect((await hostB.engine.startAll()).failed).toEqual([]);
      const gcPidB = Number(readFileSync(grandchildFile, "utf8").trim());
      expect(isPidAlive(gcPidB)).toBe(true);

      const crashTool = hostB.mcp.get("probe_crash");
      let crashErr = "";
      try {
        await crashTool?.execute({});
      } catch (err) {
        crashErr = err instanceof Error ? err.message : String(err);
      }
      expect(crashErr).toContain("exited with code 2");
      expect(crashErr).toContain("[REDACTED]");
      expect(crashErr).not.toContain("MY_DECLARED_SECRET_9999");

      await hostB.engine.shutdownAll({ force: true });
      await Bun.sleep(50);
      expect(isPidAlive(gcPidB)).toBe(false);

      // Case C: child advertising mcpTools without mcp:register permission fails startup AND reaps child+grandchild
      const hostC = createMemoryHostEngine();
      hostC.engine.register(
        createOutOfProcessPlugin(
          {
            id: "probe-missing-perm",
            name: "Probe Missing Perm",
            version: "1.0.0",
            engineVersion: "^2.0.0",
            mode: "out-of-process",
            inject: { required: ["mcp", "storage"], optional: [] },
            provides: [],
            permissions: [],
            process: {
              command: "python3",
              args: ["-u", probePy],
              gracefulKillTimeoutMs: 120,
            },
          },
          { pluginDir: dir },
        ),
      );
      const startC = await hostC.engine.startAll();
      expect(startC.failed).toHaveLength(1);
      expect(startC.failed[0]?.error).toContain("mcp:register");
      const gcPidC = Number(readFileSync(grandchildFile, "utf8").trim());
      await Bun.sleep(50);
      expect(isPidAlive(gcPidC)).toBe(false);

      // Case D: HTTP >1MiB body rejected with 413, public route without http:public_webhook fails startup,
      // and graceful drain waits for in-flight slow call to finish cleanly
      const hostD = createMemoryHostEngine();
      hostD.engine.register(
        createOutOfProcessPlugin(EXAMPLE_PY_MANIFEST, { pluginDir: EXAMPLE_PY_DIR }),
      );
      expect((await hostD.engine.startAll()).failed).toEqual([]);
      try {
        const hugeBody = "x".repeat(1_100_000);
        const res413 = await hostD.dispatcher.fetch(
          new Request("http://local/api/plugins/example-python-hello/echo", {
            method: "POST",
            headers: {
              Authorization: "Bearer valid-token",
              "Content-Type": "text/plain",
            },
            body: hugeBody,
          }),
        );
        expect(res413.status).toBe(413);

        // Graceful drain waits for in-flight 120ms Python tool call to finish cleanly
        const slowToolD = hostD.mcp.get("py_echo");
        const inFlight = slowToolD?.execute({ text: "draining", delayMs: 120 });
        await Bun.sleep(20);
        const stopPromise = hostD.engine.stopPlugin("example-python-hello", {
          drainTimeoutMs: 2_000,
        });
        const drainResult = (await inFlight) as { content: Array<{ text: string }> };
        expect(drainResult.content[0]?.text).toBe("py_echo:draining");
        await stopPromise;
      } finally {
        await hostD.engine.shutdownAll({ force: true });
      }

      // Public route declared without http:public_webhook permission fails startup and rolls back
      const hostE = createMemoryHostEngine();
      hostE.engine.register(
        createOutOfProcessPlugin(
          {
            ...EXAMPLE_PY_MANIFEST,
            id: "py-no-webhook-perm",
            permissions: EXAMPLE_PY_MANIFEST.permissions.filter((p) => p !== "http:public_webhook"),
          },
          { pluginDir: EXAMPLE_PY_DIR },
        ),
      );
      const startE = await hostE.engine.startAll();
      expect(startE.failed).toHaveLength(1);
      expect(startE.failed[0]?.error).toContain("http:public_webhook");
      expect(hostE.commands.get("pyhello")).toBeUndefined();
      expect(hostE.mcp.get("py_echo")).toBeUndefined();
      expect(hostE.routers.has("py-no-webhook-perm")).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
