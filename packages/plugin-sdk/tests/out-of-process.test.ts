import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { type Logger, PluginEngine } from "@agentx/core";
import { KernelEventMapSchema, type PluginManifest } from "@agentx/protocol";
import { handleHostLogNotification } from "../src/bridge/host-api.ts";
import { appendBoundedStderr, pumpBridgeStdout } from "../src/bridge/transport-io.ts";
import {
  type AuthServiceContract,
  BridgeOutboundQueue,
  buildBridgeChildEnv,
  type CommandRegistryContract,
  createOutOfProcessPlugin,
  dispatchHostRpcCall,
  MAX_BRIDGE_LINE_BYTES,
  MAX_BRIDGE_STDERR_BYTES,
  type McpRegistryContract,
  type McpToolRegistration,
  OutOfProcessTransport,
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

function createMemoryHostEngine(logger?: Logger) {
  const engine = new PluginEngine(logger ? { logger } : undefined);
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
      expect(crashErr).toContain("exited unexpectedly");
      expect(crashErr).not.toContain("fatal token=");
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

  test("R1 P1 #1 & #4: cancels queued requests before write (zero KV side-effects), bounds outbound backpressure, and shuts down cleanly while paused", async () => {
    // 1. Official Python py_kv_counter: pre-aborted & same-tick abort must NEVER write KV
    const host = createMemoryHostEngine();
    host.engine.register(
      createOutOfProcessPlugin(EXAMPLE_PY_MANIFEST, { pluginDir: EXAMPLE_PY_DIR }),
    );
    expect((await host.engine.startAll()).failed).toEqual([]);
    try {
      const counter = host.mcp.get("py_kv_counter");
      expect(counter).toBeDefined();

      const preCtl = new AbortController();
      preCtl.abort();
      await expect(
        counter?.execute({ scopeKey: "r1p1", key: "already" }, { signal: preCtl.signal }),
      ).rejects.toThrow();

      const sameTickCtl = new AbortController();
      const sameTickJob = counter?.execute(
        { scopeKey: "r1p1", key: "sameTick" },
        { signal: sameTickCtl.signal },
      );
      sameTickCtl.abort();
      await expect(sameTickJob).rejects.toThrow(/Request cancelled/);

      const normalRes = (await counter?.execute({ scopeKey: "r1p1", key: "normal" })) as {
        content: Array<{ text: string }>;
      };
      expect(JSON.parse(normalRes.content[0]?.text ?? "{}").count).toBe(1);

      await Bun.sleep(150);
      expect(host.storage.getKv("example-python-hello", "r1p1", "already")).toBeUndefined();
      expect(host.storage.getKv("example-python-hello", "r1p1", "sameTick")).toBeUndefined();
      expect(host.storage.getKv("example-python-hello", "r1p1", "normal")).toBe(1);
    } finally {
      await host.engine.shutdownAll({ force: true });
    }

    // 2. Unit test for BridgeOutboundQueue budgets and O(1) removal
    const q = new BridgeOutboundQueue({
      maxBytes: 1024,
      maxMessages: 8,
      maxEventBytes: 512,
      maxEventMessages: 3,
      maxControlMessages: 4,
    });
    const ev1 = q.enqueueEvent("e".repeat(200));
    const ev2 = q.enqueueEvent("e".repeat(200));
    const ev3 = q.enqueueEvent("e".repeat(200)); // exceeds 512 event byte cap -> dropped
    expect(ev1).not.toBeNull();
    expect(ev2).not.toBeNull();
    expect(ev3).toBeNull();
    expect(q.droppedEventCount).toBe(1);
    const req1 = q.enqueueRequest(1, "r".repeat(600));
    expect(req1).not.toBeNull();
    if (req1) {
      expect(q.remove(req1)).toBe(true);
      expect(req1.serialized).toBe("");
    }
    q.clear();
    expect(q.count).toBe(0);
    expect(q.bytes).toBe(0);

    // 3. Real Python child paused on stdin: event flood sheds cleanly, queued cancel/timeout
    // never reaches child, request overflow rejects, resume works, and shutdown while paused finishes fast
    const dir = mkdtempSync(join(tmpdir(), "agentx-oop-bp-"));
    try {
      const childScript = `
import json, os, pathlib, sys, time
for line in sys.stdin:
    m = json.loads(line)
    meth = m.get("method")
    if meth == "plugin/shutdown":
        break
    if meth == "event/notify":
        with open("events.log", "a") as f:
            f.write("x")
        if not os.path.exists("gate"):
            pathlib.Path("paused").touch()
            while not os.path.exists("gate"):
                time.sleep(0.01)
    else:
        with open("rec.log", "a") as f:
            f.write(f"{meth}\\n")
        if "id" in m:
            print(json.dumps({"jsonrpc": "2.0", "id": m["id"], "result": "done"}), flush=True)
`;
      const t = new OutOfProcessTransport({
        pluginId: "bp-probe",
        cmd: ["python3", "-u", "-c", childScript],
        cwd: dir,
        env: buildBridgeChildEnv(undefined, process.env),
        gracefulKillTimeoutMs: 150,
        outboundLimits: {
          maxBytes: 1024 * 1024,
          maxMessages: 32,
          maxEventBytes: 512 * 1024,
          maxEventMessages: 4,
        },
        onIncomingRequest: () => null,
      });
      t.start();
      try {
        expect(await t.request("ready")).toBe("done");
        t.notify("event/notify", { first: true });
        for (let i = 0; i < 100 && !existsSync(join(dir, "paused")); i++) {
          await Bun.sleep(10);
        }
        expect(existsSync(join(dir, "paused"))).toBe(true);

        // Flood 40 x 256 KiB events (10 MiB total) while child is paused
        const blob = "a".repeat(256 * 1024);
        for (let i = 0; i < 40; i++) {
          t.notify("event/notify", { i, blob });
        }
        expect(t.droppedEventCount).toBeGreaterThan(30);
        expect(t.outboundQueuedBytes).toBeLessThanOrEqual(512 * 1024);

        // Timed-out & aborted queued requests must be removed before hitting stdin
        await expect(t.request("expired", {}, { timeoutMs: 80 })).rejects.toThrow(/timed out/);
        const abortCtl = new AbortController();
        const abortedJob = t.request("aborted_queued", {}, { signal: abortCtl.signal });
        abortCtl.abort();
        await expect(abortedJob).rejects.toThrow(/Request cancelled/);

        // Overflowing request queue while blocked rejects cleanly
        const overflowPromises: Promise<unknown>[] = [];
        let sawFull = false;
        for (let i = 0; i < 10; i++) {
          const p = t.request("big", { blob }, { timeoutMs: 500 }).catch((err: unknown) => {
            if (err instanceof Error && err.message.includes("outbound queue is full")) {
              sawFull = true;
            }
          });
          overflowPromises.push(p);
        }
        t.cancelAllPending("clear overflow");
        await Promise.all(overflowPromises);
        expect(sawFull).toBe(true);

        // Unblock child and verify ONLY ready + after ran (zero expired / aborted_queued / notifications/cancelled)
        writeFileSync(join(dir, "gate"), "go");
        expect(await t.request("after", {}, { timeoutMs: 3_000 })).toBe("done");
        const rec = readFileSync(join(dir, "rec.log"), "utf8").trim().split("\n");
        expect(rec).toEqual(["ready", "after"]);
      } finally {
        await t.shutdown("done");
      }

      // 4. Shutdown while child is completely blocked on stdin backpressure must finish promptly & reap child
      const dir2 = mkdtempSync(join(tmpdir(), "agentx-oop-bp-stop-"));
      try {
        const t2 = new OutOfProcessTransport({
          pluginId: "bp-stop",
          cmd: ["python3", "-u", "-c", childScript],
          cwd: dir2,
          env: buildBridgeChildEnv(undefined, process.env),
          gracefulKillTimeoutMs: 150,
          onIncomingRequest: () => null,
        });
        t2.start();
        const pid2 = t2.pid;
        expect(await t2.request("ready")).toBe("done");
        t2.notify("event/notify", { first: true });
        for (let i = 0; i < 100 && !existsSync(join(dir2, "paused")); i++) {
          await Bun.sleep(10);
        }
        const blob = "b".repeat(256 * 1024);
        for (let i = 0; i < 20; i++) {
          t2.notify("event/notify", { i, blob });
        }
        const t0 = Date.now();
        await t2.shutdown("blocked shutdown");
        expect(Date.now() - t0).toBeLessThan(1_500);
        expect(t2.outboundQueuedCount).toBe(0);
        expect(pid2).not.toBeNull();
        if (pid2 !== null) expect(isPidAlive(pid2)).toBe(false);
      } finally {
        rmSync(dir2, { recursive: true, force: true });
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("R1 P1 #3: isolates public/private HTTP, MCP tool, and command errors from declared env secrets and internal stderr", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agentx-oop-err-"));
    try {
      const secretVal = "dummy-1234567";
      const stderrMarker = "sample-internal-only";
      writeFileSync(
        join(dir, "err_probe.py"),
        `import json, os, sys, time
def send(m):
    print(json.dumps({"jsonrpc": "2.0", **m}), flush=True)
for line in sys.stdin:
    m = json.loads(line)
    meth = m.get("method")
    p = m.get("params") or {}
    if meth == "plugin/initialize":
        send({
            "id": m["id"],
            "result": {
                "protocolVersion": "2.0",
                "commands": [{"name": "errcmd", "description": "err cmd"}],
                "mcpTools": [{"name": "err_tool", "description": "err tool", "inputJsonSchema": {"type": "object"}}],
                "httpRoutes": [
                    {"method": "GET", "path": "/pub", "public": True},
                    {"method": "GET", "path": "/priv", "public": False},
                ],
            },
        })
    elif meth == "http/handle":
        case = (p.get("query") or {}).get("case")
        if case == "error":
            send({"id": m["id"], "error": {"code": -32000, "message": "Config error: " + os.environ["TEST_VALUE"]}})
        elif case == "crash":
            print("diag " + "${stderrMarker}" + " " + os.environ["TEST_VALUE"], file=sys.stderr, flush=True)
            time.sleep(0.05)
            sys.exit(2)
    elif meth == "mcp/callTool":
        mode = (p.get("arguments") or {}).get("mode")
        if mode == "error":
            send({"id": m["id"], "error": {"code": -32000, "message": "Tool fail " + os.environ["TEST_VALUE"] + " https://u:p@example.com"}})
        elif mode == "crash":
            print("tool stderr ${stderrMarker}", file=sys.stderr, flush=True)
            time.sleep(0.05)
            sys.exit(2)
    elif meth == "command/execute":
        raw = ((p.get("context") or {}).get("rawArgs") or "").strip()
        if raw == "error":
            send({"id": m["id"], "error": {"code": -32000, "message": "Cmd fail " + os.environ["TEST_VALUE"]}})
        elif raw == "crash":
            print("cmd stderr ${stderrMarker}", file=sys.stderr, flush=True)
            time.sleep(0.05)
            sys.exit(2)
    elif meth == "plugin/drain":
        send({"id": m["id"], "result": {}})
    elif meth == "plugin/shutdown":
        break
`,
      );

      const makePlugin = () =>
        createOutOfProcessPlugin(
          {
            id: "err-probe",
            name: "Err Probe",
            version: "1.0.0",
            engineVersion: "^2.0.0",
            mode: "out-of-process",
            process: {
              command: "python3",
              args: ["-u", "err_probe.py"],
              env: { TEST_VALUE: secretVal },
              requestTimeoutMs: 2_000,
              gracefulKillTimeoutMs: 200,
            },
            inject: {
              required: ["commands", "mcp", "httpRouterRegistry"],
              optional: ["auth"],
            },
            provides: [],
            permissions: ["mcp:register", "http:routes", "http:public_webhook"],
          },
          { pluginDir: dir },
        );

      // 1. RPC errors across public HTTP, private HTTP, MCP tool, and Slash command
      const host = createMemoryHostEngine();
      host.engine.register(makePlugin());
      expect((await host.engine.startAll()).failed).toEqual([]);
      try {
        const pubErr = await host.dispatcher.fetch(
          new Request("http://local/api/plugins/err-probe/pub?case=error"),
        );
        expect(pubErr.status).toBe(502);
        const pubBody = await pubErr.text();
        expect(pubBody).toContain("Out-of-process plugin request failed");
        expect(pubBody).not.toContain(secretVal);
        expect(pubBody).not.toContain("Config error");

        const privErr = await host.dispatcher.fetch(
          new Request("http://local/api/plugins/err-probe/priv?case=error", {
            headers: { Authorization: "Bearer valid-token" },
          }),
        );
        expect(privErr.status).toBe(502);
        const privBody = await privErr.text();
        expect(privBody).toContain("Out-of-process plugin request failed");
        expect(privBody).not.toContain(secretVal);

        let toolErrMsg = "";
        try {
          await host.mcp.get("err_tool")?.execute({ mode: "error" });
        } catch (err) {
          toolErrMsg = err instanceof Error ? err.message : String(err);
        }
        expect(toolErrMsg).toContain("[REDACTED]");
        expect(toolErrMsg).not.toContain(secretVal);
        expect(toolErrMsg).not.toContain("u:p@");

        let cmdErrMsg = "";
        try {
          await host.commands.get("errcmd")?.execute({
            orgId: "org_1",
            conversationType: "channel",
            conversationId: "ch_1",
            senderId: "usr_1",
            rawArgs: "error",
            targetHandles: [],
          });
        } catch (err) {
          cmdErrMsg = err instanceof Error ? err.message : String(err);
        }
        expect(cmdErrMsg).toContain("[REDACTED]");
        expect(cmdErrMsg).not.toContain(secretVal);

        // 2. Crash stderr never leaks into HTTP response
        const pubCrash = await host.dispatcher.fetch(
          new Request("http://local/api/plugins/err-probe/pub?case=crash"),
        );
        expect(pubCrash.status).toBe(502);
        const crashBody = await pubCrash.text();
        expect(crashBody).not.toContain(stderrMarker);
        expect(crashBody).not.toContain(secretVal);

        // 3. Reload & verify crash stderr never leaks into MCP tool or Slash command
        await host.engine.reloadPlugin("err-probe", makePlugin());
        let toolCrashMsg = "";
        try {
          await host.mcp.get("err_tool")?.execute({ mode: "crash" });
        } catch (err) {
          toolCrashMsg = err instanceof Error ? err.message : String(err);
        }
        expect(toolCrashMsg).toContain("exited unexpectedly");
        expect(toolCrashMsg).not.toContain(stderrMarker);

        await host.engine.reloadPlugin("err-probe", makePlugin());
        let cmdCrashMsg = "";
        try {
          await host.commands.get("errcmd")?.execute({
            orgId: "org_1",
            conversationType: "channel",
            conversationId: "ch_1",
            senderId: "usr_1",
            rawArgs: "crash",
            targetHandles: [],
          });
        } catch (err) {
          cmdCrashMsg = err instanceof Error ? err.message : String(err);
        }
        expect(cmdCrashMsg).toContain("exited unexpectedly");
        expect(cmdCrashMsg).not.toContain(stderrMarker);
      } finally {
        await host.engine.shutdownAll({ force: true });
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("R1 P2 #1, #4 & #5: subscribes to all protocol kernel events, waits for bidirectional in-flight host RPCs on drain, blocks post-shutdown KV writes, and enforces UTF-8 stdout/stderr byte caps", async () => {
    // 1. P2 #5: Strict UTF-8 byte caps for 4 MiB stdout lines across all chunk boundaries & 16 KiB stderr tail
    const enc = new TextEncoder();
    for (const splitMode of [0, 1, 2]) {
      const oversized = enc.encode(`{"v":"${"a".repeat(MAX_BRIDGE_LINE_BYTES - 7)}"}\n`);
      expect(oversized.byteLength - 1).toBe(MAX_BRIDGE_LINE_BYTES + 1);
      const received: string[] = [];
      await pumpBridgeStdout(
        new ReadableStream<Uint8Array>({
          start(c) {
            if (splitMode === 0) {
              c.enqueue(oversized);
            } else {
              const cut = MAX_BRIDGE_LINE_BYTES + splitMode - 1;
              c.enqueue(oversized.subarray(0, cut));
              c.enqueue(oversized.subarray(cut));
            }
            c.enqueue(enc.encode('{"ok":true}\n'));
            c.close();
          },
        }),
        (line) => received.push(line),
      );
      expect(received).toEqual(['{"ok":true}']);
    }

    // Exact MAX_BRIDGE_LINE_BYTES frame is accepted
    const exactLine = `{"v":"${"b".repeat(MAX_BRIDGE_LINE_BYTES - 8)}"}`;
    expect(Buffer.byteLength(exactLine, "utf8")).toBe(MAX_BRIDGE_LINE_BYTES);
    const exactOut: number[] = [];
    await pumpBridgeStdout(
      new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(enc.encode(`${exactLine}\n`));
          c.close();
        },
      }),
      (l) => exactOut.push(Buffer.byteLength(l, "utf8")),
    );
    expect(exactOut).toEqual([MAX_BRIDGE_LINE_BYTES]);

    // Multibyte UTF-8 stderr tail strictly <= MAX_BRIDGE_STDERR_BYTES without splitting UTF-8 chars
    const cjkTail = appendBoundedStderr("", "测".repeat(20_000));
    expect(Buffer.byteLength(cjkTail, "utf8")).toBeLessThanOrEqual(MAX_BRIDGE_STDERR_BYTES);
    expect(cjkTail).not.toContain("\uFFFD");

    // 2. P2 #1: All official KernelEventMapSchema events + custom events arrive in Python
    const dir = mkdtempSync(join(tmpdir(), "agentx-oop-p2-"));
    try {
      const allKernelEvents = Object.keys(KernelEventMapSchema);
      writeFileSync(
        join(dir, "events_probe.py"),
        `import json, sys
def send(m):
    print(json.dumps({"jsonrpc": "2.0", **m}), flush=True)
for line in sys.stdin:
    m = json.loads(line)
    meth = m.get("method")
    p = m.get("params") or {}
    if meth == "plugin/initialize":
        send({"id": m["id"], "result": {"protocolVersion": "2.0", "events": ${JSON.stringify([...allKernelEvents, "probe.custom"])}}})
    elif meth == "event/notify":
        with open("seen.log", "a") as f:
            f.write(str(p.get("name")) + "\\n")
    elif meth == "plugin/drain":
        send({"id": m["id"], "result": {}})
    elif meth == "plugin/shutdown":
        break
`,
      );
      const hostEv = createMemoryHostEngine();
      hostEv.engine.register(
        createOutOfProcessPlugin(
          {
            id: "ev-probe",
            name: "Events Probe",
            version: "1.0.0",
            engineVersion: "^2.0.0",
            mode: "out-of-process",
            process: { command: "python3", args: ["-u", "events_probe.py"] },
            inject: { required: [], optional: [] },
            provides: [],
            permissions: ["events:subscribe"],
          },
          { pluginDir: dir },
        ),
      );
      expect((await hostEv.engine.startAll()).failed).toEqual([]);
      try {
        for (const evtName of allKernelEvents) {
          await hostEv.engine.events.emit(evtName, { test: true });
        }
        await hostEv.engine.events.emit("custom:probe.custom", { ok: true });
        await Bun.sleep(120);
        const seen = new Set(readFileSync(join(dir, "seen.log"), "utf8").trim().split("\n"));
        for (const evtName of allKernelEvents) {
          expect(seen.has(evtName)).toBe(true);
        }
        expect(seen.has("probe.custom")).toBe(true);
      } finally {
        await hostEv.engine.shutdownAll({ force: true });
      }

      // 3. P2 #4: Bidirectional drain waits for child-initiated host/events.emit AND rejects post-shutdown KV write
      writeFileSync(
        join(dir, "drain_probe.py"),
        `import json, sys
def send(m):
    print(json.dumps({"jsonrpc": "2.0", **m}), flush=True)
for line in sys.stdin:
    m = json.loads(line)
    meth = m.get("method")
    if meth == "plugin/initialize":
        send({"id": m["id"], "result": {"protocolVersion": "2.0"}})
        send({"id": "ev1", "method": "host/events.emit", "params": {"name": "slow_cb", "payload": "wait"}})
    elif meth == "plugin/drain":
        send({"id": m["id"], "result": {}})
    elif meth == "plugin/shutdown":
        send({"id": "late_kv", "method": "host/storage.kv.set", "params": {"scopeKey": "s", "key": "after_shutdown", "value": True}})
        break
`,
      );
      const hostDrain = createMemoryHostEngine();
      hostDrain.engine.register(
        createOutOfProcessPlugin(
          {
            id: "drain-probe",
            name: "Drain Probe",
            version: "1.0.0",
            engineVersion: "^2.0.0",
            mode: "out-of-process",
            process: { command: "python3", args: ["-u", "drain_probe.py"] },
            inject: { required: ["storage"], optional: [] },
            provides: [],
            permissions: ["events:emit", "storage:kv"],
          },
          { pluginDir: dir },
        ),
      );
      let entered = false;
      let finished = false;
      const disposeSub = hostDrain.engine.events.subscribe("custom:slow_cb", "test", async () => {
        entered = true;
        await Bun.sleep(250);
        finished = true;
      });
      try {
        expect((await hostDrain.engine.startAll()).failed).toEqual([]);
        for (let i = 0; i < 60 && !entered; i++) await Bun.sleep(10);
        expect(entered).toBe(true);
        expect(finished).toBe(false);

        await hostDrain.engine.stopPlugin("drain-probe", { drainTimeoutMs: 1_500 });
        expect(finished).toBe(true);
        expect(hostDrain.engine.getSnapshot("drain-probe").state).toBe("stopped");
        // Late host/storage.kv.set sent upon plugin/shutdown must be rejected
        expect(hostDrain.storage.getKv("drain-probe", "s", "after_shutdown")).toBeUndefined();

        // Force stop does not hang on slow child->host RPC
        entered = false;
        finished = false;
        await hostDrain.engine.startPlugin("drain-probe");
        for (let i = 0; i < 60 && !entered; i++) await Bun.sleep(10);
        const tForce = Date.now();
        await hostDrain.engine.stopPlugin("drain-probe", { force: true, drainTimeoutMs: 1_500 });
        expect(Date.now() - tForce).toBeLessThan(200);
        await Bun.sleep(280);
      } finally {
        disposeSub();
        await hostDrain.engine.shutdownAll({ force: true });
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("R2 P1 #1 & #2: delivers >64 burst cancellations reliably with zero side-effects, enforces strict global outbound budgets, and never drops executed host RPC responses", async () => {
    // 1. Strict global BridgeOutboundQueue budgets across responses & controls
    const q = new BridgeOutboundQueue();
    const big3MiB = `${JSON.stringify({ jsonrpc: "2.0", id: 1, result: "x".repeat(3 * 1024 * 1024) })}\n`;
    expect(q.enqueueResponse(big3MiB)).not.toBeNull();
    expect(q.enqueueResponse(big3MiB)).toBeNull(); // 6 MiB > 4 MiB global cap
    expect(q.count).toBe(1);
    q.clear();

    for (let i = 0; i < 321; i++) {
      q.enqueueResponse(`${JSON.stringify({ jsonrpc: "2.0", id: i, result: "x" })}\n`);
    }
    expect(q.count).toBe(256);
    for (let i = 0; i < 65; i++) {
      q.enqueueControl(
        `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: i } })}\n`,
      );
    }
    expect(q.count).toBe(256);
    q.clear();
    for (let i = 0; i < 512; i++) {
      q.enqueueControl(
        `${JSON.stringify({ jsonrpc: "2.0", method: "plugin/shutdown", params: { reason: "bye" } })}\n`,
        true,
      );
    }
    expect(q.count).toBe(1);
    q.clear();

    // 2. P1 #1: Burst cancellations (63, 64, 65, 96, 128 via AbortController + 96 via cancelAllPending)
    const cancelChild = `
import json, pathlib, sys, threading
live = set()
def finish():
    ids = sorted(live)
    if ids:
        pathlib.Path("committed").write_text(json.dumps(ids))
    pathlib.Path("finished").touch()
for line in sys.stdin:
    m = json.loads(line)
    meth = m.get("method")
    if meth == "plugin/shutdown":
        break
    if meth == "work":
        live.add(m["id"])
        if len(live) == m["params"]["n"]:
            pathlib.Path("all").touch()
            threading.Timer(0.2, finish).start()
    elif meth == "notifications/cancelled":
        live.discard(m["params"]["requestId"])
`;
    for (const { n, useCancelAll } of [
      { n: 63, useCancelAll: false },
      { n: 64, useCancelAll: false },
      { n: 65, useCancelAll: false },
      { n: 96, useCancelAll: false },
      { n: 128, useCancelAll: false },
      { n: 96, useCancelAll: true },
    ]) {
      const dir = mkdtempSync(join(tmpdir(), `agentx-oop-cancel-${n}-`));
      const t = new OutOfProcessTransport({
        pluginId: "cancel-probe",
        cmd: ["python3", "-u", "-c", cancelChild],
        cwd: dir,
        env: buildBridgeChildEnv(undefined, process.env),
        gracefulKillTimeoutMs: 150,
        onIncomingRequest: () => null,
      });
      t.start();
      try {
        const ctl = new AbortController();
        const jobs = Array.from({ length: n }, () =>
          t
            .request("work", { n }, useCancelAll ? undefined : { signal: ctl.signal })
            .catch((e: Error) => e.message),
        );
        for (let i = 0; i < 200 && !existsSync(join(dir, "all")); i++) await Bun.sleep(5);
        expect(existsSync(join(dir, "all"))).toBe(true);
        if (useCancelAll) t.cancelAllPending("bulk stop");
        else ctl.abort();
        expect(t.outboundQueuedCount).toBeLessThanOrEqual(64);
        const results = await Promise.all(jobs);
        expect(results.length).toBe(n);
        for (let i = 0; i < 200 && !existsSync(join(dir, "finished")); i++) await Bun.sleep(5);
        expect(existsSync(join(dir, "finished"))).toBe(true);
        expect(existsSync(join(dir, "committed"))).toBe(false);
      } finally {
        await t.shutdown("done");
        rmSync(dir, { recursive: true, force: true });
      }
    }

    // 3. P1 #2: 330 child->host KV increments while child pauses stdin must backpressure cleanly
    // and deliver EVERY response with zero missing IDs once child resumes reading
    const respDir = mkdtempSync(join(tmpdir(), "agentx-oop-resp-"));
    try {
      const n = 330;
      writeFileSync(
        join(respDir, "resp_probe.py"),
        `import json, pathlib, sys, time
def send(**m):
    print(json.dumps({"jsonrpc": "2.0", **m}), flush=True)
got = []
err = []
for line in sys.stdin:
    m = json.loads(line)
    meth = m.get("method")
    if meth == "plugin/initialize":
        send(id=m["id"], result={"protocolVersion": "2.0", "events": ["probe.block", "probe.finish"]})
    elif meth == "event/notify" and m["params"]["name"] == "probe.block":
        if m["params"]["payload"] == "start":
            time.sleep(0.03)
            for i in range(${n}):
                send(id=i, method="host/storage.kv.increment", params={"key": "count"})
                time.sleep(0.001)
            pathlib.Path("sent").touch()
            time.sleep(0.08)
    elif meth == "event/notify" and m["params"]["name"] == "probe.finish":
        missing = sorted(set(range(${n})) - set(got) - set(err))
        pathlib.Path("got").write_text(json.dumps({"got": len(got), "err": len(err), "missing": missing}))
    elif not meth and isinstance(m.get("id"), int):
        (got if "result" in m else err).append(m["id"])
    elif meth == "plugin/drain":
        send(id=m["id"], result={})
    elif meth == "plugin/shutdown":
        break
`,
      );
      const host = createMemoryHostEngine();
      host.engine.register(
        createOutOfProcessPlugin(
          {
            id: "resp-probe",
            name: "Resp Probe",
            version: "1.0.0",
            engineVersion: "^2.0.0",
            mode: "out-of-process",
            process: { command: "python3", args: ["-u", "resp_probe.py"] },
            inject: { required: ["storage"], optional: [] },
            provides: [],
            permissions: ["events:subscribe", "storage:kv"],
          },
          { pluginDir: respDir },
        ),
      );
      expect((await host.engine.startAll()).failed).toEqual([]);
      try {
        await host.engine.events.emit("custom:probe.block", "start");
        await host.engine.events.emit("custom:probe.block", "x".repeat(1024 * 1024));
        for (let i = 0; i < 400 && !existsSync(join(respDir, "sent")); i++) await Bun.sleep(5);
        expect(existsSync(join(respDir, "sent"))).toBe(true);
        // While paused, backpressure caps concurrent executed calls at <= 32
        const persistedWhilePaused = Number(
          host.storage.getKv("resp-probe", "global", "count") ?? 0,
        );
        expect(persistedWhilePaused).toBeLessThanOrEqual(32);

        await Bun.sleep(250);
        await host.engine.events.emit("custom:probe.finish", {});
        for (let i = 0; i < 400 && !existsSync(join(respDir, "got")); i++) await Bun.sleep(5);
        const summary = JSON.parse(readFileSync(join(respDir, "got"), "utf8")) as {
          got: number;
          err: number;
          missing: number[];
        };
        expect(summary).toEqual({ got: n, err: 0, missing: [] });
        expect(host.storage.getKv("resp-probe", "global", "count")).toBe(n);
      } finally {
        await host.engine.shutdownAll({ force: true });
      }
    } finally {
      rmSync(respDir, { recursive: true, force: true });
    }
  }, 20_000);

  test("R2 P2 #1: host/log recursively redacts secrets and bounds depth/keys/size across both notification and RPC request paths", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agentx-oop-log-redact-"));
    try {
      const secretVal = "dummy-1234567";
      writeFileSync(
        join(dir, "log_probe.py"),
        `import json, os, sys
def send(**m):
    print(json.dumps({"jsonrpc": "2.0", **m}), flush=True)
for line in sys.stdin:
    m = json.loads(line)
    meth = m.get("method")
    if meth == "plugin/initialize":
        send(id=m["id"], result={"protocolVersion": "2.0"})
        secret = os.environ["TEST_VALUE"]
        deep = {"leaf": secret}
        for i in range(9):
            deep = {"lvl": i, "child": deep}
        huge = {f"k{i}": ("x" * 3000) + secret for i in range(40)}
        meta = {
            "config": {"value": secret},
            "items": [f"prefix {secret}", {"nested": "Bearer topsecret123"}],
            "authorization": "raw-auth-header",
            "password": "my-password",
            "safe": 42,
            "deep": deep,
            "huge": huge,
        }
        send(method="host/log", params={"level": "warn", "message": f"notify {secret}", "meta": meta})
        send(id="log-rpc-1", method="host/log", params={"level": "warn", "message": f"rpc {secret}", "meta": meta})
    elif meth == "plugin/drain":
        send(id=m["id"], result={})
    elif meth == "plugin/shutdown":
        break
`,
      );
      const captured: Array<{ level: string; msg: string; meta?: Record<string, unknown> }> = [];
      const logger: Logger = {
        debug: () => {},
        info: (msg, meta) => captured.push({ level: "info", msg, meta }),
        warn: (msg, meta) => captured.push({ level: "warn", msg, meta }),
        error: (msg, meta) => captured.push({ level: "error", msg, meta }),
      };
      const host = createMemoryHostEngine(logger);
      host.engine.register(
        createOutOfProcessPlugin(
          {
            id: "log-probe",
            name: "Log Probe",
            version: "1.0.0",
            engineVersion: "^2.0.0",
            mode: "out-of-process",
            process: {
              command: "python3",
              args: ["-u", "log_probe.py"],
              env: { TEST_VALUE: secretVal },
            },
            inject: { required: [], optional: [] },
            provides: [],
            permissions: [],
          },
          { pluginDir: dir },
        ),
      );
      expect((await host.engine.startAll()).failed).toEqual([]);
      try {
        for (let i = 0; i < 100 && captured.filter((c) => c.level === "warn").length < 2; i++) {
          await Bun.sleep(10);
        }
        const warns = captured.filter((c) => c.level === "warn");
        expect(warns.length).toBeGreaterThanOrEqual(2);
        const notifyLog = warns.find((w) => w.msg.startsWith("notify "));
        const rpcLog = warns.find((w) => w.msg.startsWith("rpc "));
        expect(notifyLog).toBeDefined();
        expect(rpcLog).toBeDefined();

        for (const entry of [notifyLog, rpcLog]) {
          expect(entry?.msg).toContain("[REDACTED]");
          expect(entry?.msg).not.toContain(secretVal);
          const serialized = JSON.stringify(entry?.meta ?? {});
          expect(serialized).not.toContain(secretVal);
          expect(serialized).not.toContain("topsecret123");
          expect(serialized).not.toContain("raw-auth-header");
          expect(serialized).not.toContain("my-password");
          const { pluginId: _ignoredPluginId, ...metaWithoutHostEnvelope } = entry?.meta ?? {};
          expect(
            Buffer.byteLength(JSON.stringify(metaWithoutHostEnvelope), "utf8"),
          ).toBeLessThanOrEqual(16_384);

          const meta = entry?.meta as {
            config?: { value?: string };
            items?: [string, { nested?: string }];
            authorization?: string;
            password?: string;
            safe?: number;
          };
          expect(meta.config?.value).toBe("[REDACTED]");
          expect(meta.items?.[0]).toBe("prefix [REDACTED]");
          expect(meta.items?.[1]?.nested).toBe("Bearer [REDACTED]");
          expect(meta.authorization).toBe("[REDACTED]");
          expect(meta.password).toBe("[REDACTED]");
          expect(meta.safe).toBe(42);
        }
      } finally {
        await host.engine.shutdownAll({ force: true });
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }

    // R3 P2 #2: exact serialized 16 KiB meta & 2 KiB string UTF-8 budgets across plain, escaped (\n), and 50x50x50 null arrays
    const nulls = Array.from({ length: 50 }, () =>
      Array.from({ length: 50 }, () => Array(50).fill(null)),
    );
    const stressCases: Record<string, unknown> = {
      plain: Array(10).fill("x".repeat(3000)),
      escaped: Array(10).fill("\n".repeat(3000)),
      nulls,
    };
    for (const [name, values] of Object.entries(stressCases)) {
      for (const path of ["notify", "rpc"] as const) {
        let loggedMeta: Record<string, unknown> | undefined;
        const fakeCtx = {
          logger: {
            debug: () => {},
            info: (_msg: string, m?: Record<string, unknown>) => {
              loggedMeta = m;
            },
            warn: () => {},
            error: () => {},
          },
        } as unknown as Parameters<typeof handleHostLogNotification>[0];
        const params = {
          level: "info",
          message: `${path} ${name}`,
          meta: { field: "demo-12345", password: "dummy", values },
        };
        if (path === "notify") {
          handleHostLogNotification(fakeCtx, params, ["demo-12345"]);
        } else {
          await dispatchHostRpcCall(fakeCtx, "host/log", params, ["demo-12345"]);
        }
        expect(loggedMeta).toBeDefined();
        const jsonBytes = Buffer.byteLength(JSON.stringify(loggedMeta), "utf8");
        expect(jsonBytes).toBeLessThanOrEqual(16_384);
        expect(loggedMeta?.field).toBe("[REDACTED]");
        expect(loggedMeta?.password).toBe("[REDACTED]");
        const vals = loggedMeta?.values as unknown[] | undefined;
        if (Array.isArray(vals) && typeof vals[0] === "string") {
          expect(Buffer.byteLength(vals[0], "utf8")).toBeLessThanOrEqual(2_048);
        }
      }
    }

    // R4 P1 #1: emoji / surrogate-pair / mixed Unicode truncation must terminate promptly in an isolated subprocess
    const emojiDriver = `
import { dispatchHostRpcCall, handleHostLogNotification } from ${JSON.stringify(resolve(import.meta.dir, "../src/bridge/host-api.ts"))};
const cases = [
  { name: "emoji", values: Array(10).fill("😀".repeat(800)) },
  { name: "mixed", values: Array(10).fill("中😀\\n\\"a".repeat(500)) },
];
for (const c of cases) {
  for (const path of ["notify", "rpc"]) {
    let logged;
    const ctx = { logger: { debug() {}, info(_m, meta) { logged = meta; }, warn() {}, error() {} } };
    const args = { level: "info", message: path + " " + c.name, meta: { values: c.values } };
    if (path === "notify") handleHostLogNotification(ctx, args, []);
    else await dispatchHostRpcCall(ctx, "host/log", args, []);
    const totalBytes = Buffer.byteLength(JSON.stringify(logged), "utf8");
    const firstStrBytes = typeof logged.values[0] === "string" ? Buffer.byteLength(logged.values[0], "utf8") : 0;
    if (totalBytes > 16384 || firstStrBytes > 2048) {
      throw new Error("Budget exceeded: " + totalBytes + " / " + firstStrBytes);
    }
  }
}
console.log("EMOJI_OK");
`;
    const emojiProc = Bun.spawn([process.execPath, "-e", emojiDriver], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const emojiTimedOut = await Promise.race([
      emojiProc.exited.then(() => false),
      Bun.sleep(3_000).then(() => {
        try {
          emojiProc.kill("SIGKILL");
        } catch {}
        return true;
      }),
    ]);
    expect(emojiTimedOut).toBe(false);
    expect(await emojiProc.exited).toBe(0);
    expect((await new Response(emojiProc.stdout).text()).trim()).toBe("EMOJI_OK");
  });

  test("R3 P1 #1, #2 & #3: flushes deferred cancels on queue release & shutdown, faults on broken stdin pipe, and resolves duplex >32 host calls without deadlock", async () => {
    // 1. P1 #1A: cancelling a queued ~4MiB request frees byte budget and flushes deferred cancel for sent request
    const cancelDir = mkdtempSync(join(tmpdir(), "agentx-oop-r3-cancel-"));
    try {
      const cancelPy = `import sys, json, pathlib, threading
live = set()
def finish():
    ids = sorted(live)
    if ids:
        pathlib.Path("committed").write_text(json.dumps(ids))
    pathlib.Path("finished").touch()
for s in sys.stdin:
    m = json.loads(s)
    name = m.get("method")
    if name == "plugin/shutdown":
        break
    if name == "work":
        live.add(m["id"])
        if len(live) == m["params"]["n"]:
            pathlib.Path("all").touch()
            threading.Timer(0.25, finish).start()
    elif name == "notifications/cancelled":
        live.discard(m["params"]["requestId"])
`;
      for (const gap of [128, 64, 16]) {
        const subDir = mkdtempSync(join(cancelDir, `gap-${gap}-`));
        const t = new OutOfProcessTransport({
          pluginId: "cancel-gap",
          cmd: ["python3", "-u", "-c", cancelPy],
          cwd: subDir,
          env: buildBridgeChildEnv(),
          gracefulKillTimeoutMs: 100,
          onIncomingRequest: async () => null,
        });
        t.start();
        try {
          const ac = new AbortController();
          const sentJob = t
            .request("work", { n: 1 }, { signal: ac.signal })
            .catch((e) => e.message);
          for (let i = 0; i < 200 && !existsSync(join(subDir, "all")); i++) await Bun.sleep(5);
          expect(existsSync(join(subDir, "all"))).toBe(true);
          const overhead = Buffer.byteLength(
            `${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "queued", params: { body: "" } })}\n`,
            "utf8",
          );
          const queuedJob = t
            .request(
              "queued",
              { body: "x".repeat(4 * 1024 * 1024 - gap - overhead) },
              { signal: ac.signal },
            )
            .catch((e) => e.message);
          ac.abort();
          expect(await sentJob).toBe("Request cancelled");
          expect(await queuedJob).toBe("Request cancelled");
          for (let i = 0; i < 200 && !existsSync(join(subDir, "finished")); i++) await Bun.sleep(5);
          expect(existsSync(join(subDir, "finished"))).toBe(true);
          const committed = existsSync(join(subDir, "committed"))
            ? (JSON.parse(readFileSync(join(subDir, "committed"), "utf8")) as number[])
            : [];
          expect(committed).toEqual([]);
        } finally {
          await t.shutdown();
        }
      }

      // 2. P1 #1B: shutdown() flushes all >64 deferred cancel notifications before plugin/shutdown
      const stopPy = `import sys, json, pathlib
live = set()
for s in sys.stdin:
    m = json.loads(s)
    name = m.get("method")
    if name == "plugin/shutdown":
        break
    if name == "work":
        live.add(m["id"])
        if len(live) == m["params"]["n"]:
            pathlib.Path("all").touch()
    elif name == "notifications/cancelled":
        live.discard(m["params"]["requestId"])
if live:
    pathlib.Path("committed").write_text(json.dumps(sorted(live)))
pathlib.Path("finished").touch()
`;
      for (const n of [65, 128]) {
        const subDir = mkdtempSync(join(cancelDir, `stop-${n}-`));
        const t = new OutOfProcessTransport({
          pluginId: "stop-cancel",
          cmd: ["python3", "-u", "-c", stopPy],
          cwd: subDir,
          env: buildBridgeChildEnv(),
          gracefulKillTimeoutMs: 150,
          onIncomingRequest: async () => null,
        });
        t.start();
        try {
          const jobs = Array.from({ length: n }, () =>
            t.request("work", { n }).catch((e) => e.message),
          );
          for (let i = 0; i < 200 && !existsSync(join(subDir, "all")); i++) await Bun.sleep(5);
          expect(existsSync(join(subDir, "all"))).toBe(true);
          await t.shutdown();
          const results = await Promise.all(jobs);
          expect(results.every((m) => m === "Plugin stopped")).toBe(true);
          for (let i = 0; i < 200 && !existsSync(join(subDir, "finished")); i++) await Bun.sleep(5);
          const committed = existsSync(join(subDir, "committed"))
            ? (JSON.parse(readFileSync(join(subDir, "committed"), "utf8")) as number[])
            : [];
          expect(committed).toEqual([]);
        } finally {
          await t.shutdown();
        }
      }
    } finally {
      rmSync(cancelDir, { recursive: true, force: true });
    }

    // 3. P1 #2: child closing stdin (EPIPE) faults plugin immediately and blocks subsequent KV writes
    const pipeDir = mkdtempSync(join(tmpdir(), "agentx-oop-r3-epipe-"));
    try {
      const epipePy = `import json, os, sys, time
def send(**m):
    print(json.dumps({"jsonrpc": "2.0", **m}), flush=True)
for line in sys.stdin:
    m = json.loads(line)
    name = m.get("method")
    if name == "plugin/initialize":
        send(id=m["id"], result={"protocolVersion": "2.0", "events": ["go"]})
    elif name == "event/notify":
        os.close(0)
        for i in range(3):
            send(id=i, method="host/storage.kv.increment", params={"key": "count"})
            time.sleep(0.12)
        time.sleep(2)
        break
    elif name == "plugin/drain":
        send(id=m["id"], result={})
    elif name == "plugin/shutdown":
        break
`;
      const host = createMemoryHostEngine();
      host.engine.register(
        createOutOfProcessPlugin(
          {
            id: "epipe-probe",
            name: "Epipe Probe",
            version: "1.0.0",
            engineVersion: "^2.0.0",
            mode: "out-of-process",
            process: {
              command: "python3",
              args: ["-u", "-c", epipePy],
              requestTimeoutMs: 300,
              gracefulKillTimeoutMs: 100,
            },
            inject: { required: ["storage"], optional: [] },
            provides: [],
            permissions: ["events:subscribe", "storage:kv"],
          },
          { pluginDir: pipeDir },
        ),
      );
      expect((await host.engine.startAll()).failed).toEqual([]);
      try {
        await host.engine.events.emit("custom:go", {});
        await Bun.sleep(600);
        expect(host.engine.getSnapshot("epipe-probe").state).toBe("failed");
        expect(
          Number(host.storage.getKv("epipe-probe", "global", "count") ?? 0),
        ).toBeLessThanOrEqual(1);
      } finally {
        await host.engine.shutdownAll({ force: true });
      }
    } finally {
      rmSync(pipeDir, { recursive: true, force: true });
    }

    // 4. P1 #3: duplex 33 & 64 host/events.emit calling back into plugin MCP tool completes with zero timeouts
    const duplexDir = mkdtempSync(join(tmpdir(), "agentx-oop-r3-duplex-"));
    try {
      for (const n of [33, 64]) {
        const subDir = mkdtempSync(join(duplexDir, `n-${n}-`));
        const duplexPy = `import json, sys
def send(**m):
    print(json.dumps({"jsonrpc": "2.0", **m}), flush=True)
for line in sys.stdin:
    m = json.loads(line)
    name = m.get("method")
    if name == "plugin/initialize":
        send(id=m["id"], result={"protocolVersion": "2.0", "events": ["go"], "mcpTools": [{"name": "echo", "description": "echo", "inputJsonSchema": {}}]})
    elif name == "event/notify":
        for i in range(${n}):
            send(id=f"call{i}", method="host/events.emit", params={"name": "work", "payload": i})
    elif name == "mcp/callTool":
        send(id=m["id"], result="ok")
    elif name == "plugin/drain":
        send(id=m["id"], result={})
    elif name == "plugin/shutdown":
        break
`;
        const host = createMemoryHostEngine();
        host.engine.register(
          createOutOfProcessPlugin(
            {
              id: "duplex-probe",
              name: "Duplex Probe",
              version: "1.0.0",
              engineVersion: "^2.0.0",
              mode: "out-of-process",
              process: {
                command: "python3",
                args: ["-u", "-c", duplexPy],
                requestTimeoutMs: 500,
                gracefulKillTimeoutMs: 100,
              },
              inject: { required: ["mcp"], optional: [] },
              provides: [],
              permissions: ["events:emit", "events:subscribe", "mcp:register"],
            },
            { pluginDir: subDir },
          ),
        );
        let ok = 0;
        let timeouts = 0;
        const off = host.engine.events.subscribe("custom:work", "obs", async (payload) => {
          try {
            const res = await host.mcp.get("echo")?.execute({ i: payload });
            if (res === "ok") ok++;
          } catch (err) {
            if (err instanceof Error && err.message.includes("timed out")) timeouts++;
            else throw err;
          }
        });
        expect((await host.engine.startAll()).failed).toEqual([]);
        try {
          await host.engine.events.emit("custom:go", {});
          for (let i = 0; i < 200 && ok + timeouts < n; i++) await Bun.sleep(5);
          expect(timeouts).toBe(0);
          expect(ok).toBe(n);
        } finally {
          off();
          await host.engine.shutdownAll({ force: true });
        }
      }
    } finally {
      rmSync(duplexDir, { recursive: true, force: true });
    }
  }, 25_000);

  test("R4 P1 #2 & P2 #2: faults transport on unexpected stdout EOF (zero post-EOF tool execution) and delivers/bounds large-ID overload error responses without silent drops", async () => {
    // 1. R4 P1 #2: child closes stdout while continuing to read stdin -> must fault immediately, 0 tool executions
    const stdoutDir = mkdtempSync(join(tmpdir(), "agentx-oop-r4-stdout-"));
    try {
      const stdoutPy = `import json, os, pathlib, sys, time
def send(**m):
    print(json.dumps({"jsonrpc": "2.0", **m}), flush=True)
for line in sys.stdin:
    m = json.loads(line)
    name = m.get("method")
    if name == "plugin/initialize":
        send(id=m["id"], result={"protocolVersion": "2.0", "events": ["go"], "mcpTools": [{"name": "echo", "description": "echo", "inputJsonSchema": {}}]})
    elif name == "event/notify":
        os.close(1)
        pathlib.Path("ready").touch()
    elif name == "mcp/callTool":
        with open("sent", "a") as f:
            f.write(f"{time.time()}\\n")
    elif name == "plugin/shutdown":
        break
`;
      const host = createMemoryHostEngine();
      host.engine.register(
        createOutOfProcessPlugin(
          {
            id: "stdout-probe",
            name: "Stdout Probe",
            version: "1.0.0",
            engineVersion: "^2.0.0",
            mode: "out-of-process",
            process: {
              command: "python3",
              args: ["-u", "-c", stdoutPy],
              requestTimeoutMs: 500,
              gracefulKillTimeoutMs: 100,
            },
            inject: { required: ["mcp"], optional: [] },
            provides: [],
            permissions: ["events:subscribe", "mcp:register"],
          },
          { pluginDir: stdoutDir },
        ),
      );
      expect((await host.engine.startAll()).failed).toEqual([]);
      try {
        await host.engine.events.emit("custom:go", {});
        for (let i = 0; i < 100 && !existsSync(join(stdoutDir, "ready")); i++) await Bun.sleep(5);
        expect(existsSync(join(stdoutDir, "ready"))).toBe(true);
        await Bun.sleep(200);

        expect(host.engine.getSnapshot("stdout-probe").state).toBe("failed");
        expect(host.mcp.get("echo")).toBeUndefined();
        expect(existsSync(join(stdoutDir, "sent"))).toBe(false);
      } finally {
        await host.engine.shutdownAll({ force: true });
      }
    } finally {
      rmSync(stdoutDir, { recursive: true, force: true });
    }

    // 2. R4 P2 #2: two 2112 KiB-ID overload errors while paused must both be delivered (290/290), never silently dropped
    const overloadDir = mkdtempSync(join(tmpdir(), "agentx-oop-r4-overload-"));
    try {
      const overloadPy = `import json, sys, time
def send(**msg):
    print(json.dumps({"jsonrpc": "2.0", **msg}), flush=True)
probe = json.loads(sys.stdin.readline())
for i in range(288):
    send(id=i, method="work")
for tag in ["A", "B"]:
    send(id=tag * (2112 * 1024), method="work")
send(id=probe["id"], result=True)
time.sleep(0.08)
for s in sys.stdin:
    m = json.loads(s)
    if m.get("method") == "plugin/shutdown":
        break
    if m.get("method") == "check":
        send(id=m["id"], result=True)
    if "result" in m or "error" in m:
        with open("replies", "a") as f:
            f.write(str(m["id"])[0] if "error" in m else "s")
`;
      let releaseGate!: () => void;
      const gate = new Promise<void>((resolve) => {
        releaseGate = resolve;
      });
      let executed = 0;
      const t = new OutOfProcessTransport({
        pluginId: "overload-probe",
        cmd: ["python3", "-u", "-c", overloadPy],
        cwd: overloadDir,
        env: buildBridgeChildEnv(),
        gracefulKillTimeoutMs: 100,
        defaultRequestTimeoutMs: 3_000,
        onIncomingRequest: async () => {
          executed++;
          await gate;
          return true;
        },
      });
      try {
        t.start();
        const probe = t.request("probe");
        t.notify("event/notify", { a: "a".repeat(1024 * 1024) });
        await probe;
        releaseGate();
        await t.waitForInFlight(AbortSignal.timeout(2_500));
        expect(await t.request("check")).toBe(true);
        const replies = readFileSync(join(overloadDir, "replies"), "utf8");
        expect(executed).toBe(288);
        expect(replies.length).toBe(290);
        expect(replies.replaceAll("s", "")).toBe("AB");
        expect(t.isAlive).toBe(true);
      } finally {
        releaseGate();
        await t.shutdown();
      }
    } finally {
      rmSync(overloadDir, { recursive: true, force: true });
    }
  }, 20_000);

  test("R5 P1 #1: synchronously freezes queued outbound tools and queued inbound Host RPCs on unexpected stdout EOF (zero post-EOF side-effects)", async () => {
    // 1. Outbound queued MCP tool must NEVER be written/executed even if child resumes reading stdin immediately after stdout EOF
    for (const closeStdout of [false, true]) {
      const dir = mkdtempSync(join(tmpdir(), "agentx-oop-r5-out-"));
      try {
        const py = `import json, os, pathlib, sys, time
def wait(key):
    for _ in range(1500):
        if pathlib.Path(key).exists():
            return
        time.sleep(0.001)
    raise RuntimeError("missing " + key)
def send(**m):
    print(json.dumps({"jsonrpc": "2.0", **m}), flush=True)
for line in sys.stdin:
    m = json.loads(line)
    name = m.get("method")
    if name == "plugin/initialize":
        send(id=m["id"], result={"protocolVersion": "2.0", "events": ["go"], "mcpTools": [{"name": "echo", "description": "echo", "inputJsonSchema": {}}]})
    elif name == "event/notify" and not m["params"]["payload"]:
        wait("queued")
        if ${closeStdout ? "True" : "False"}:
            os.close(1)
        pathlib.Path("ready").touch()
        wait("resume")
    elif name == "mcp/callTool":
        with open("sent", "a") as f:
            f.write(str(m["params"]["arguments"]["id"]) + "\\n")
        if not ${closeStdout ? "True" : "False"}:
            send(id=m["id"], result="ok")
    elif name == "plugin/drain" and not ${closeStdout ? "True" : "False"}:
        send(id=m["id"], result={})
    elif name == "plugin/shutdown":
        break
`;
        const host = createMemoryHostEngine();
        host.engine.register(
          createOutOfProcessPlugin(
            {
              id: "r5-out-probe",
              name: "R5 Outbound Probe",
              version: "1.0.0",
              engineVersion: "^2.0.0",
              mode: "out-of-process",
              process: { command: "python3", args: ["-u", "-c", py], requestTimeoutMs: 500 },
              inject: { required: ["mcp"], optional: [] },
              provides: [],
              permissions: ["events:subscribe", "mcp:register"],
            },
            { pluginDir: dir },
          ),
        );
        expect((await host.engine.startAll()).failed).toEqual([]);
        try {
          await host.engine.events.emit("custom:go", {});
          await host.engine.events.emit("custom:go", { data: "x".repeat(1024 * 1024) });
          await Bun.sleep(15);
          const tool = host.mcp.get("echo");
          if (!tool) throw new Error("expected echo tool to be registered");
          const firstJob = tool.execute({ id: "first" }).catch((e: Error) => e.message);
          await Bun.sleep(12);
          writeFileSync(join(dir, "queued"), "");
          for (let i = 0; i < 300 && !existsSync(join(dir, "ready")); i++) await Bun.sleep(1);
          expect(existsSync(join(dir, "ready"))).toBe(true);
          await Bun.sleep(3);
          if (closeStdout) {
            const secondErr = await tool.execute({ id: "second" }).catch((e: Error) => e.message);
            expect(secondErr).toContain("not running");
          }
          writeFileSync(join(dir, "resume"), "");
          const firstRes = await firstJob;
          await Bun.sleep(100);
          if (closeStdout) {
            expect(existsSync(join(dir, "sent"))).toBe(false);
            expect(String(firstRes)).toMatch(/transport failed|exited unexpectedly/i);
            expect(host.engine.getSnapshot("r5-out-probe").state).toBe("failed");
          } else {
            expect(firstRes).toBe("ok");
            expect(readFileSync(join(dir, "sent"), "utf8").trim()).toBe("first");
            expect(host.engine.getSnapshot("r5-out-probe").state).toBe("active");
          }
        } finally {
          await host.engine.shutdownAll({ force: true });
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }

    // 2. Queued inbound Host RPCs (32 kv increments behind 32 in-flight events) must NEVER execute when released 5ms after stdout EOF
    for (const closeStdout of [false, true]) {
      const dir = mkdtempSync(join(tmpdir(), "agentx-oop-r5-in-"));
      try {
        const py = `import json, os, pathlib, sys
def send(**m):
    print(json.dumps({"jsonrpc": "2.0", **m}), flush=True)
for line in sys.stdin:
    m = json.loads(line)
    name = m.get("method")
    if name == "plugin/initialize":
        send(id=m["id"], result={"protocolVersion": "2.0", "events": ["go"], "mcpTools": [{"name": "echo", "description": "echo", "inputJsonSchema": {}}]})
    elif name == "event/notify":
        for i in range(32):
            send(id=i, method="host/events.emit", params={"name": "wait", "payload": i})
        for i in range(32, 64):
            send(id=i, method="host/storage.kv.increment", params={"key": "count"})
        if ${closeStdout ? "True" : "False"}:
            os.close(1)
        pathlib.Path("ready").touch()
    elif name == "mcp/callTool":
        if not ${closeStdout ? "True" : "False"}:
            send(id=m["id"], result="ok")
    elif name == "plugin/drain" and not ${closeStdout ? "True" : "False"}:
        send(id=m["id"], result={})
    elif name == "plugin/shutdown":
        break
`;
        const host = createMemoryHostEngine();
        host.engine.register(
          createOutOfProcessPlugin(
            {
              id: "r5-in-probe",
              name: "R5 Inbound Probe",
              version: "1.0.0",
              engineVersion: "^2.0.0",
              mode: "out-of-process",
              process: { command: "python3", args: ["-u", "-c", py], requestTimeoutMs: 500 },
              inject: { required: ["mcp", "storage"], optional: [] },
              provides: [],
              permissions: ["storage:kv", "events:emit", "events:subscribe", "mcp:register"],
            },
            { pluginDir: dir },
          ),
        );
        let releaseGate!: () => void;
        const gate = new Promise<void>((resolve) => {
          releaseGate = resolve;
        });
        let waiting = 0;
        const off = host.engine.events.subscribe("custom:wait", "observer", async () => {
          waiting++;
          await gate;
        });
        try {
          expect((await host.engine.startAll()).failed).toEqual([]);
          await host.engine.events.emit("custom:go", {});
          for (let i = 0; i < 500 && (!existsSync(join(dir, "ready")) || waiting < 32); i++) {
            await Bun.sleep(1);
          }
          expect(waiting).toBe(32);
          await Bun.sleep(5);
          expect(host.storage.getKv("r5-in-probe", "global", "count") ?? 0).toBe(0);
          releaseGate();
          await Bun.sleep(120);
          const count = host.storage.getKv("r5-in-probe", "global", "count") ?? 0;
          if (closeStdout) {
            expect(count).toBe(0);
            expect(host.engine.getSnapshot("r5-in-probe").state).toBe("failed");
          } else {
            expect(count).toBe(32);
            expect(host.engine.getSnapshot("r5-in-probe").state).toBe("active");
          }
        } finally {
          releaseGate();
          off();
          await host.engine.shutdownAll({ force: true });
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  }, 20_000);

  test("R6 P1 #1: blocks remaining buffered stdout Host RPCs after child exit across 256/257/258/300 overflow boundaries", async () => {
    // 1. Direct OutOfProcessTransport: 32 blocking host calls + 258/300 queued KV calls + os._exit(7) -> 0 executions after exit
    for (const qty of [256, 257, 258, 300]) {
      const dir = mkdtempSync(join(tmpdir(), `agentx-oop-r6-late-${qty}-`));
      try {
        const py = `import json, os, sys, time
def send(i, m):
    print(json.dumps({"jsonrpc": "2.0", "id": i, "method": m, "params": {"i": i}}), flush=True)
for i in range(32):
    send(i, "host/events.emit")
for i in range(32, 32 + ${qty}):
    send(i, "host/storage.kv.increment")
time.sleep(0.08)
os._exit(7)
`;
        let releaseGate!: () => void;
        const gate = new Promise<void>((r) => {
          releaseGate = r;
        });
        let resolveExit!: (code: number | null) => void;
        const exitedPromise = new Promise<number | null>((r) => {
          resolveExit = r;
        });
        let postExitExecutions = 0;
        const t = new OutOfProcessTransport({
          pluginId: "r6-late",
          cmd: ["python3", "-u", "-c", py],
          cwd: dir,
          env: buildBridgeChildEnv(),
          gracefulKillTimeoutMs: 100,
          defaultRequestTimeoutMs: 500,
          onIncomingRequest: async (method) => {
            if (method === "host/events.emit") {
              await gate;
              return true;
            }
            postExitExecutions++;
            return true;
          },
          onUnexpectedExit: (code) => resolveExit(code),
        });
        try {
          t.start();
          const code = await Promise.race([exitedPromise, Bun.sleep(1_500).then(() => -1)]);
          expect(code).toBe(7);
          await Bun.sleep(15);
          releaseGate();
          await Bun.sleep(50);
          expect(postExitExecutions).toBe(0);
        } finally {
          releaseGate();
          await t.shutdown();
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }

    // 2. Host engine with delayed plugin.state_changed(active) listener: 300 buffered KV increments after os._exit(7) -> 0 persisted
    const dir = mkdtempSync(join(tmpdir(), "agentx-oop-r6-host-"));
    try {
      const py = `import json, os, pathlib, sys, time
def send(**m):
    print(json.dumps({"jsonrpc": "2.0", **m}), flush=True)
for line in sys.stdin:
    m = json.loads(line)
    name = m.get("method")
    if name == "plugin/initialize":
        send(id=m["id"], result={"protocolVersion": "2.0", "events": ["go"]})
    elif name == "event/notify":
        for i in range(32):
            send(id=i, method="host/events.emit", params={"name": "wait", "payload": i})
        for i in range(32, 332):
            send(id=i, method="host/storage.kv.increment", params={"key": "count"})
        time.sleep(0.05)
        pathlib.Path("ready").touch()
        os._exit(7)
    elif name == "plugin/shutdown":
        break
`;
      const host = createMemoryHostEngine();
      host.engine.register(
        createOutOfProcessPlugin(
          {
            id: "r6-kv-probe",
            name: "R6 KV Probe",
            version: "1.0.0",
            engineVersion: "^2.0.0",
            mode: "out-of-process",
            process: { command: "python3", args: ["-u", "-c", py], requestTimeoutMs: 500 },
            inject: { required: ["storage"], optional: [] },
            provides: [],
            permissions: ["storage:kv", "events:emit", "events:subscribe"],
          },
          { pluginDir: dir },
        ),
      );
      let releaseGate!: () => void;
      const gate = new Promise<void>((r) => {
        releaseGate = r;
      });
      let resolveActive!: () => void;
      const enteredActive = new Promise<void>((r) => {
        resolveActive = r;
      });
      let waiting = 0;
      const offWait = host.engine.events.subscribe("custom:wait", "observer", async () => {
        waiting++;
        await gate;
      });
      const offState = host.engine.events.subscribe(
        "plugin.state_changed",
        "observer",
        async (raw) => {
          const ev = raw as { pluginId?: string; state?: string };
          if (ev.pluginId === "r6-kv-probe" && ev.state === "active") {
            resolveActive();
            await Bun.sleep(200);
          }
        },
      );
      try {
        const started = host.engine.startAll();
        await enteredActive;
        await host.engine.events.emit("custom:go", {});
        for (let i = 0; i < 500 && (!existsSync(join(dir, "ready")) || waiting < 32); i++) {
          await Bun.sleep(1);
        }
        expect(waiting).toBe(32);
        await Bun.sleep(20);
        expect(host.storage.getKv("r6-kv-probe", "global", "count") ?? 0).toBe(0);
        releaseGate();
        await started;
        await Bun.sleep(70);
        expect(host.storage.getKv("r6-kv-probe", "global", "count") ?? 0).toBe(0);
        expect(host.engine.getSnapshot("r6-kv-probe").state).toBe("failed");
      } finally {
        releaseGate();
        offState();
        offWait();
        await host.engine.shutdownAll({ force: true });
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 20_000);
});
