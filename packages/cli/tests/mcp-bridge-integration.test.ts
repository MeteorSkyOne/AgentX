import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createKernel } from "@agentx/kernel";
import { createMcpBridgePlugin } from "@agentx/plugin-mcp-bridge";
import { MCP_BRIDGE_PLUGIN_ID } from "@agentx/plugin-mcp-bridge/schema";
import {
  createMcpBridgeClient,
  McpBridgeApiError,
  registerMcpBridgeWebPlugin,
} from "@agentx/plugin-mcp-bridge/web";
import { IdPrefix, newId, type PluginDefinition } from "@agentx/plugin-sdk";
import { useSlotStore } from "@agentx/web-core";
import { assembleAgentX, runCli } from "../src/cli.ts";

async function addOrgUser(
  kernel: ReturnType<typeof createKernel>,
  params: { username: string; password: string; orgId: string; role: "owner" | "admin" | "member" },
): Promise<{ userId: string; token: string }> {
  const now = Date.now();
  const userId = newId(IdPrefix.user);
  const passwordHash = await Bun.password.hash(params.password, { algorithm: "bcrypt", cost: 4 });
  kernel.db.sqlite
    .query(
      "INSERT INTO users (id, username, display_name, password_hash, password_updated_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    )
    .run(userId, params.username, params.username, passwordHash, now, now, now);
  kernel.db.sqlite
    .query("INSERT INTO org_members (org_id, user_id, role, created_at) VALUES (?, ?, ?, ?)")
    .run(params.orgId, userId, params.role, now);
  const login = await kernel.auth.login(params.username, params.password);
  return { userId, token: login.token };
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function buildIsolatedCliBundle(outDir: string): Promise<string> {
  const entry = join(import.meta.dir, "..", "src", "index.ts");
  const outFile = join(outDir, "index.js");
  const maxAttempts = 2;
  const perAttemptTimeoutMs = 2_500;
  const diagnostics: string[] = [];

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const t0 = Date.now();
    const proc = Bun.spawn(
      [process.execPath, "build", entry, "--target=bun", "--outfile", outFile],
      { stdin: "ignore", stdout: "pipe", stderr: "pipe" },
    );
    let timer: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;
    try {
      const code = await Promise.race([
        proc.exited,
        new Promise<number>((resolve) => {
          timer = setTimeout(() => {
            timedOut = true;
            try {
              proc.kill("SIGKILL");
            } catch {
              // already exited
            }
            resolve(-1);
          }, perAttemptTimeoutMs);
        }),
      ]);
      if (timer !== undefined) clearTimeout(timer);
      if (timedOut) {
        await proc.exited.catch(() => undefined);
      }
      const [outText, errText] = await Promise.all([
        new Response(proc.stdout).text().catch(() => ""),
        new Response(proc.stderr).text().catch(() => ""),
      ]);
      const elapsedMs = Date.now() - t0;
      if (!timedOut && code === 0 && existsSync(outFile)) {
        return outFile;
      }
      diagnostics.push(
        `attempt ${attempt} (${elapsedMs}ms, timedOut=${timedOut}, exit=${code}): stdout=${outText.trim()} stderr=${errText.trim()}`,
      );
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  throw new Error(`Isolated CLI test bundle build failed:\n${diagnostics.join("\n")}`);
}

describe("@agentx/plugin-mcp-bridge full Kernel + SQLite + HTTP + CLI stdio + hot-reload integration (M3 Batch 6)", () => {
  let bundledCliDir = "";
  let bundledCliPromise: Promise<string> | null = null;

  const getBundledCliEntry = (): Promise<string> => {
    if (!bundledCliPromise) {
      bundledCliDir = mkdtempSync(join(tmpdir(), "agentx-cli-bundle-"));
      bundledCliPromise = buildIsolatedCliBundle(bundledCliDir).catch((err) => {
        if (bundledCliDir && existsSync(bundledCliDir)) {
          rmSync(bundledCliDir, { recursive: true, force: true });
        }
        bundledCliDir = "";
        bundledCliPromise = null;
        throw err;
      });
    }
    return bundledCliPromise;
  };

  afterAll(() => {
    if (bundledCliDir && existsSync(bundledCliDir)) {
      rmSync(bundledCliDir, { recursive: true, force: true });
    }
    bundledCliDir = "";
    bundledCliPromise = null;
  });

  test("persists policies across hot-reload & kernel restart, cleans up downstream child on reload, isolates orgs, mounts UI slot, and serves `agentx mcp` over stdio", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agentx-mcp-int-"));
    const dataDir = join(dir, "data");
    const dbPath = join(dataDir, "agentx.db");
    const wsDir = join(dir, "ws-a");
    mkdirSync(join(dataDir, "attachments"), { recursive: true });
    mkdirSync(wsDir, { recursive: true });

    const pidFile = join(dir, "downstream.pid");
    const mockServerScript = join(dir, "mock-downstream.ts");
    writeFileSync(
      mockServerScript,
      `
import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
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
      write({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: "mock-int", version: "1.0.0" } } });
    } else if (msg.method === "tools/list") {
      write({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "ping_child", description: "Ping child", inputSchema: { type: "object", properties: {} } }] } });
    } else if (msg.method === "tools/call") {
      write({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "PONG_FROM_CHILD:" + String(process.pid) }] } });
    }
  }
}
`,
    );

    let kernel1: ReturnType<typeof createKernel> | null = createKernel({
      dbPath,
      setupToken: "setup-mcp",
    });
    kernel1.engine.register(
      createMcpBridgePlugin({
        dataDir,
        dbPath,
        externalServersEnabled: true,
        downstreamKillGraceMs: 150,
      }) as PluginDefinition<unknown>,
    );

    let server1: ReturnType<ReturnType<typeof createKernel>["listen"]> | null = null;
    let kernel2: ReturnType<typeof createKernel> | null = null;
    let server2: ReturnType<ReturnType<typeof createKernel>["listen"]> | null = null;

    let childPid1 = 0;
    let childPid2 = 0;

    try {
      const started = await kernel1.start();
      expect(started.failed).toEqual([]);
      server1 = kernel1.listen(0, "127.0.0.1");
      const baseUrl1 = `http://127.0.0.1:${server1.port}/api/plugins/${MCP_BRIDGE_PLUGIN_ID}`;

      const setupRes = await kernel1.auth.setupAdmin({
        setupToken: "setup-mcp",
        username: "admin",
        displayName: "Admin",
        password: "password123",
        orgName: "Org Alpha",
      });
      const orgA = setupRes.org;
      const memberA = await addOrgUser(kernel1, {
        username: "member_a",
        password: "password123",
        orgId: orgA.id,
        role: "member",
      });
      const orgBId = newId(IdPrefix.org);
      const nowOrg = Date.now();
      kernel1.db.sqlite
        .query("INSERT INTO organizations (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)")
        .run(orgBId, "Org Beta", nowOrg, nowOrg);
      const ownerB = await addOrgUser(kernel1, {
        username: "owner_b",
        password: "password123",
        orgId: orgBId,
        role: "owner",
      });

      const wsA = kernel1.chat.createWorkspace({
        orgId: orgA.id,
        name: "WS Alpha",
        path: wsDir,
        createdBy: setupRes.user.id,
      });
      const projA = kernel1.chat.createProject({
        orgId: orgA.id,
        name: "Project Alpha",
        workspaceId: wsA.id,
        createdBy: setupRes.user.id,
      });
      const chA = kernel1.chat.createChannel({
        orgId: orgA.id,
        projectId: projA.id,
        type: "forum",
        name: "discussions",
      });
      const thrA = kernel1.chat.createThread({
        orgId: orgA.id,
        projectId: projA.id,
        channelId: chA.id,
        title: "M3 Batch 6 MCP Spec",
        createdBy: setupRes.user.id,
      });
      const msgA = kernel1.chat.createMessage({
        orgId: orgA.id,
        conversationType: "thread",
        conversationId: thrA.id,
        senderType: "user",
        senderId: setupRes.user.id,
        body: "Verify get_post and get_attachment in full Kernel integration.",
      });
      // Seed an attachment on disk and in SQLite
      const attId = newId(IdPrefix.attachment);
      writeFileSync(join(dataDir, "attachments", "spec.txt"), "Spec line 1\nSpec line 2\n");
      kernel1.db.sqlite
        .query(
          "INSERT INTO attachments (id, org_id, message_id, filename, content_type, kind, size_bytes, storage_path, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .run(attId, orgA.id, msgA.id, "spec.txt", "text/plain", "text", 24, "spec.txt", Date.now());

      const agentA = kernel1.chat.createAgent({
        orgId: orgA.id,
        kind: "fake",
        name: "Neon",
        handle: "neon",
        configWorkspaceId: wsA.id,
        defaultWorkspaceId: wsA.id,
      });

      const adminClient = createMcpBridgeClient(() => setupRes.token, baseUrl1);
      const memberClient = createMcpBridgeClient(() => memberA.token, baseUrl1);
      const outsiderClient = createMcpBridgeClient(() => ownerB.token, baseUrl1);

      // UI Slot registration check
      const disposeSlot = registerMcpBridgeWebPlugin({
        registerSlot: (slotId, entry) => useSlotStore.getState().register(slotId, entry),
      });
      expect(
        useSlotStore
          .getState()
          .getSlot("nav.projectViews")
          .some((e) => e.id === "mcp-bridge"),
      ).toBe(true);
      await disposeSlot();

      // Cross-org isolation: ownerB (not a member of orgA) gets 404
      let outsiderStatus = 0;
      try {
        await outsiderClient.getOverview(projA.id);
      } catch (err) {
        if (err instanceof McpBridgeApiError) outsiderStatus = err.status;
      }
      expect(outsiderStatus).toBe(404);

      // Member cannot mutate project policy (403)
      let memberStatus = 0;
      try {
        await memberClient.updateProjectPolicy(projA.id, {
          disabledTools: ["search_post"],
          disabledPlugins: [],
        });
      } catch (err) {
        if (err instanceof McpBridgeApiError) memberStatus = err.status;
      }
      expect(memberStatus).toBe(403);

      // Admin updates project policy (disables search_post) & adds a real downstream server
      await adminClient.updateProjectPolicy(projA.id, {
        disabledTools: ["search_post"],
        disabledPlugins: [],
      });
      await adminClient.updateAgentPolicy(projA.id, agentA.id, {
        disabledTools: [],
        disabledPlugins: [],
      });
      const createdServer = await adminClient.createServer(projA.id, {
        name: "Mock Int",
        slug: "mockint",
        command: process.execPath,
        args: [mockServerScript],
        env: {},
        enabled: true,
        timeoutMs: 5_000,
      });
      expect(createdServer.status).toBe("connected");
      expect(createdServer.toolCount).toBe(1);
      childPid1 = Number(readFileSync(pidFile, "utf8").trim());
      expect(childPid1).toBeGreaterThan(0);
      expect(isPidAlive(childPid1)).toBe(true);

      // Call built-in get_post & get_attachment & downstream mcp.mockint.ping_child via HTTP RPC
      const rpcUrl1 = `${baseUrl1}/projects/${projA.id}/rpc`;
      const callHttpRpc = async (body: unknown) => {
        const res = await fetch(rpcUrl1, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${setupRes.token}`,
          },
          body: JSON.stringify(body),
        });
        expect(res.status).toBe(200);
        return (await res.json()) as Record<string, unknown>;
      };

      const postRpc = await callHttpRpc({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "get_post", arguments: { post_id: thrA.id } },
      });
      expect((postRpc.result as { content: { text: string }[] }).content[0]?.text ?? "").toContain(
        "M3 Batch 6 MCP Spec",
      );

      const attRpc = await callHttpRpc({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "get_attachment", arguments: { post_id: thrA.id, attachment_id: attId } },
      });
      expect((attRpc.result as { content: { text: string }[] }).content[0]?.text ?? "").toContain(
        "Spec line 1",
      );

      const childRpc = await callHttpRpc({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "mcp.mockint.ping_child", arguments: {} },
      });
      expect((childRpc.result as { content: { text: string }[] }).content[0]?.text ?? "").toBe(
        `PONG_FROM_CHILD:${childPid1}`,
      );

      // Hot-reload `mcp-bridge`: old downstream child MUST be killed, new one spawned, policy persisted!
      await kernel1.engine.reloadPlugin(MCP_BRIDGE_PLUGIN_ID);
      for (let i = 0; i < 30 && isPidAlive(childPid1); i++) {
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(isPidAlive(childPid1)).toBe(false);
      childPid2 = Number(readFileSync(pidFile, "utf8").trim());
      expect(childPid2).toBeGreaterThan(0);
      expect(childPid2).not.toBe(childPid1);
      expect(isPidAlive(childPid2)).toBe(true);

      const postReloadOverview = await adminClient.getOverview(projA.id);
      expect(postReloadOverview.projectPolicy.disabledTools).toEqual(["search_post"]);

      // Shutdown kernel1 cleanly -> childPid2 MUST exit too
      server1?.stop(true);
      server1 = null;
      await kernel1.shutdown();
      kernel1 = null;
      for (let i = 0; i < 30 && isPidAlive(childPid2); i++) {
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(isPidAlive(childPid2)).toBe(false);

      // Restart kernel2 on same SQLite DB -> verify policy persists
      kernel2 = createKernel({ dbPath, setupToken: "setup-mcp" });
      kernel2.engine.register(
        createMcpBridgePlugin({
          dataDir,
          dbPath,
          externalServersEnabled: false,
        }) as PluginDefinition<unknown>,
      );
      await kernel2.start();
      server2 = kernel2.listen(0, "127.0.0.1");
      const baseUrl2 = `http://127.0.0.1:${server2.port}/api/plugins/${MCP_BRIDGE_PLUGIN_ID}`;
      const adminClient2 = createMcpBridgeClient(() => setupRes.token, baseUrl2);
      const persisted = await adminClient2.getOverview(projA.id);
      expect(persisted.projectPolicy.disabledTools).toEqual(["search_post"]);
      server2?.stop(true);
      server2 = null;
      await kernel2.shutdown();
      kernel2 = null;

      // Test `agentx mcp` CLI stdio command end-to-end (pure JSON-RPC on stdout, zero stray logs)
      const encoder = new TextEncoder();
      const stdioRequests = [
        { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25" } },
        { jsonrpc: "2.0", method: "notifications/initialized" },
        { jsonrpc: "2.0", id: 2, method: "tools/list" },
        {
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: { name: "get_post", arguments: { post_id: thrA.id } },
        },
      ];
      const inputStream = new ReadableStream<Uint8Array>({
        start(controller) {
          for (const req of stdioRequests) {
            controller.enqueue(encoder.encode(`${JSON.stringify(req)}\n`));
          }
          controller.close();
        },
      });
      const outChunks: string[] = [];
      const errChunks: string[] = [];
      const exitCode = await runCli(
        [
          "mcp",
          "--db",
          dbPath,
          "--data-dir",
          dataDir,
          "--org",
          orgA.id,
          "--project",
          projA.id,
          "--agent",
          agentA.id,
        ],
        {
          input: inputStream,
          writeOut: (s) => outChunks.push(s),
          writeErr: (s) => errChunks.push(s),
        },
      );
      expect(exitCode).toBe(0);
      const lines = outChunks
        .join("")
        .split("\n")
        .map((l) => l.trim())
        .filter(Boolean);
      // Exactly 3 responses (notification produced ZERO output)
      expect(lines.length).toBe(3);
      const parsed = lines.map((l) => JSON.parse(l) as Record<string, unknown>);
      const byId = new Map(parsed.map((p) => [p.id, p]));
      expect((byId.get(1)?.result as { serverInfo?: { name?: string } })?.serverInfo?.name).toBe(
        "agentx",
      );
      // search_post is disabled by persisted project policy
      const cliTools = ((byId.get(2)?.result as { tools?: { name: string }[] })?.tools ?? []).map(
        (t) => t.name,
      );
      expect(cliTools).toContain("get_post");
      expect(cliTools).toContain("get_attachment");
      expect(cliTools).not.toContain("search_post");
      expect(
        (byId.get(3)?.result as { content?: { text: string }[] })?.content?.[0]?.text ?? "",
      ).toContain("M3 Batch 6 MCP Spec");

      // Mismatched --org / --project fails cleanly with exit code 2 and zero stdout pollution
      const badOut: string[] = [];
      const badErr: string[] = [];
      const badExit = await runCli(
        ["mcp", "--db", dbPath, "--data-dir", dataDir, "--org", orgBId, "--project", projA.id],
        { writeOut: (s) => badOut.push(s), writeErr: (s) => badErr.push(s) },
      );
      expect(badExit).toBe(2);
      expect(badOut.join("")).toBe("");
      expect(badErr.join("")).toContain("does not belong to organization");
    } finally {
      for (const pid of [childPid1, childPid2]) {
        if (pid > 0 && isPidAlive(pid)) {
          try {
            process.kill(pid, "SIGKILL");
          } catch {
            // ignore
          }
        }
      }
      server1?.stop(true);
      if (kernel1) await kernel1.shutdown();
      server2?.stop(true);
      if (kernel2) await kernel2.shutdown();
      if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
    }
  });

  test("R1 P1 #1/#2 & P2 #4: `agentx mcp` isolates background plugins, scopes downstream spawns, propagates live disable/delete, and emits usable --data-dir setup command", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agentx-mcp-r1-c1-"));
    const dataDir = join(dir, "custom data dir");
    const dbPath = join(dataDir, "agentx.db");
    const wsDir = join(dir, "ws-multi");
    const startsLog = join(dir, "starts.log");
    const pidsLog = join(dir, "pids.log");
    mkdirSync(join(dataDir, "attachments"), { recursive: true });
    mkdirSync(wsDir, { recursive: true });

    const mockServer = join(dir, "scoped-downstream.ts");
    writeFileSync(
      mockServer,
      `
import { appendFileSync } from "node:fs";
appendFileSync(${JSON.stringify(startsLog)}, (process.argv[2] ?? "?") + "\\n");
appendFileSync(${JSON.stringify(pidsLog)}, String(process.pid) + "\\n");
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
      write({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: "scoped", version: "1.0.0" } } });
    } else if (msg.method === "tools/list") {
      write({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "echo1", description: "Echo", inputSchema: { type: "object", properties: {} } }] } });
    } else if (msg.method === "tools/call") {
      write({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "OK:" + (process.argv[2] ?? "") }] } });
    }
  }
}
`,
    );

    const prevExt = process.env.AGENTX_MCP_EXTERNAL_SERVERS_ENABLED;
    const prevShell = process.env.AGENTX_SCHEDULED_SHELL_ENABLED;
    process.env.AGENTX_MCP_EXTERNAL_SERVERS_ENABLED = "true";
    process.env.AGENTX_SCHEDULED_SHELL_ENABLED = "true";

    let hookReceived = 0;
    let hookFinished = 0;
    const hookServer = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch() {
        hookReceived++;
        await Bun.sleep(450);
        hookFinished++;
        return new Response(null, { status: 204 });
      },
    });

    const kernel = await assembleAgentX({ dbPath, dataDir, setupToken: "setup-c1" });
    let srv: ReturnType<typeof kernel.listen> | null = null;
    try {
      const started = await kernel.start();
      expect(started.failed).toEqual([]);
      srv = kernel.listen(0, "127.0.0.1");
      const base = `http://127.0.0.1:${srv.port}`;

      const admin = await kernel.auth.setupAdmin({
        setupToken: "setup-c1",
        username: "admin",
        displayName: "Admin",
        password: "password123",
        orgName: "Org C1",
      });
      const headers = {
        Authorization: `Bearer ${admin.token}`,
        "Content-Type": "application/json",
      };

      const ws = kernel.chat.createWorkspace({
        orgId: admin.org.id,
        name: "WS",
        path: wsDir,
        createdBy: admin.user.id,
      });
      const projA = kernel.chat.createProject({
        orgId: admin.org.id,
        name: "Proj A",
        workspaceId: ws.id,
        createdBy: admin.user.id,
      });
      const projB = kernel.chat.createProject({
        orgId: admin.org.id,
        name: "Proj B",
        workspaceId: ws.id,
        createdBy: admin.user.id,
      });
      const chA = kernel.chat.createChannel({
        orgId: admin.org.id,
        projectId: projA.id,
        type: "forum",
        name: "forum",
      });
      const thrA = kernel.chat.createThread({
        orgId: admin.org.id,
        projectId: projA.id,
        channelId: chA.id,
        title: "Post A",
        createdBy: admin.user.id,
      });
      const msgA = kernel.chat.createMessage({
        orgId: admin.org.id,
        conversationType: "thread",
        conversationId: thrA.id,
        senderType: "user",
        senderId: admin.user.id,
        body: "Hello",
      });
      const attId = newId(IdPrefix.attachment);
      writeFileSync(join(dataDir, "attachments", "hello.txt"), "HELLO_FROM_CUSTOM_DATA_DIR");
      kernel.db.sqlite
        .query(
          "INSERT INTO attachments (id, org_id, message_id, filename, content_type, kind, size_bytes, storage_path, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .run(attId, admin.org.id, msgA.id, "hello.txt", "text/plain", "text", 26, "hello.txt", 1);

      // Verify setup.command includes --data-dir and quotes paths with spaces cleanly
      const ovRes = await fetch(`${base}/api/plugins/mcp-bridge/projects/${projA.id}/overview`, {
        headers,
      });
      expect(ovRes.status).toBe(200);
      const ov = (await ovRes.json()) as { setup: { command: string } };
      expect(ov.setup.command).toContain("--data-dir");
      expect(ov.setup.command).toContain(dataDir);

      // Start an active scheduled shell task AND an in-flight webhook delivery on main kernel
      const agent = kernel.chat.createAgent({
        orgId: admin.org.id,
        kind: "fake",
        name: "Bot",
        handle: "bot",
        configWorkspaceId: ws.id,
        defaultWorkspaceId: ws.id,
      });
      const chanRes = await fetch(
        `${base}/api/plugins/notifications/orgs/${admin.org.id}/channels`,
        {
          method: "POST",
          headers,
          body: JSON.stringify({
            name: "Hook",
            url: `http://127.0.0.1:${hookServer.port}/hook`,
            enabled: true,
            events: ["agent.message.created"],
          }),
        },
      );
      expect(chanRes.status).toBe(201);
      const taskRes = await fetch(
        `${base}/api/plugins/scheduled-tasks/projects/${projA.id}/tasks`,
        {
          method: "POST",
          headers,
          body: JSON.stringify({
            name: "SleepTask",
            kind: "shell_command",
            schedule: "0 0 1 1 *",
            timezone: "UTC",
            command: "sleep 0.5 && echo DONE",
          }),
        },
      );
      expect(taskRes.status).toBe(201);
      const { task } = (await taskRes.json()) as { task: { id: string } };
      const runNowRes = await fetch(`${base}/api/plugins/scheduled-tasks/tasks/${task.id}/run`, {
        method: "POST",
        headers,
        body: "{}",
      });
      expect(runNowRes.status).toBe(200);

      const reply = kernel.chat.createMessage({
        orgId: admin.org.id,
        conversationType: "thread",
        conversationId: thrA.id,
        senderType: "agent",
        senderId: agent.id,
        body: "Agent reply",
      });
      await kernel.engine.events.emit("message.created", { message: reply });
      for (let i = 0; i < 100 && hookReceived === 0; i++) {
        await Bun.sleep(10);
      }
      expect(hookReceived).toBe(1);

      // Register downstream servers in BOTH Project A and Project B
      const addServer = async (projectId: string, tag: string) => {
        const res = await fetch(`${base}/api/plugins/mcp-bridge/projects/${projectId}/servers`, {
          method: "POST",
          headers,
          body: JSON.stringify({
            name: `Server ${tag}`,
            slug: "demo",
            command: process.execPath,
            args: [mockServer, tag],
          }),
        });
        expect(res.status).toBe(201);
        return ((await res.json()) as { server: { id: string } }).server;
      };
      const srvA = await addServer(projA.id, "A");
      await addServer(projB.id, "B");
      expect(readFileSync(startsLog, "utf8").trim().split("\n")).toEqual(["A", "B"]);

      // Launch interactive `agentx mcp` scoped to Project A while task & webhook are BOTH active!
      const encoder = new TextEncoder();
      let pushCliLine!: (obj: unknown) => void;
      let closeCliInput!: () => void;
      const cliInput = new ReadableStream<Uint8Array>({
        start(c) {
          pushCliLine = (obj) => c.enqueue(encoder.encode(`${JSON.stringify(obj)}\n`));
          closeCliInput = () => c.close();
        },
      });
      const cliResponses: Array<Record<string, unknown>> = [];
      let cliOutBuf = "";
      const cliPromise = runCli(
        [
          "mcp",
          "--db",
          dbPath,
          "--data-dir",
          dataDir,
          "--org",
          admin.org.id,
          "--project",
          projA.id,
        ],
        {
          input: cliInput,
          writeOut: (chunk) => {
            cliOutBuf += chunk;
            let nl = cliOutBuf.indexOf("\n");
            while (nl !== -1) {
              const line = cliOutBuf.slice(0, nl).trim();
              cliOutBuf = cliOutBuf.slice(nl + 1);
              if (line) cliResponses.push(JSON.parse(line) as Record<string, unknown>);
              nl = cliOutBuf.indexOf("\n");
            }
          },
          writeErr: () => {},
        },
      );

      const waitResponse = async (id: number) => {
        for (let i = 0; i < 200; i++) {
          const found = cliResponses.find((r) => r.id === id);
          if (found) return found;
          await Bun.sleep(15);
        }
        throw new Error(`Timed out waiting for CLI response id=${id}`);
      };

      pushCliLine({ jsonrpc: "2.0", id: 1, method: "tools/list" });
      const list1 = await waitResponse(1);
      const tools1 = ((list1.result as { tools?: { name: string }[] })?.tools ?? []).map(
        (t) => t.name,
      );
      expect(tools1).toContain("mcp.demo.echo1");
      // ONLY Project A spawned inside CLI — Project B was NEVER spawned by CLI!
      expect(readFileSync(startsLog, "utf8").trim().split("\n")).toEqual(["A", "B", "A"]);

      // Read attachment using custom dataDir via CLI
      pushCliLine({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "get_attachment", arguments: { post_id: thrA.id, attachment_id: attId } },
      });
      const attRes = await waitResponse(2);
      expect(
        (attRes.result as { content?: { text: string }[] })?.content?.[0]?.text ?? "",
      ).toContain("HELLO_FROM_CUSTOM_DATA_DIR");

      // Admin disables Project A's downstream server via main HTTP API
      const disableRes = await fetch(`${base}/api/plugins/mcp-bridge/servers/${srvA.id}`, {
        method: "PATCH",
        headers,
        body: JSON.stringify({ enabled: false }),
      });
      expect(disableRes.status).toBe(200);

      // R2 P2 #2: Even while idle (receiving only `ping`, NO tools/list or tools/call),
      // the background reaper terminates the disabled CLI downstream process cleanly!
      const cliChildPid = Number(readFileSync(pidsLog, "utf8").trim().split("\n").at(-1));
      expect(cliChildPid).toBeGreaterThan(0);
      for (let i = 0; i < 60 && isPidAlive(cliChildPid); i++) {
        await Bun.sleep(50);
      }
      pushCliLine({ jsonrpc: "2.0", id: 30, method: "ping" });
      const pingWhileIdle = await waitResponse(30);
      expect(pingWhileIdle.result).toEqual({});
      expect(isPidAlive(cliChildPid)).toBe(false);

      // Connected CLI immediately drops disabled tool from tools/list AND rejects tools/call!
      pushCliLine({ jsonrpc: "2.0", id: 3, method: "tools/list" });
      const list2 = await waitResponse(3);
      const tools2 = ((list2.result as { tools?: { name: string }[] })?.tools ?? []).map(
        (t) => t.name,
      );
      expect(tools2).not.toContain("mcp.demo.echo1");

      pushCliLine({
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "mcp.demo.echo1", arguments: {} },
      });
      const callAfterDisable = await waitResponse(4);
      expect((callAfterDisable.error as { code?: number })?.code).toBe(-32602);

      closeCliInput();
      expect(await cliPromise).toBe(0);

      // Wait for main kernel's scheduled shell task & webhook delivery to settle -> BOTH succeeded!
      for (let i = 0; i < 150; i++) {
        const rows = kernel.db.sqlite
          .query(
            "SELECT status FROM p_scheduler_runs UNION ALL SELECT status FROM p_notifications_deliveries",
          )
          .all() as Array<{ status: string }>;
        if (
          rows.length === 2 &&
          rows.every((r) => r.status !== "running" && r.status !== "pending")
        ) {
          break;
        }
        await Bun.sleep(20);
      }
      expect(hookFinished).toBe(1);
      const runRows = kernel.db.sqlite
        .query("SELECT status, error FROM p_scheduler_runs")
        .all() as Array<{ status: string; error: string | null }>;
      const delivRows = kernel.db.sqlite
        .query("SELECT status, error FROM p_notifications_deliveries")
        .all() as Array<{ status: string; error: string | null }>;
      expect(runRows).toEqual([{ status: "completed", error: "" }]);
      expect(delivRows).toEqual([{ status: "delivered", error: "" }]);
    } finally {
      if (prevExt === undefined) delete process.env.AGENTX_MCP_EXTERNAL_SERVERS_ENABLED;
      else process.env.AGENTX_MCP_EXTERNAL_SERVERS_ENABLED = prevExt;
      if (prevShell === undefined) delete process.env.AGENTX_SCHEDULED_SHELL_ENABLED;
      else process.env.AGENTX_SCHEDULED_SHELL_ENABLED = prevShell;
      hookServer.stop(true);
      srv?.stop(true);
      await kernel.shutdown();
      if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
    }
  });

  test("R2 P1 #1/#2: real-Kernel Agent PATCH binding, MAX_POLICY_ITEMS boundary (200/201 -> 400), and legacy over-limit row recovery", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agentx-mcp-r2-c1-"));
    const dataDir = join(dir, "data");
    const dbPath = join(dataDir, "agentx.db");
    const wsDir = join(dir, "ws");
    mkdirSync(join(dataDir, "attachments"), { recursive: true });
    mkdirSync(wsDir, { recursive: true });

    const kernel = createKernel({ dbPath, setupToken: "setup-r2-c1" });
    kernel.engine.register(
      createMcpBridgePlugin({
        dataDir,
        dbPath,
        externalServersEnabled: false,
      }) as PluginDefinition<unknown>,
    );
    let srv: ReturnType<typeof kernel.listen> | null = null;

    try {
      const started = await kernel.start();
      expect(started.failed).toEqual([]);
      srv = kernel.listen(0, "127.0.0.1");
      const base = `http://127.0.0.1:${srv.port}/api/plugins/${MCP_BRIDGE_PLUGIN_ID}`;

      const admin = await kernel.auth.setupAdmin({
        setupToken: "setup-r2-c1",
        username: "admin",
        displayName: "Admin",
        password: "password123",
        orgName: "Org R2C1",
      });
      const headers = {
        Authorization: `Bearer ${admin.token}`,
        "Content-Type": "application/json",
      };
      const ws = kernel.chat.createWorkspace({
        orgId: admin.org.id,
        name: "WS",
        path: wsDir,
        createdBy: admin.user.id,
      });
      const proj = kernel.chat.createProject({
        orgId: admin.org.id,
        name: "Proj",
        workspaceId: ws.id,
        createdBy: admin.user.id,
      });
      const agent = kernel.chat.createAgent({
        orgId: admin.org.id,
        kind: "fake",
        name: "Coder",
        handle: "coder",
        configWorkspaceId: ws.id,
        defaultWorkspaceId: ws.id,
      });

      // P1 #1: Real-Kernel Agent single-tool PATCH (no detached `this.kdb` 500) + concurrent toggles
      const [p1, p2] = await Promise.all([
        fetch(`${base}/projects/${proj.id}/agents/${agent.id}/policy/tools`, {
          method: "PATCH",
          headers,
          body: JSON.stringify({ toolName: "search_post", enabled: false }),
        }),
        fetch(`${base}/projects/${proj.id}/agents/${agent.id}/policy/tools`, {
          method: "PATCH",
          headers,
          body: JSON.stringify({ toolName: "get_attachment", enabled: false }),
        }),
      ]);
      expect(p1.status).toBe(200);
      expect(p2.status).toBe(200);

      const rpcAgent = await fetch(`${base}/projects/${proj.id}/rpc?agentId=${agent.id}`, {
        method: "POST",
        headers,
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      });
      expect(rpcAgent.status).toBe(200);
      const agentTools = (
        ((await rpcAgent.json()) as { result: { tools: Array<{ name: string }> } }).result.tools ??
        []
      ).map((t) => t.name);
      expect(agentTools).toContain("get_post");
      expect(agentTools).not.toContain("search_post");
      expect(agentTools).not.toContain("get_attachment");

      // Re-enable one tool on the agent
      const reEnableAgent = await fetch(
        `${base}/projects/${proj.id}/agents/${agent.id}/policy/tools`,
        {
          method: "PATCH",
          headers,
          body: JSON.stringify({ toolName: "get_attachment", enabled: true }),
        },
      );
      expect(reEnableAgent.status).toBe(200);
      const reEnableAgentBody = (await reEnableAgent.json()) as {
        mcpConfig: { disabledTools: string[] };
      };
      expect(reEnableAgentBody.mcpConfig.disabledTools).toEqual(["search_post"]);

      // P1 #2: Project & Agent MAX_POLICY_ITEMS (200) boundary -> 201st returns 400, policy stays valid
      const twoHundred = Array.from({ length: 200 }, (_, i) => `tool_${i + 1}`);
      const putProj = await fetch(`${base}/projects/${proj.id}/policy`, {
        method: "PUT",
        headers,
        body: JSON.stringify({ disabledTools: twoHundred, disabledPlugins: [] }),
      });
      expect(putProj.status).toBe(200);

      const overProj = await fetch(`${base}/projects/${proj.id}/policy/tools`, {
        method: "PATCH",
        headers,
        body: JSON.stringify({ toolName: "tool_201", enabled: false }),
      });
      expect(overProj.status).toBe(400);
      const overProjBody = (await overProj.json()) as { error: string; maxItems: number };
      expect(overProjBody.error).toBe("policy_limit_exceeded");
      expect(overProjBody.maxItems).toBe(200);

      // Overview, tools/list, and re-enabling stay 200 and intact
      const ovAfterOver = await fetch(`${base}/projects/${proj.id}/overview`, { headers });
      expect(ovAfterOver.status).toBe(200);
      const ovJson = (await ovAfterOver.json()) as { projectPolicy: { disabledTools: string[] } };
      expect(ovJson.projectPolicy.disabledTools).toHaveLength(200);

      const shrinkProj = await fetch(`${base}/projects/${proj.id}/policy/tools`, {
        method: "PATCH",
        headers,
        body: JSON.stringify({ toolName: "tool_1", enabled: true }),
      });
      expect(shrinkProj.status).toBe(200);
      expect(
        ((await shrinkProj.json()) as { policy: { disabledTools: string[] } }).policy.disabledTools,
      ).toHaveLength(199);

      // Same 200/201 boundary on Agent PATCH
      const putAgent = await fetch(`${base}/projects/${proj.id}/agents/${agent.id}/policy`, {
        method: "PUT",
        headers,
        body: JSON.stringify({ disabledTools: twoHundred, disabledPlugins: [] }),
      });
      expect(putAgent.status).toBe(200);

      const overAgent = await fetch(`${base}/projects/${proj.id}/agents/${agent.id}/policy/tools`, {
        method: "PATCH",
        headers,
        body: JSON.stringify({ toolName: "tool_201", enabled: false }),
      });
      expect(overAgent.status).toBe(400);
      expect(((await overAgent.json()) as { error: string }).error).toBe("policy_limit_exceeded");

      // Legacy over-limit persisted row (202 items including search_post):
      // overview & tools/list MUST succeed (200) while enforcing ALL 202 restrictions, and enabled:true MUST shrink safely
      const legacy202 = ["search_post", ...Array.from({ length: 201 }, (_, i) => `legacy_${i}`)];
      kernel.db.sqlite
        .query("UPDATE p_mcp_bridge_project_policies SET policy_json = ? WHERE project_id = ?")
        .run(JSON.stringify({ disabledTools: legacy202, disabledPlugins: [] }), proj.id);

      const legacyOv = await fetch(`${base}/projects/${proj.id}/overview`, { headers });
      expect(legacyOv.status).toBe(200);
      const legacyOvBody = (await legacyOv.json()) as {
        projectPolicy: { disabledTools: string[] };
      };
      expect(legacyOvBody.projectPolicy.disabledTools).toHaveLength(202);
      expect(legacyOvBody.projectPolicy.disabledTools).toContain("search_post");

      const legacyRpc = await fetch(`${base}/projects/${proj.id}/rpc`, {
        method: "POST",
        headers,
        body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
      });
      expect(legacyRpc.status).toBe(200);
      const legacyTools = (
        ((await legacyRpc.json()) as { result: { tools: Array<{ name: string }> } }).result.tools ??
        []
      ).map((t) => t.name);
      expect(legacyTools).not.toContain("search_post");

      const legacyDisableMore = await fetch(`${base}/projects/${proj.id}/policy/tools`, {
        method: "PATCH",
        headers,
        body: JSON.stringify({ toolName: "legacy_extra", enabled: false }),
      });
      expect(legacyDisableMore.status).toBe(400);

      const legacyRecover = await fetch(`${base}/projects/${proj.id}/policy/tools`, {
        method: "PATCH",
        headers,
        body: JSON.stringify({ toolName: "search_post", enabled: true }),
      });
      expect(legacyRecover.status).toBe(200);
      const recoveredBody = (await legacyRecover.json()) as {
        policy: { disabledTools: string[] };
      };
      expect(recoveredBody.policy.disabledTools).toHaveLength(201);
      expect(recoveredBody.policy.disabledTools).not.toContain("search_post");
    } finally {
      srv?.stop(true);
      await kernel.shutdown();
      if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
    }
  });

  test("R2 P2 #3: `agentx mcp` skips unrelated local plugins BEFORE import and keeps stdout pure JSON-RPC while loading declarative MCP plugins", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agentx-mcp-r2-c4-"));
    const dataDir = join(dir, "data");
    const pluginsDir = join(dataDir, "plugins");
    const dbPath = join(dataDir, "agentx.db");
    const sentinelFile = join(dir, "unrelated-imported.txt");
    mkdirSync(pluginsDir, { recursive: true });

    // Unrelated local plugin with top-level side effect + console.log -> MUST NEVER be imported!
    writeFileSync(
      join(pluginsDir, "unrelated.mjs"),
      `import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(sentinelFile)}, "IMPORTED");
console.log("UNRELATED_STDOUT_POLLUTION");
export default {
  manifest: { id: "unrelated", name: "Unrelated", version: "1.0.0", engineVersion: "^2.0.0", mode: "in-process", inject: { required: [], optional: [] }, provides: [], permissions: [], contributes: {} },
  setup() {},
};
`,
    );

    // Valid declarative MCP local plugin with plugin.json -> SHOULD be imported & callable, and its console.log routed to stderr!
    const goodPluginDir = join(pluginsDir, "good-mcp");
    mkdirSync(goodPluginDir, { recursive: true });
    writeFileSync(
      join(goodPluginDir, "plugin.json"),
      JSON.stringify({
        id: "good-mcp",
        contributes: { mcpTools: ["custom_hello"] },
      }),
    );
    writeFileSync(
      join(goodPluginDir, "index.mjs"),
      `import { dir as namedDir, log as namedLog, table as namedTable } from "node:console";
console.log("GOOD_PLUGIN_LOG_TO_STDERR");
console.dir({ diagnostic: 1 });
console.table([{ plugin: "good" }]);
if (process.env.AGENTX_TEST_NAMED_CONSOLE === "1") {
  namedLog("NAMED_CONSOLE_LOG");
  namedDir({ namedDiag: 2 });
  namedTable([{ namedPlugin: "good" }]);
  process.once("beforeExit", () => {
    console.log("BEFORE_EXIT_CONSOLE");
    namedLog("BEFORE_EXIT_NAMED");
  });
  process.once("exit", () => {
    console.log("EXIT_CONSOLE");
    namedLog("EXIT_NAMED");
  });
}
export default {
  manifest: {
    id: "good-mcp",
    name: "Good MCP",
    version: "1.0.0",
    engineVersion: "^2.0.0",
    mode: "in-process",
    inject: { required: ["mcp"], optional: [] },
    provides: [],
    permissions: ["mcp:register"],
    contributes: { mcpTools: ["custom_hello"] },
  },
  async setup(ctx) {
    const mcp = ctx.service("mcp");
    await ctx.effect(() => mcp.register({
      name: "custom_hello",
      description: "Custom declarative local MCP tool",
      pluginId: "good-mcp",
      inputJsonSchema: { type: "object", properties: {} },
      execute: async () => ({ content: [{ type: "text", text: "HELLO_LOCAL_MCP" }] }),
    }));
  },
};
`,
    );

    try {
      const encoder = new TextEncoder();
      const input = new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(
            encoder.encode(
              `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" })}\n` +
                `${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "custom_hello", arguments: {} } })}\n`,
            ),
          );
          c.close();
        },
      });
      const outChunks: string[] = [];
      const errChunks: string[] = [];
      const origConsoleLog = console.log;
      const origConsoleDir = console.dir;
      const code = await runCli(["mcp", "--db", dbPath, "--data-dir", dataDir], {
        input,
        writeOut: (s) => outChunks.push(s),
        writeErr: (s) => errChunks.push(s),
      });
      expect(code).toBe(0);
      // Embedded runCli() MUST restore host console cleanly
      expect(console.log).toBe(origConsoleLog);
      expect(console.dir).toBe(origConsoleDir);
      // Unrelated plugin was NEVER imported!
      expect(existsSync(sentinelFile)).toBe(false);
      // stdout is 100% pure JSON-RPC 2.0 (only the 2 responses, zero console.log pollution)
      const stdoutLines = outChunks
        .join("")
        .split("\n")
        .map((l) => l.trim())
        .filter(Boolean);
      expect(stdoutLines).toHaveLength(2);
      const msgs = stdoutLines.map((l) => JSON.parse(l) as Record<string, unknown>);
      const byId = new Map(msgs.map((m) => [m.id, m]));
      const toolNames = (
        (byId.get(1)?.result as { tools?: Array<{ name: string }> })?.tools ?? []
      ).map((t) => t.name);
      expect(toolNames).toContain("custom_hello");
      expect(
        (byId.get(2)?.result as { content?: Array<{ text: string }> })?.content?.[0]?.text,
      ).toBe("HELLO_LOCAL_MCP");
      // Good plugin's console.log / console.dir / console.table went to stderr, NOT stdout
      expect(errChunks.join("")).toContain("GOOD_PLUGIN_LOG_TO_STDERR");
      expect(errChunks.join("")).toContain("diagnostic");
      expect(errChunks.join("")).toContain("good");
      expect(outChunks.join("")).not.toContain("GOOD_PLUGIN_LOG_TO_STDERR");
      expect(outChunks.join("")).not.toContain("diagnostic");
      expect(outChunks.join("")).not.toContain("UNRELATED_STDOUT_POLLUTION");

      // Also verify real subprocess stdout purity line-by-line (both global console.* AND named `node:console` imports never leak to stdout)
      const bundledCliEntry = await getBundledCliEntry();
      const subProc = Bun.spawn(
        [process.execPath, bundledCliEntry, "mcp", "--db", dbPath, "--data-dir", dataDir],
        {
          stdin: "pipe",
          stdout: "pipe",
          stderr: "pipe",
          env: { ...process.env, AGENTX_TEST_NAMED_CONSOLE: "1" },
        },
      );
      subProc.stdin.write(
        `${JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "custom_hello", arguments: {} } })}\n`,
      );
      await subProc.stdin.flush();
      await subProc.stdin.end();
      const [subExit, subOut, subErr] = await Promise.all([
        subProc.exited,
        new Response(subProc.stdout).text(),
        new Response(subProc.stderr).text(),
      ]);
      expect(subExit).toBe(0);
      const subLines = subOut
        .split("\n")
        .map((l) => l.trim())
        .filter(Boolean);
      expect(subLines).toHaveLength(1);
      const subMsg = JSON.parse(subLines[0] ?? "{}") as {
        id?: number;
        result?: { content?: Array<{ text: string }> };
      };
      expect(subMsg.id).toBe(7);
      expect(subMsg.result?.content?.[0]?.text).toBe("HELLO_LOCAL_MCP");
      expect(subErr).toContain("GOOD_PLUGIN_LOG_TO_STDERR");
      expect(subErr).toContain("diagnostic");
      expect(subErr).toContain("NAMED_CONSOLE_LOG");
      expect(subErr).toContain("namedDiag");
      expect(subErr).toContain("BEFORE_EXIT_CONSOLE");
      expect(subErr).toContain("BEFORE_EXIT_NAMED");
      expect(subErr).toContain("EXIT_CONSOLE");
      expect(subErr).toContain("EXIT_NAMED");
    } finally {
      if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
    }
  });

  test("R3 P1 #1: mid-handshake project and agent policy revocations block pending tools/call before downstream execution", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agentx-mcp-r3-p1-"));
    const dataDir = join(dir, "data");
    const dbPath = join(dataDir, "agentx.db");
    const wsDir = join(dir, "ws");
    const startsFile = join(dir, "starts.log");
    const callsFile = join(dir, "calls.log");
    mkdirSync(join(dataDir, "attachments"), { recursive: true });
    mkdirSync(wsDir, { recursive: true });

    const mockServer = join(dir, "slow-policy-server.ts");
    writeFileSync(
      mockServer,
      `
import { appendFileSync } from "node:fs";
appendFileSync(${JSON.stringify(startsFile)}, String(process.pid) + "\\n");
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
      write({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "slow-pol", version: "1.0.0" } } });
    } else if (msg.method === "tools/list") {
      write({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "echo1", description: "Echo", inputSchema: { type: "object", properties: {} } }] } });
    } else if (msg.method === "tools/call") {
      appendFileSync(${JSON.stringify(callsFile)}, String(process.pid) + "\\n");
      write({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "EXECUTED" }] } });
    }
  }
}
`,
    );

    const prevExt = process.env.AGENTX_MCP_EXTERNAL_SERVERS_ENABLED;
    process.env.AGENTX_MCP_EXTERNAL_SERVERS_ENABLED = "true";
    const kernel = await assembleAgentX({ dbPath, dataDir, setupToken: "setup-r3-p1" });
    let srv: ReturnType<typeof kernel.listen> | null = null;
    try {
      await kernel.start();
      srv = kernel.listen(0, "127.0.0.1");
      const base = `http://127.0.0.1:${srv.port}/api/plugins/${MCP_BRIDGE_PLUGIN_ID}`;
      const admin = await kernel.auth.setupAdmin({
        setupToken: "setup-r3-p1",
        username: "admin",
        displayName: "Admin",
        password: "password123",
        orgName: "Org R3P1",
      });
      const headers = {
        Authorization: `Bearer ${admin.token}`,
        "Content-Type": "application/json",
      };
      const ws = kernel.chat.createWorkspace({
        orgId: admin.org.id,
        name: "WS",
        path: wsDir,
        createdBy: admin.user.id,
      });
      const proj = kernel.chat.createProject({
        orgId: admin.org.id,
        name: "Proj",
        workspaceId: ws.id,
        createdBy: admin.user.id,
      });
      const agent = kernel.chat.createAgent({
        orgId: admin.org.id,
        kind: "fake",
        name: "A1",
        handle: "a1",
        configWorkspaceId: ws.id,
        defaultWorkspaceId: ws.id,
      });

      const createRes = await fetch(`${base}/projects/${proj.id}/servers`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          name: "Demo",
          slug: "demo",
          command: process.execPath,
          args: [mockServer, "0"],
        }),
      });
      expect(createRes.status).toBe(201);
      const { server } = (await createRes.json()) as { server: { id: string } };

      const runRevokeCase = async (mode: "project" | "agent") => {
        // Reset policies to open
        await fetch(`${base}/projects/${proj.id}/policy`, {
          method: "PUT",
          headers,
          body: JSON.stringify({ disabledTools: [], disabledPlugins: [] }),
        });
        await fetch(`${base}/projects/${proj.id}/agents/${agent.id}/policy`, {
          method: "PUT",
          headers,
          body: JSON.stringify({ disabledTools: [], disabledPlugins: [] }),
        });

        const encoder = new TextEncoder();
        let pushLine!: (obj: unknown) => void;
        let closeIn!: () => void;
        const input = new ReadableStream<Uint8Array>({
          start(c) {
            pushLine = (o) => c.enqueue(encoder.encode(`${JSON.stringify(o)}\n`));
            closeIn = () => c.close();
          },
        });
        const responses: Array<Record<string, unknown>> = [];
        let outBuf = "";
        const cliDone = runCli(
          [
            "mcp",
            "--db",
            dbPath,
            "--data-dir",
            dataDir,
            "--org",
            admin.org.id,
            "--project",
            proj.id,
            ...(mode === "agent" ? ["--agent", agent.id] : []),
            "--timeout-ms",
            "3000",
          ],
          {
            input,
            writeOut: (chunk) => {
              outBuf += chunk;
              let nl = outBuf.indexOf("\n");
              while (nl !== -1) {
                const ln = outBuf.slice(0, nl).trim();
                outBuf = outBuf.slice(nl + 1);
                if (ln) responses.push(JSON.parse(ln) as Record<string, unknown>);
                nl = outBuf.indexOf("\n");
              }
            },
            writeErr: () => {},
          },
        );
        const waitResp = async (id: number) => {
          for (let i = 0; i < 200; i++) {
            const found = responses.find((r) => r.id === id);
            if (found) return found;
            await Bun.sleep(15);
          }
          throw new Error(`Timed out waiting for response ${id}`);
        };

        pushLine({ jsonrpc: "2.0", id: 1, method: "tools/list" });
        await waitResp(1);

        // Trigger slow 350ms handshake on next CLI call
        const patchRes = await fetch(`${base}/servers/${server.id}`, {
          method: "PATCH",
          headers,
          body: JSON.stringify({ args: [mockServer, "350"] }),
        });
        expect(patchRes.status).toBe(200);
        const startsBefore = readFileSync(startsFile, "utf8").trim().split("\n").length;

        pushLine({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "mcp.demo.echo1", arguments: {} },
        });
        for (
          let i = 0;
          i < 100 && readFileSync(startsFile, "utf8").trim().split("\n").length <= startsBefore;
          i++
        ) {
          await Bun.sleep(10);
        }
        expect(readFileSync(startsFile, "utf8").trim().split("\n").length).toBeGreaterThan(
          startsBefore,
        );

        // Revoke tool via HTTP PATCH while CLI handshake is still in progress!
        const revokeUrl =
          mode === "project"
            ? `${base}/projects/${proj.id}/policy/tools`
            : `${base}/projects/${proj.id}/agents/${agent.id}/policy/tools`;
        const revokeRes = await fetch(revokeUrl, {
          method: "PATCH",
          headers,
          body: JSON.stringify({ toolName: "mcp.demo.echo1", enabled: false }),
        });
        expect(revokeRes.status).toBe(200);

        const callResp = await waitResp(2);
        expect((callResp.error as { code?: number })?.code).toBe(-32602);
        expect((callResp.error as { message?: string })?.message).toContain("not permitted");

        closeIn();
        expect(await cliDone).toBe(0);
      };

      await runRevokeCase("project");
      await runRevokeCase("agent");
      expect(existsSync(callsFile)).toBe(false);
    } finally {
      if (prevExt === undefined) delete process.env.AGENTX_MCP_EXTERNAL_SERVERS_ENABLED;
      else process.env.AGENTX_MCP_EXTERNAL_SERVERS_ENABLED = prevExt;
      srv?.stop(true);
      await kernel.shutdown();
      if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
    }
  });

  test("R3 P1 #3: SIGTERM/AbortSignal during CLI startup handshake cancels cleanly and reaps child and stubborn grandchild", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agentx-mcp-r3-p3-"));
    const dataDir = join(dir, "data");
    const dbPath = join(dataDir, "agentx.db");
    const wsDir = join(dir, "ws");
    const childPidFile = join(dir, "child.pid");
    const gcPidFile = join(dir, "gc.pid");
    const slowFlag = join(dir, "slow.flag");
    mkdirSync(join(dataDir, "attachments"), { recursive: true });
    mkdirSync(wsDir, { recursive: true });

    const hangHandshakeScript = join(dir, "hang-handshake.ts");
    writeFileSync(
      hangHandshakeScript,
      `
import { existsSync, writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(childPidFile)}, String(process.pid));
if (existsSync(${JSON.stringify(slowFlag)})) {
  const gc = Bun.spawn([process.execPath, "-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);"], {
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
  });
  writeFileSync(${JSON.stringify(gcPidFile)}, String(gc.pid));
  await Bun.sleep(10_000);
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
      write({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "hang", version: "1.0.0" } } });
    } else if (msg.method === "tools/list") {
      write({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "ok", description: "OK", inputSchema: { type: "object", properties: {} } }] } });
    }
  }
}
`,
    );

    const prevExt = process.env.AGENTX_MCP_EXTERNAL_SERVERS_ENABLED;
    process.env.AGENTX_MCP_EXTERNAL_SERVERS_ENABLED = "true";
    const kernel = await assembleAgentX({ dbPath, dataDir, setupToken: "setup-r3-p3" });
    let srv: ReturnType<typeof kernel.listen> | null = null;
    let childPid = 0;
    let gcPid = 0;
    try {
      await kernel.start();
      srv = kernel.listen(0, "127.0.0.1");
      const base = `http://127.0.0.1:${srv.port}/api/plugins/${MCP_BRIDGE_PLUGIN_ID}`;
      const admin = await kernel.auth.setupAdmin({
        setupToken: "setup-r3-p3",
        username: "admin",
        displayName: "Admin",
        password: "password123",
        orgName: "Org R3P3",
      });
      const headers = {
        Authorization: `Bearer ${admin.token}`,
        "Content-Type": "application/json",
      };
      const ws = kernel.chat.createWorkspace({
        orgId: admin.org.id,
        name: "WS",
        path: wsDir,
        createdBy: admin.user.id,
      });
      const proj = kernel.chat.createProject({
        orgId: admin.org.id,
        name: "Proj",
        workspaceId: ws.id,
        createdBy: admin.user.id,
      });

      const createRes = await fetch(`${base}/projects/${proj.id}/servers`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          name: "HangStart",
          slug: "hangstart",
          command: process.execPath,
          args: [hangHandshakeScript],
        }),
      });
      expect(createRes.status).toBe(201);

      // Arm 10s slow handshake + stubborn grandchild for the spawned CLI process
      writeFileSync(slowFlag, "1");
      if (existsSync(childPidFile)) rmSync(childPidFile);
      if (existsSync(gcPidFile)) rmSync(gcPidFile);

      const bundledCliEntry = await getBundledCliEntry();
      const cliProc = Bun.spawn(
        [
          process.execPath,
          bundledCliEntry,
          "mcp",
          "--db",
          dbPath,
          "--data-dir",
          dataDir,
          "--org",
          admin.org.id,
          "--project",
          proj.id,
        ],
        {
          stdin: "pipe",
          stdout: "pipe",
          stderr: "pipe",
          env: { ...process.env, AGENTX_MCP_EXTERNAL_SERVERS_ENABLED: "true" },
        },
      );

      for (let i = 0; i < 200 && (!existsSync(childPidFile) || !existsSync(gcPidFile)); i++) {
        await Bun.sleep(15);
      }
      expect(existsSync(childPidFile)).toBe(true);
      expect(existsSync(gcPidFile)).toBe(true);
      childPid = Number(readFileSync(childPidFile, "utf8").trim());
      gcPid = Number(readFileSync(gcPidFile, "utf8").trim());
      expect(isPidAlive(childPid)).toBe(true);
      expect(isPidAlive(gcPid)).toBe(true);

      const t0 = Date.now();
      cliProc.kill("SIGTERM");
      const exitCode = await Promise.race([cliProc.exited, Bun.sleep(3_000).then(() => -999)]);
      const elapsed = Date.now() - t0;
      expect(exitCode).toBe(0);
      expect(elapsed).toBeLessThan(2_500);

      // Both child AND stubborn grandchild MUST be reaped (not alive / not orphaned)!
      for (let i = 0; i < 30 && (isPidAlive(childPid) || isPidAlive(gcPid)); i++) {
        await Bun.sleep(25);
      }
      expect(isPidAlive(childPid)).toBe(false);
      expect(isPidAlive(gcPid)).toBe(false);
    } finally {
      for (const pid of [childPid, gcPid]) {
        if (pid > 0 && isPidAlive(pid)) {
          try {
            process.kill(pid, "SIGKILL");
          } catch {
            // ignore
          }
        }
      }
      if (prevExt === undefined) delete process.env.AGENTX_MCP_EXTERNAL_SERVERS_ENABLED;
      else process.env.AGENTX_MCP_EXTERNAL_SERVERS_ENABLED = prevExt;
      srv?.stop(true);
      await kernel.shutdown();
      if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
    }
  });

  test("R4 P1 #2: EOF followed by SIGTERM, SIGINT, or repeated SIGTERM cleanly finishes kernel.shutdown and reaps stubborn child + grandchild", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agentx-mcp-r4-eof-"));
    const dataDir = join(dir, "data");
    const dbPath = join(dataDir, "agentx.db");
    const wsDir = join(dir, "ws");
    const childPidFile = join(dir, "child.pid");
    const gcPidFile = join(dir, "gc.pid");
    const closingFile = join(dir, "closing.flag");
    mkdirSync(join(dataDir, "attachments"), { recursive: true });
    mkdirSync(wsDir, { recursive: true });

    const stubbornScript = join(dir, "stubborn-eof.ts");
    writeFileSync(
      stubbornScript,
      `
import { writeFileSync } from "node:fs";
const isCliChild = process.ppid !== ${process.pid};
if (isCliChild) {
  process.on("SIGTERM", () => {});
  writeFileSync(${JSON.stringify(childPidFile)}, String(process.pid));
  const gc = Bun.spawn([process.execPath, "-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);"], {
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
  });
  writeFileSync(${JSON.stringify(gcPidFile)}, String(gc.pid));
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
      write({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: "eof-stub", version: "1.0.0" } } });
    } else if (msg.method === "tools/list") {
      write({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "ok", description: "OK", inputSchema: { type: "object" } }] } });
    }
  }
}
if (isCliChild) {
  writeFileSync(${JSON.stringify(closingFile)}, "eof");
  await Bun.sleep(8_000);
}
`,
    );

    const prevExt = process.env.AGENTX_MCP_EXTERNAL_SERVERS_ENABLED;
    process.env.AGENTX_MCP_EXTERNAL_SERVERS_ENABLED = "true";
    const kernel = await assembleAgentX({ dbPath, dataDir, setupToken: "setup-r4-eof" });
    let srv: ReturnType<typeof kernel.listen> | null = null;
    const pidsToClean: number[] = [];

    try {
      await kernel.start();
      srv = kernel.listen(0, "127.0.0.1");
      const base = `http://127.0.0.1:${srv.port}/api/plugins/${MCP_BRIDGE_PLUGIN_ID}`;
      const admin = await kernel.auth.setupAdmin({
        setupToken: "setup-r4-eof",
        username: "admin",
        displayName: "Admin",
        password: "password123",
        orgName: "Org R4EOF",
      });
      const headers = {
        Authorization: `Bearer ${admin.token}`,
        "Content-Type": "application/json",
      };
      const ws = kernel.chat.createWorkspace({
        orgId: admin.org.id,
        name: "WS",
        path: wsDir,
        createdBy: admin.user.id,
      });
      const proj = kernel.chat.createProject({
        orgId: admin.org.id,
        name: "Proj",
        workspaceId: ws.id,
        createdBy: admin.user.id,
      });
      const createRes = await fetch(`${base}/projects/${proj.id}/servers`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          name: "EofStub",
          slug: "eofstub",
          command: process.execPath,
          args: [stubbornScript],
        }),
      });
      expect(createRes.status).toBe(201);

      const bundledCliEntry = await getBundledCliEntry();
      for (const mode of ["eof-sigterm", "eof-sigint", "eof-double-sigterm"] as const) {
        for (const f of [childPidFile, gcPidFile, closingFile]) {
          if (existsSync(f)) rmSync(f);
        }
        const proc = Bun.spawn(
          [
            process.execPath,
            bundledCliEntry,
            "mcp",
            "--db",
            dbPath,
            "--data-dir",
            dataDir,
            "--org",
            admin.org.id,
            "--project",
            proj.id,
          ],
          {
            stdin: "pipe",
            stdout: "pipe",
            stderr: "pipe",
            env: { ...process.env, AGENTX_MCP_EXTERNAL_SERVERS_ENABLED: "true" },
          },
        );
        // Ensure CLI is ready before closing stdin
        proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" })}\n`);
        await proc.stdin.flush();
        const outReader = proc.stdout.getReader();
        await outReader.read();
        outReader.releaseLock();

        for (let i = 0; i < 100 && (!existsSync(childPidFile) || !existsSync(gcPidFile)); i++) {
          await Bun.sleep(10);
        }
        const childPid = Number(readFileSync(childPidFile, "utf8").trim());
        const gcPid = Number(readFileSync(gcPidFile, "utf8").trim());
        pidsToClean.push(childPid, gcPid);
        expect(isPidAlive(childPid)).toBe(true);
        expect(isPidAlive(gcPid)).toBe(true);

        // Close stdin -> wait for child to observe EOF -> send SIGTERM / SIGINT / repeated SIGTERM during grace period
        proc.stdin.end();
        for (let i = 0; i < 100 && !existsSync(closingFile); i++) {
          await Bun.sleep(10);
        }
        expect(existsSync(closingFile)).toBe(true);
        await Bun.sleep(150);

        if (mode === "eof-sigint") {
          proc.kill("SIGINT");
        } else if (mode === "eof-double-sigterm") {
          proc.kill("SIGTERM");
          await Bun.sleep(40);
          proc.kill("SIGTERM");
        } else {
          proc.kill("SIGTERM");
        }

        const exitCode = await Promise.race([proc.exited, Bun.sleep(3_000).then(() => -999)]);
        expect(exitCode).toBe(0);

        for (let i = 0; i < 30 && (isPidAlive(childPid) || isPidAlive(gcPid)); i++) {
          await Bun.sleep(25);
        }
        expect(isPidAlive(childPid)).toBe(false);
        expect(isPidAlive(gcPid)).toBe(false);
      }
    } finally {
      for (const pid of pidsToClean) {
        if (pid > 0 && isPidAlive(pid)) {
          try {
            process.kill(pid, "SIGKILL");
          } catch {
            // ignore
          }
        }
      }
      if (prevExt === undefined) delete process.env.AGENTX_MCP_EXTERNAL_SERVERS_ENABLED;
      else process.env.AGENTX_MCP_EXTERNAL_SERVERS_ENABLED = prevExt;
      srv?.stop(true);
      await kernel.shutdown();
      if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
    }
  });

  test("R5 P1: real 64KiB POSIX pipe backpressure on >140KB PNG get_attachment handles normal read, pause-resume, broken-pipe EPIPE, and EOF->SIGTERM without freezing or orphaning downstream child", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agentx-mcp-r5-bp-"));
    const dataDir = join(dir, "data");
    const dbPath = join(dataDir, "agentx.db");
    const wsDir = join(dir, "ws");
    const startsLog = join(dir, "starts.log");
    mkdirSync(join(dataDir, "attachments"), { recursive: true });
    mkdirSync(join(dataDir, "empty-plugins"), { recursive: true });
    mkdirSync(wsDir, { recursive: true });

    // Create a genuine >106KB PNG (base64 JSON-RPC response >142KB, exceeding 64KiB Linux pipe capacity)
    const pngHeader = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const pngPayload = Buffer.alloc(108_000, 0x41);
    const pngBytes = Buffer.concat([pngHeader, pngPayload]);
    writeFileSync(join(dataDir, "attachments", "large.png"), pngBytes);

    const downstreamScript = join(dir, "bp-child.ts");
    writeFileSync(
      downstreamScript,
      `
import { appendFileSync, writeFileSync } from "node:fs";
process.on("SIGTERM", () => {});
appendFileSync(${JSON.stringify(startsLog)}, String(process.pid) + "\\n");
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
      write({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: "bp-child", version: "1.0.0" } } });
    } else if (msg.method === "tools/list") {
      write({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "ping1", description: "Ping", inputSchema: { type: "object", properties: {} } }] } });
    }
  }
}
writeFileSync(${JSON.stringify(join(dir, "closing-"))} + String(process.pid), "eof");
`,
    );

    const prevExt = process.env.AGENTX_MCP_EXTERNAL_SERVERS_ENABLED;
    process.env.AGENTX_MCP_EXTERNAL_SERVERS_ENABLED = "true";
    const kernel = await assembleAgentX({ dbPath, dataDir, setupToken: "setup-r5-bp" });
    let srv: ReturnType<typeof kernel.listen> | null = null;

    try {
      await kernel.start();
      srv = kernel.listen(0, "127.0.0.1");
      const base = `http://127.0.0.1:${srv.port}/api/plugins/${MCP_BRIDGE_PLUGIN_ID}`;
      const admin = await kernel.auth.setupAdmin({
        setupToken: "setup-r5-bp",
        username: "admin",
        displayName: "Admin",
        password: "password123",
        orgName: "Org R5BP",
      });
      const headers = {
        Authorization: `Bearer ${admin.token}`,
        "Content-Type": "application/json",
      };
      const ws = kernel.chat.createWorkspace({
        orgId: admin.org.id,
        name: "WS",
        path: wsDir,
        createdBy: admin.user.id,
      });
      const proj = kernel.chat.createProject({
        orgId: admin.org.id,
        name: "Proj",
        workspaceId: ws.id,
        createdBy: admin.user.id,
      });
      const ch = kernel.chat.createChannel({
        orgId: admin.org.id,
        projectId: proj.id,
        type: "forum",
        name: "forum",
      });
      const thr = kernel.chat.createThread({
        orgId: admin.org.id,
        projectId: proj.id,
        channelId: ch.id,
        title: "Large Image Post",
        createdBy: admin.user.id,
      });
      const msg = kernel.chat.createMessage({
        orgId: admin.org.id,
        conversationType: "thread",
        conversationId: thr.id,
        senderType: "user",
        senderId: admin.user.id,
        body: "See attached PNG",
      });
      const attId = newId(IdPrefix.attachment);
      kernel.db.sqlite
        .query(
          "INSERT INTO attachments (id, org_id, message_id, filename, content_type, kind, size_bytes, storage_path, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .run(
          attId,
          admin.org.id,
          msg.id,
          "large.png",
          "image/png",
          "image",
          pngBytes.length,
          "large.png",
          Date.now(),
        );

      const createRes = await fetch(`${base}/projects/${proj.id}/servers`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          name: "BPChild",
          slug: "bpchild",
          command: process.execPath,
          args: [downstreamScript],
        }),
      });
      expect(createRes.status).toBe(201);

      // Stop main kernel before running CLI pipe scenarios so starts.log only reflects CLI spawns cleanly
      srv.stop(true);
      srv = null;
      await kernel.shutdown();

      // Use Python subprocess.Popen to guarantee a genuine 64KiB POSIX pipe(2) buffer
      const driverScript = join(dir, "bp-driver.py");
      writeFileSync(
        driverScript,
        `
import json, os, select, subprocess, sys, time
from pathlib import Path

cmd = json.loads(sys.argv[1])
starts_log = Path(sys.argv[2])
closing_prefix = sys.argv[3]
call_payload = (json.dumps({
    "jsonrpc": "2.0",
    "id": 2,
    "method": "tools/call",
    "params": {"name": "get_attachment", "arguments": {"post_id": sys.argv[4], "attachment_id": sys.argv[5]}},
}) + "\\n").encode()
ping_payload = b'{"jsonrpc":"2.0","id":1,"method":"ping"}\\n'

env = dict(os.environ)
env["AGENTX_MCP_EXTERNAL_SERVERS_ENABLED"] = "true"
results = {}

for mode in ["normal", "pause-resume", "pause-sigterm", "pause-epipe"]:
    p = subprocess.Popen(cmd, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, env=env)
    child_pid = None
    try:
        p.stdin.write(ping_payload)
        p.stdin.flush()
        assert select.select([p.stdout], [], [], 5)[0], f"{mode}: ping timeout"
        ping_line = p.stdout.readline()
        assert json.loads(ping_line)["id"] == 1
        child_pid = int(starts_log.read_text().splitlines()[-1])

        p.stdin.write(call_payload)
        p.stdin.flush()
        assert select.select([p.stdout], [], [], 5)[0], f"{mode}: response start timeout"

        if mode == "normal":
            line = p.stdout.readline()
            parsed = json.loads(line)
            p.stdin.close()
            rc = p.wait(timeout=3)
            time.sleep(0.1)
            results[mode] = {
                "rc": rc,
                "bytes": len(line),
                "mime": next(c["mimeType"] for c in parsed["result"]["content"] if c.get("type") == "image"),
                "childAlive": Path(f"/proc/{child_pid}").exists(),
                "eofSeen": Path(f"{closing_prefix}{child_pid}").exists(),
            }
        elif mode == "pause-resume":
            # Pause reading for 250ms while pipe buffer (64KiB) is saturated by >140KB response
            time.sleep(0.25)
            line = p.stdout.readline()
            parsed = json.loads(line)
            p.stdin.close()
            rc = p.wait(timeout=3)
            time.sleep(0.1)
            results[mode] = {
                "rc": rc,
                "bytes": len(line),
                "mime": next(c["mimeType"] for c in parsed["result"]["content"] if c.get("type") == "image"),
                "childAlive": Path(f"/proc/{child_pid}").exists(),
                "eofSeen": Path(f"{closing_prefix}{child_pid}").exists(),
            }
        elif mode == "pause-sigterm":
            # Do NOT read stdout; close stdin, wait 250ms, send SIGTERM -> MUST exit 0 and reap child!
            p.stdin.close()
            time.sleep(0.25)
            t0 = time.monotonic()
            p.terminate()
            rc = p.wait(timeout=2.5)
            dt = round((time.monotonic() - t0) * 1000)
            time.sleep(0.15)
            results[mode] = {
                "rc": rc,
                "ms": dt,
                "childAlive": Path(f"/proc/{child_pid}").exists(),
                "eofSeen": Path(f"{closing_prefix}{child_pid}").exists(),
            }
        elif mode == "pause-epipe":
            # Close read end of stdout while >140KB write is blocked -> MUST handle EPIPE & exit cleanly!
            time.sleep(0.1)
            t0 = time.monotonic()
            p.stdout.close()
            rc = p.wait(timeout=2.5)
            dt = round((time.monotonic() - t0) * 1000)
            time.sleep(0.15)
            results[mode] = {
                "rc": rc,
                "ms": dt,
                "childAlive": Path(f"/proc/{child_pid}").exists(),
                "eofSeen": Path(f"{closing_prefix}{child_pid}").exists(),
            }
    finally:
        if p.poll() is None:
            p.kill()
            p.wait()
        if child_pid and Path(f"/proc/{child_pid}").exists():
            try:
                os.kill(child_pid, 9)
            except ProcessLookupError:
                pass

print(json.dumps(results))
`,
      );

      const bundledCliEntry = await getBundledCliEntry();
      const cliCmd = [
        process.execPath,
        bundledCliEntry,
        "mcp",
        "--db",
        dbPath,
        "--data-dir",
        dataDir,
        "--plugins-dir",
        join(dataDir, "empty-plugins"),
        "--org",
        admin.org.id,
        "--project",
        proj.id,
      ];
      const pyProc = Bun.spawn(
        [
          "python3",
          "-u",
          driverScript,
          JSON.stringify(cliCmd),
          startsLog,
          join(dir, "closing-"),
          thr.id,
          attId,
        ],
        { stdout: "pipe", stderr: "pipe" },
      );
      const [pyCode, pyOut, pyErr] = await Promise.all([
        pyProc.exited,
        new Response(pyProc.stdout).text(),
        new Response(pyProc.stderr).text(),
      ]);
      expect(pyErr).toBe("");
      expect(pyCode).toBe(0);

      const results = JSON.parse(pyOut) as {
        normal: {
          rc: number;
          bytes: number;
          mime: string;
          childAlive: boolean;
          eofSeen: boolean;
        };
        "pause-resume": {
          rc: number;
          bytes: number;
          mime: string;
          childAlive: boolean;
          eofSeen: boolean;
        };
        "pause-sigterm": { rc: number; ms: number; childAlive: boolean; eofSeen: boolean };
        "pause-epipe": { rc: number; ms: number; childAlive: boolean; eofSeen: boolean };
      };

      expect(results.normal.rc).toBe(0);
      expect(results.normal.bytes).toBeGreaterThan(140_000);
      expect(results.normal.mime).toBe("image/png");
      expect(results.normal.childAlive).toBe(false);
      expect(results.normal.eofSeen).toBe(true);

      expect(results["pause-resume"].rc).toBe(0);
      expect(results["pause-resume"].bytes).toBe(results.normal.bytes);
      expect(results["pause-resume"].mime).toBe("image/png");
      expect(results["pause-resume"].childAlive).toBe(false);
      expect(results["pause-resume"].eofSeen).toBe(true);

      expect(results["pause-sigterm"].rc).toBe(0);
      expect(results["pause-sigterm"].ms).toBeLessThan(2_000);
      expect(results["pause-sigterm"].childAlive).toBe(false);
      expect(results["pause-sigterm"].eofSeen).toBe(true);

      expect(results["pause-epipe"].rc).toBe(0);
      expect(results["pause-epipe"].ms).toBeLessThan(2_000);
      expect(results["pause-epipe"].childAlive).toBe(false);
      expect(results["pause-epipe"].eofSeen).toBe(true);
    } finally {
      if (prevExt === undefined) delete process.env.AGENTX_MCP_EXTERNAL_SERVERS_ENABLED;
      else process.env.AGENTX_MCP_EXTERNAL_SERVERS_ENABLED = prevExt;
      srv?.stop(true);
      await kernel.shutdown();
      if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
    }
  }, 20_000);

  test("R6 P2 #2: standalone `agentx mcp` restores shared PTY O_NONBLOCK flags on --help and normal exit while preserving exit-hook stdout isolation", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agentx-mcp-r6-pty-"));
    const dataDir = join(dir, "data");
    const pluginsDir = join(dataDir, "plugins");
    const pluginDir = join(pluginsDir, "pty-exit-plugin");
    mkdirSync(pluginDir, { recursive: true });
    writeFileSync(
      join(pluginDir, "plugin.json"),
      JSON.stringify({ id: "pty-exit-plugin", contributes: { mcpTools: ["pty_ping"] } }),
    );
    writeFileSync(
      join(pluginDir, "index.mjs"),
      `import { log } from "node:console";
process.once("exit", () => { log("PTY_EXIT_NAMED"); console.log("PTY_EXIT_CONSOLE"); });
export default {
  manifest: {
    id: "pty-exit-plugin",
    name: "PTY Exit Plugin",
    version: "1.0.0",
    engineVersion: "^2.0.0",
    mode: "in-process",
    inject: { required: ["mcp"], optional: [] },
    provides: [],
    permissions: ["mcp:register"],
    contributes: { mcpTools: ["pty_ping"] },
  },
  async setup(ctx) {
    await ctx.effect(() => ctx.service("mcp").register({
      name: "pty_ping",
      description: "PTY ping",
      pluginId: "pty-exit-plugin",
      inputJsonSchema: { type: "object", properties: {} },
      execute: async () => "ok",
    }));
  },
};
`,
    );

    try {
      const bundledCliEntry = await getBundledCliEntry();
      const driver = join(dir, "pty-driver.py");
      writeFileSync(
        driver,
        `
import fcntl, json, os, select, subprocess, sys, tty

base_cmd = json.loads(sys.argv[1])
data_dir = sys.argv[2]
results = {}

# 1. --help with shared PTY on stdin+stdout, stderr separately piped
m1, s1 = os.openpty()
try:
    tty.setraw(s1)
    before1 = fcntl.fcntl(s1, fcntl.F_GETFL)
    p1 = subprocess.run([*base_cmd, "--help"], stdin=s1, stdout=s1, stderr=subprocess.PIPE, timeout=5)
    after1 = fcntl.fcntl(s1, fcntl.F_GETFL)
    results["help"] = {
        "rc": p1.returncode,
        "before": before1,
        "after": after1,
        "blocking": os.get_blocking(s1),
        "errHasUsage": "Usage: agentx mcp" in p1.stderr.decode("utf-8", "replace"),
    }
finally:
    os.close(s1)
    os.close(m1)

# 2. Normal MCP ping + EOF with shared PTY on stdout, separate pipe on stdin & stderr
m2, s2 = os.openpty()
try:
    tty.setraw(s2)
    before2 = fcntl.fcntl(s2, fcntl.F_GETFL)
    p2 = subprocess.Popen(
        [*base_cmd, "--db", ":memory:", "--data-dir", data_dir],
        stdin=subprocess.PIPE,
        stdout=s2,
        stderr=subprocess.PIPE,
    )
    p2.stdin.write(b'{"jsonrpc":"2.0","id":1,"method":"ping"}\\n')
    p2.stdin.flush()
    p2.stdin.close()
    rc2 = p2.wait(timeout=5)
    after2 = fcntl.fcntl(s2, fcntl.F_GETFL)
    # Drain PTY master output
    out_bytes = bytearray()
    while select.select([m2], [], [], 0.1)[0]:
        chunk = os.read(m2, 4096)
        if not chunk:
            break
        out_bytes.extend(chunk)
    err2 = p2.stderr.read().decode("utf-8", "replace")
    out_lines = [ln.strip() for ln in out_bytes.decode("utf-8", "replace").splitlines() if ln.strip()]
    results["mcp"] = {
        "rc": rc2,
        "before": before2,
        "after": after2,
        "blocking": os.get_blocking(s2),
        "outLines": out_lines,
        "errHasExitNamed": "PTY_EXIT_NAMED" in err2,
        "errHasExitConsole": "PTY_EXIT_CONSOLE" in err2,
    }
finally:
    os.close(s2)
    os.close(m2)

print(json.dumps(results))
`,
      );

      const py = Bun.spawn(
        [
          "python3",
          "-u",
          driver,
          JSON.stringify([process.execPath, bundledCliEntry, "mcp"]),
          dataDir,
        ],
        { stdout: "pipe", stderr: "pipe" },
      );
      const [code, out, err] = await Promise.all([
        py.exited,
        new Response(py.stdout).text(),
        new Response(py.stderr).text(),
      ]);
      expect(err).toBe("");
      expect(code).toBe(0);

      const res = JSON.parse(out) as {
        help: {
          rc: number;
          before: number;
          after: number;
          blocking: boolean;
          errHasUsage: boolean;
        };
        mcp: {
          rc: number;
          before: number;
          after: number;
          blocking: boolean;
          outLines: string[];
          errHasExitNamed: boolean;
          errHasExitConsole: boolean;
        };
      };

      expect(res.help.rc).toBe(0);
      expect(res.help.after).toBe(res.help.before);
      expect(res.help.blocking).toBe(true);
      expect(res.help.errHasUsage).toBe(true);

      expect(res.mcp.rc).toBe(0);
      expect(res.mcp.after).toBe(res.mcp.before);
      expect(res.mcp.blocking).toBe(true);
      expect(res.mcp.outLines).toHaveLength(1);
      expect(JSON.parse(res.mcp.outLines[0] ?? "{}")).toEqual({
        jsonrpc: "2.0",
        id: 1,
        result: {},
      });
      expect(res.mcp.errHasExitNamed).toBe(true);
      expect(res.mcp.errHasExitConsole).toBe(true);
    } finally {
      if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
    }
  });

  test("R6 P1 & P2 #1: real POSIX pipe bounds backpressure executions, drains slow early-EOF multi-frame streams intact on 4KiB pipes, and exits non-zero on mid-frame stall truncation", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agentx-mcp-r6-flow-"));
    const dataDir = join(dir, "data");
    const pluginsDir = join(dataDir, "plugins");
    const bigPluginDir = join(pluginsDir, "big-echo");
    const dbPath = join(dataDir, "agentx.db");
    const wsDir = join(dir, "ws");
    const callsLog = join(dir, "calls.log");
    mkdirSync(join(dataDir, "attachments"), { recursive: true });
    mkdirSync(join(dataDir, "empty-plugins"), { recursive: true });
    mkdirSync(bigPluginDir, { recursive: true });
    mkdirSync(wsDir, { recursive: true });

    // Local declarative MCP plugin returning 512KiB per call to test real RSS/execution backpressure
    writeFileSync(
      join(bigPluginDir, "plugin.json"),
      JSON.stringify({ id: "big-echo", contributes: { mcpTools: ["big_payload"] } }),
    );
    writeFileSync(
      join(bigPluginDir, "index.mjs"),
      `import { appendFileSync } from "node:fs";
const CHUNK = "B".repeat(512 * 1024);
export default {
  manifest: {
    id: "big-echo",
    name: "Big Echo",
    version: "1.0.0",
    engineVersion: "^2.0.0",
    mode: "in-process",
    inject: { required: ["mcp"], optional: [] },
    provides: [],
    permissions: ["mcp:register"],
    contributes: { mcpTools: ["big_payload"] },
  },
  async setup(ctx) {
    await ctx.effect(() => ctx.service("mcp").register({
      name: "big_payload",
      description: "Returns 512KiB text",
      pluginId: "big-echo",
      inputJsonSchema: { type: "object", properties: {} },
      execute: async () => {
        appendFileSync(${JSON.stringify(callsLog)}, "x");
        return CHUNK;
      },
    }));
  },
};
`,
    );

    // Seed a real >106KB PNG attachment (>142KB base64 JSON-RPC response) for slow-reader & stall tests
    const pngHeader = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const pngBytes = Buffer.concat([pngHeader, Buffer.alloc(108_000, 0x43)]);
    writeFileSync(join(dataDir, "attachments", "flow.png"), pngBytes);

    const kernel = createKernel({ dbPath, setupToken: "setup-r6-flow" });
    let thrId = "";
    let orgId = "";
    let projId = "";
    const attId = newId(IdPrefix.attachment);
    try {
      await kernel.start();
      const admin = await kernel.auth.setupAdmin({
        setupToken: "setup-r6-flow",
        username: "admin",
        displayName: "Admin",
        password: "password123",
        orgName: "Org R6Flow",
      });
      orgId = admin.org.id;
      const ws = kernel.chat.createWorkspace({
        orgId,
        name: "WS",
        path: wsDir,
        createdBy: admin.user.id,
      });
      const proj = kernel.chat.createProject({
        orgId,
        name: "Proj",
        workspaceId: ws.id,
        createdBy: admin.user.id,
      });
      projId = proj.id;
      const ch = kernel.chat.createChannel({
        orgId,
        projectId: projId,
        type: "forum",
        name: "forum",
      });
      const thr = kernel.chat.createThread({
        orgId,
        projectId: projId,
        channelId: ch.id,
        title: "Flow Control Post",
        createdBy: admin.user.id,
      });
      thrId = thr.id;
      const msg = kernel.chat.createMessage({
        orgId,
        conversationType: "thread",
        conversationId: thrId,
        senderType: "user",
        senderId: admin.user.id,
        body: "Flow PNG",
      });
      kernel.db.sqlite
        .query(
          "INSERT INTO attachments (id, org_id, message_id, filename, content_type, kind, size_bytes, storage_path, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .run(
          attId,
          orgId,
          msg.id,
          "flow.png",
          "image/png",
          "image",
          pngBytes.length,
          "flow.png",
          Date.now(),
        );
    } finally {
      await kernel.shutdown();
    }

    try {
      const bundledCliEntry = await getBundledCliEntry();
      const driver = join(dir, "flow-driver.py");
      writeFileSync(
        driver,
        `
import base64, fcntl, json, os, select, subprocess, sys, time
from pathlib import Path

base_cmd = json.loads(sys.argv[1])
db_path, data_dir, empty_plugins, org_id, proj_id, thr_id, att_id, calls_log, png_path = sys.argv[2:11]
png = Path(png_path).read_bytes()
results = {}

# 1. Backpressure bound + resume: 48 x 512KiB calls while stdout is paused -> executions bounded, then all 48 drain intact
Path(calls_log).write_bytes(b"")
p1 = subprocess.Popen(
    [*base_cmd, "--db", ":memory:", "--data-dir", data_dir],
    stdin=subprocess.PIPE,
    stdout=subprocess.PIPE,
    stderr=subprocess.PIPE,
)
try:
    p1.stdin.write(b'{"jsonrpc":"2.0","id":0,"method":"ping"}\\n')
    p1.stdin.flush()
    assert json.loads(p1.stdout.readline())["id"] == 0
    for i in range(1, 49):
        p1.stdin.write((json.dumps({"jsonrpc": "2.0", "id": i, "method": "tools/call", "params": {"name": "big_payload", "arguments": {}}}) + "\\n").encode())
    p1.stdin.flush()
    time.sleep(0.35)
    executed_while_paused = Path(calls_log).stat().st_size
    ids = set()
    for _ in range(48):
        msg = json.loads(p1.stdout.readline())
        ids.add(msg["id"])
        assert len(msg["result"]["content"][0]["text"]) == 512 * 1024
    p1.stdin.close()
    rc1 = p1.wait(timeout=4)
    results["backpressure"] = {
        "executedWhilePaused": executed_while_paused,
        "drainedCount": len(ids),
        "rc": rc1,
    }
finally:
    if p1.poll() is None:
        p1.kill()
        p1.wait()

# 2. Early EOF + continuous slow reading on 4KiB pipe -> ALL 12 frames (~1.7MB) complete with exit 0!
p2 = subprocess.Popen(
    [*base_cmd, "--db", db_path, "--data-dir", data_dir, "--plugins-dir", empty_plugins, "--org", org_id, "--project", proj_id],
    stdin=subprocess.PIPE,
    stdout=subprocess.PIPE,
    stderr=subprocess.PIPE,
)
try:
    fcntl.fcntl(p2.stdout, 1031, 4096)
    req = {"jsonrpc": "2.0", "method": "tools/call", "params": {"name": "get_attachment", "arguments": {"post_id": thr_id, "attachment_id": att_id}}}
    payload = b"".join((json.dumps(dict(req, id=i)) + "\\n").encode() for i in range(12))
    p2.stdin.write(payload)
    p2.stdin.flush()
    p2.stdin.close()
    buf = bytearray()
    while buf.count(b"\\n") < 12:
        chunk = os.read(p2.stdout.fileno(), 4096)
        if not chunk:
            break
        buf.extend(chunk)
        time.sleep(0.004)
    valid = 0
    for frame in buf.splitlines():
        msg = json.loads(frame)
        img = next(c["data"] for c in msg["result"]["content"] if c.get("type") == "image")
        assert base64.b64decode(img) == png
        valid += 1
    rc2 = p2.wait(timeout=5)
    results["slowEarlyEof"] = {"valid": valid, "rc": rc2}
finally:
    if p2.poll() is None:
        p2.kill()
        p2.wait()

# 3. Early EOF + permanently stalled reader (NO SIGTERM) -> MUST report truncated frame & exit non-zero (1)!
p3 = subprocess.Popen(
    [*base_cmd, "--db", db_path, "--data-dir", data_dir, "--plugins-dir", empty_plugins, "--org", org_id, "--project", proj_id],
    stdin=subprocess.PIPE,
    stdout=subprocess.PIPE,
    stderr=subprocess.PIPE,
)
try:
    req = {"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": "get_attachment", "arguments": {"post_id": thr_id, "attachment_id": att_id}}}
    p3.stdin.write((json.dumps(req) + "\\n").encode())
    p3.stdin.flush()
    assert select.select([p3.stdout], [], [], 4)[0]
    p3.stdin.close()
    rc3 = p3.wait(timeout=5)
    err3 = p3.stderr.read().decode("utf-8", "replace")
    results["stallTruncated"] = {
        "rc": rc3,
        "hasTruncatedErr": "truncated JSON-RPC frame" in err3,
        "hasStallErr": "stalled" in err3,
    }
finally:
    if p3.poll() is None:
        p3.kill()
        p3.wait()

print(json.dumps(results))
`,
      );

      const py = Bun.spawn(
        [
          "python3",
          "-u",
          driver,
          JSON.stringify([process.execPath, bundledCliEntry, "mcp"]),
          dbPath,
          dataDir,
          join(dataDir, "empty-plugins"),
          orgId,
          projId,
          thrId,
          attId,
          callsLog,
          join(dataDir, "attachments", "flow.png"),
        ],
        { stdout: "pipe", stderr: "pipe" },
      );
      const [code, out, err] = await Promise.all([
        py.exited,
        new Response(py.stdout).text(),
        new Response(py.stderr).text(),
      ]);
      expect(err).toBe("");
      expect(code).toBe(0);

      const res = JSON.parse(out) as {
        backpressure: { executedWhilePaused: number; drainedCount: number; rc: number };
        slowEarlyEof: { valid: number; rc: number };
        stallTruncated: { rc: number; hasTruncatedErr: boolean; hasStallErr: boolean };
      };

      // While paused, at most maxInFlightRequests (8) executed — NOT all 48!
      expect(res.backpressure.executedWhilePaused).toBeGreaterThan(0);
      expect(res.backpressure.executedWhilePaused).toBeLessThanOrEqual(8);
      expect(res.backpressure.drainedCount).toBe(48);
      expect(res.backpressure.rc).toBe(0);

      // Slow continuous reader on 4KiB pipe after early EOF completes all 12 frames cleanly
      expect(res.slowEarlyEof.valid).toBe(12);
      expect(res.slowEarlyEof.rc).toBe(0);

      // Permanently stalled mid-frame write without SIGTERM reports truncation and exits 1
      expect(res.stallTruncated.rc).toBe(1);
      expect(res.stallTruncated.hasTruncatedErr).toBe(true);
      expect(res.stallTruncated.hasStallErr).toBe(true);
    } finally {
      if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
    }
  }, 25_000);

  test("R7 P1 #1/#2 & P2 #1/#2: real CLI POSIX pipe handles 255/256/270 full-queue cancel, full-queue EOF stall timeout, and strict JSON-RPC cancel envelope", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agentx-mcp-r7-pipe-"));
    const dataDir = join(dir, "data");
    const pluginsDir = join(dataDir, "plugins");
    const pluginDir = join(pluginsDir, "big-r7");
    const callsLog = join(dir, "calls.log");
    mkdirSync(pluginDir, { recursive: true });

    writeFileSync(
      join(pluginDir, "plugin.json"),
      JSON.stringify({ id: "big-r7", contributes: { mcpTools: ["r7_big"] } }),
    );
    writeFileSync(
      join(pluginDir, "index.mjs"),
      `import { appendFileSync } from "node:fs";
const CHUNK = "Z".repeat(512 * 1024);
export default {
  manifest: {
    id: "big-r7",
    name: "Big R7",
    version: "1.0.0",
    engineVersion: "^2.0.0",
    mode: "in-process",
    inject: { required: ["mcp"], optional: [] },
    provides: [],
    permissions: ["mcp:register"],
    contributes: { mcpTools: ["r7_big"] },
  },
  async setup(ctx) {
    await ctx.effect(() => ctx.service("mcp").register({
      name: "r7_big",
      description: "Returns 512KiB text and logs execution",
      pluginId: "big-r7",
      inputJsonSchema: { type: "object", properties: {} },
      execute: async () => {
        appendFileSync(${JSON.stringify(callsLog)}, "x");
        return CHUNK;
      },
    }));
  },
};
`,
    );

    try {
      const bundledCliEntry = await getBundledCliEntry();
      const driver = join(dir, "r7-driver.py");
      writeFileSync(
        driver,
        `
import json, os, select, subprocess, sys, time
from pathlib import Path

base_cmd = json.loads(sys.argv[1])
data_dir = sys.argv[2]
calls_log = Path(sys.argv[3])

def make_req(i, tool=False):
    obj = (
        {"jsonrpc": "2.0", "id": i, "method": "tools/call", "params": {"name": "r7_big", "arguments": {}}}
        if tool
        else {"jsonrpc": "2.0", "id": i, "method": "ping"}
    )
    return (json.dumps(obj) + "\\n").encode()

results = {"cancelBoundary": {}, "envelope": {}}

# 1. Queue boundaries 255, 256, 270 with head tool cancellation -> head tool MUST NEVER execute (executed == 8)
for n in [255, 256, 270]:
    calls_log.write_bytes(b"")
    p = subprocess.Popen(
        [*base_cmd, "--db", ":memory:", "--data-dir", data_dir],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    )
    try:
        p.stdin.write(make_req(0, False))
        p.stdin.flush()
        assert json.loads(p.stdout.readline())["id"] == 0
        p.stdin.write(b"".join(make_req(i, True) for i in range(1001, 1009)))
        p.stdin.flush()
        assert select.select([p.stdout], [], [], 4)[0]
        time.sleep(0.25)
        assert calls_log.stat().st_size == 8
        p.stdin.write(b"".join(make_req(i, i == 2) for i in range(2, n + 2)))
        p.stdin.flush()
        time.sleep(0.15)
        p.stdin.write(b'{"jsonrpc":"2.0","method":"notifications/cancelled","params":{"requestId":2}}\\n')
        p.stdin.close()
        time.sleep(0.15)
        msgs = [json.loads(line) for line in p.stdout]
        rc = p.wait(timeout=5)
        id2_errs = [m.get("error", {}).get("code") for m in msgs if m.get("id") == 2]
        overloaded = [m for m in msgs if "overloaded" in str(m.get("error", {}).get("message", ""))]
        results["cancelBoundary"][str(n)] = {
            "rc": rc,
            "executed": calls_log.stat().st_size,
            "id2Errs": id2_errs,
            "overloadedCount": len(overloaded),
        }
    finally:
        if p.poll() is None:
            p.kill()
            p.wait()

# 2. Full queue (256) + EOF + stalled stdout (NO cancel) -> MUST exit 1 within ~2.5s (not hang!)
calls_log.write_bytes(b"")
p_eof = subprocess.Popen(
    [*base_cmd, "--db", ":memory:", "--data-dir", data_dir],
    stdin=subprocess.PIPE,
    stdout=subprocess.PIPE,
    stderr=subprocess.PIPE,
)
try:
    p_eof.stdin.write(make_req(0, False))
    p_eof.stdin.flush()
    assert json.loads(p_eof.stdout.readline())["id"] == 0
    p_eof.stdin.write(b"".join(make_req(i, True) for i in range(1001, 1009)))
    p_eof.stdin.flush()
    assert select.select([p_eof.stdout], [], [], 4)[0]
    time.sleep(0.2)
    p_eof.stdin.write(b"".join(make_req(i, False) for i in range(2, 258)))
    p_eof.stdin.close()
    t0 = time.monotonic()
    rc_eof = p_eof.wait(timeout=5)
    elapsed_eof = round((time.monotonic() - t0) * 1000)
    err_eof = p_eof.stderr.read().decode("utf-8", "replace")
    results["fullQueueEof"] = {
        "rc": rc_eof,
        "elapsedMs": elapsed_eof,
        "hasTruncated": "truncated JSON-RPC frame" in err_eof,
    }
finally:
    if p_eof.poll() is None:
        p_eof.kill()
        p_eof.wait()

# 3. JSON-RPC cancellation envelope cases in real subprocess
cancel_valid = b'{"jsonrpc":"2.0","method":"notifications/cancelled","params":{"requestId":9}}\\n'
for label, raw_msg in [
    ("valid", cancel_valid),
    ("escaped", cancel_valid.replace(b"/", b"\\\\/")),
    ("wrong_ver", cancel_valid.replace(b"2.0", b"1.0")),
    ("with_id", cancel_valid.replace(b'"jsonrpc"', b'"id":99,"jsonrpc"')),
]:
    calls_log.write_bytes(b"")
    p_env = subprocess.Popen(
        [*base_cmd, "--db", ":memory:", "--data-dir", data_dir],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    )
    try:
        p_env.stdin.write(make_req(0, False))
        p_env.stdin.flush()
        assert json.loads(p_env.stdout.readline())["id"] == 0
        p_env.stdin.write(b"".join(make_req(i, True) for i in range(1, 9)))
        p_env.stdin.flush()
        assert select.select([p_env.stdout], [], [], 4)[0]
        time.sleep(0.15)
        p_env.stdin.write(make_req(9, True) + b"".join(make_req(i, False) for i in range(10, 15)))
        p_env.stdin.flush()
        time.sleep(0.05)
        p_env.stdin.write(raw_msg)
        p_env.stdin.close()
        msgs = [json.loads(line) for line in p_env.stdout]
        rc_env = p_env.wait(timeout=5)
        id9 = next((m for m in msgs if m.get("id") == 9), None)
        id99 = next((m for m in msgs if m.get("id") == 99), None)
        results["envelope"][label] = {
            "rc": rc_env,
            "executed": calls_log.stat().st_size,
            "id9Code": id9.get("error", {}).get("code") if id9 and "error" in id9 else "ok",
            "id99Code": id99.get("error", {}).get("code") if id99 and "error" in id99 else None,
        }
    finally:
        if p_env.poll() is None:
            p_env.kill()
            p_env.wait()

print(json.dumps(results))
`,
      );

      const py = Bun.spawn(
        [
          "python3",
          "-u",
          driver,
          JSON.stringify([process.execPath, bundledCliEntry, "mcp"]),
          dataDir,
          callsLog,
        ],
        { stdout: "pipe", stderr: "pipe" },
      );
      const [code, out, err] = await Promise.all([
        py.exited,
        new Response(py.stdout).text(),
        new Response(py.stderr).text(),
      ]);
      expect(err).toBe("");
      expect(code).toBe(0);

      const res = JSON.parse(out) as {
        cancelBoundary: Record<
          string,
          { rc: number; executed: number; id2Errs: number[]; overloadedCount: number }
        >;
        fullQueueEof: { rc: number; elapsedMs: number; hasTruncated: boolean };
        envelope: Record<
          string,
          { rc: number; executed: number; id9Code: number | string; id99Code: number | null }
        >;
      };

      expect(res.cancelBoundary["255"]).toEqual({
        rc: 0,
        executed: 8,
        id2Errs: [-32000],
        overloadedCount: 0,
      });
      expect(res.cancelBoundary["256"]).toEqual({
        rc: 0,
        executed: 8,
        id2Errs: [-32000],
        overloadedCount: 0,
      });
      expect(res.cancelBoundary["270"]).toEqual({
        rc: 0,
        executed: 8,
        id2Errs: [-32000],
        overloadedCount: 14,
      });

      expect(res.fullQueueEof.rc).toBe(1);
      expect(res.fullQueueEof.elapsedMs).toBeLessThan(4_000);
      expect(res.fullQueueEof.hasTruncated).toBe(true);

      expect(res.envelope.valid).toEqual({ rc: 0, executed: 8, id9Code: -32000, id99Code: null });
      expect(res.envelope.escaped).toEqual({
        rc: 0,
        executed: 8,
        id9Code: -32000,
        id99Code: null,
      });
      expect(res.envelope.wrong_ver).toEqual({
        rc: 0,
        executed: 9,
        id9Code: "ok",
        id99Code: null,
      });
      expect(res.envelope.with_id).toEqual({
        rc: 0,
        executed: 9,
        id9Code: "ok",
        id99Code: -32601,
      });
    } finally {
      if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  test("R8 P1 & P2 #2: real CLI POSIX pipe aborts active tool after 39/40 control-buffer cancel pairs and emits -32700/-32600 under full 256 queue", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agentx-mcp-r8-pipe-"));
    const dataDir = join(dir, "data");
    const pluginsDir = join(dataDir, "plugins");
    const pluginDir = join(pluginsDir, "r8-active");
    const callsLog = join(dir, "active.calls");
    mkdirSync(pluginDir, { recursive: true });

    writeFileSync(
      join(pluginDir, "plugin.json"),
      JSON.stringify({ id: "r8-active", contributes: { mcpTools: ["r8_tool"] } }),
    );
    writeFileSync(
      join(pluginDir, "index.mjs"),
      `import { appendFileSync } from "node:fs";
const BIG = "Y".repeat(1024 * 1024);
export default {
  manifest: {
    id: "r8-active",
    name: "R8 Active",
    version: "1.0.0",
    engineVersion: "^2.0.0",
    mode: "in-process",
    inject: { required: ["mcp"], optional: [] },
    provides: [],
    permissions: ["mcp:register"],
    contributes: { mcpTools: ["r8_tool"] },
  },
  async setup(ctx) {
    await ctx.effect(() => ctx.service("mcp").register({
      name: "r8_tool",
      description: "Supports 1MiB backpressure and cancellable wait",
      pluginId: "r8-active",
      inputJsonSchema: { type: "object", properties: { wait: { type: "boolean" } } },
      execute: async (args, callCtx) => {
        if (!args?.wait) return BIG;
        appendFileSync(${JSON.stringify(callsLog)}, "start;");
        await new Promise((resolve) => {
          const t = setTimeout(resolve, 700);
          callCtx.signal.addEventListener("abort", () => {
            clearTimeout(t);
            appendFileSync(${JSON.stringify(callsLog)}, "aborted;");
            resolve();
          }, { once: true });
        });
        if (!callCtx.signal.aborted) {
          appendFileSync(${JSON.stringify(callsLog)}, "commit;");
        }
        return "COMMITTED";
      },
    }));
  },
};
`,
    );

    try {
      const bundledCliEntry = await getBundledCliEntry();
      const driver = join(dir, "r8-driver.py");
      writeFileSync(
        driver,
        `
import json, select, subprocess, sys, time
from pathlib import Path

base_cmd = json.loads(sys.argv[1])
data_dir = sys.argv[2]
calls_log = Path(sys.argv[3])

def frame(**kwargs):
    return (json.dumps(dict(jsonrpc="2.0", **kwargs)) + "\\n").encode()

def call(i, wait=False):
    return frame(id=i, method="tools/call", params=dict(name="r8_tool", arguments=dict(wait=wait)))

def cancel(i):
    return frame(method="notifications/cancelled", params=dict(requestId=i))

results = {"active": {}, "combined": {}, "invalid": {}}

# 1. Separate-write & combined-write active tool cancel across 38/39/40 control-buffer pairs
for mode in ["active", "combined"]:
    for pairs in [38, 39, 40]:
        calls_log.write_text("")
        p = subprocess.Popen(
            [*base_cmd, "--db", ":memory:", "--data-dir", data_dir],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        )
        try:
            p.stdin.write(call(1))
            p.stdin.flush()
            assert select.select([p.stdout], [], [], 4)[0]
            time.sleep(0.05)
            p.stdin.write(call(2, True))
            p.stdin.flush()
            for _ in range(120):
                if calls_log.read_text():
                    break
                time.sleep(0.005)
            assert calls_log.read_text() == "start;", calls_log.read_text()
            flood = b"".join(call(i) + cancel(i) for i in range(3, 3 + pairs))
            if mode == "active":
                p.stdin.write(flood)
                p.stdin.flush()
                time.sleep(0.08)
                p.stdin.write(cancel(2))
            else:
                p.stdin.write(flood + cancel(2))
            p.stdin.close()
            time.sleep(0.8)
            before_resume = calls_log.read_text()
            msgs = [json.loads(line) for line in p.stdout]
            rc = p.wait(timeout=5)
            id2 = [m for m in msgs if m.get("id") == 2]
            results[mode][str(pairs)] = {
                "beforeResume": before_resume,
                "id2Code": id2[0].get("error", {}).get("code") if id2 and "error" in id2[0] else "ok",
                "rc": rc,
            }
        finally:
            if p.poll() is None:
                p.kill()
                p.wait()

# 2. Full 256 ordinary queue: malformed JSON (-32700), {} (-32600), silent notification, overloaded ping (-32000)
for n in [253, 256]:
    p = subprocess.Popen(
        [*base_cmd, "--db", ":memory:", "--data-dir", data_dir],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    )
    try:
        p.stdin.write(b"".join(call(i) for i in range(1001, 1009)))
        p.stdin.flush()
        assert select.select([p.stdout], [], [], 4)[0]
        time.sleep(0.18)
        p.stdin.write(b"".join(frame(id=i, method="ping") for i in range(n)))
        p.stdin.flush()
        time.sleep(0.05)
        p.stdin.write(
            b"{invalid-json\\n{}\\n"
            + frame(method="notifications/initialized")
            + frame(method="ping", id=998)
        )
        p.stdin.close()
        time.sleep(0.05)
        msgs = [json.loads(line) for line in p.stdout]
        rc = p.wait(timeout=5)
        errs = [(m.get("id"), m.get("error", {}).get("code")) for m in msgs if "error" in m]
        results["invalid"][str(n)] = {"rc": rc, "errs": errs}
    finally:
        if p.poll() is None:
            p.kill()
            p.wait()

print(json.dumps(results))
`,
      );

      const py = Bun.spawn(
        [
          "python3",
          "-u",
          driver,
          JSON.stringify([process.execPath, bundledCliEntry, "mcp"]),
          dataDir,
          callsLog,
        ],
        { stdout: "pipe", stderr: "pipe" },
      );
      const [code, out, err] = await Promise.all([
        py.exited,
        new Response(py.stdout).text(),
        new Response(py.stderr).text(),
      ]);
      expect(err).toBe("");
      expect(code).toBe(0);

      const res = JSON.parse(out) as {
        active: Record<string, { beforeResume: string; id2Code: number | string; rc: number }>;
        combined: Record<string, { beforeResume: string; id2Code: number | string; rc: number }>;
        invalid: Record<string, { rc: number; errs: Array<[string | number | null, number]> }>;
      };

      for (const mode of ["active", "combined"] as const) {
        for (const pairs of ["38", "39", "40"]) {
          expect(res[mode][pairs]).toEqual({
            beforeResume: "start;aborted;",
            id2Code: -32000,
            rc: 0,
          });
        }
      }

      expect(res.invalid["253"]?.rc).toBe(0);
      expect(res.invalid["253"]?.errs).toEqual([
        [null, -32700],
        [null, -32600],
      ]);
      expect(res.invalid["256"]?.rc).toBe(0);
      expect(res.invalid["256"]?.errs).toEqual([
        [null, -32700],
        [null, -32600],
        [998, -32000],
      ]);
    } finally {
      if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  test("R9 P1 & P2 #1: real CLI POSIX pipe cancels active tool across 288/289/290 overload pings, terminates safely at 600-ping saturation, and streams 1500 pings in O(n)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agentx-mcp-r9-pipe-"));
    const dataDir = join(dir, "data");
    const pluginsDir = join(dataDir, "plugins");
    const pluginDir = join(pluginsDir, "r9-active");
    const callsLog = join(dir, "active.calls");
    mkdirSync(pluginDir, { recursive: true });

    writeFileSync(
      join(pluginDir, "plugin.json"),
      JSON.stringify({ id: "r9-active", contributes: { mcpTools: ["r9_tool"] } }),
    );
    writeFileSync(
      join(pluginDir, "index.mjs"),
      `import { appendFileSync } from "node:fs";
const BIG = "W".repeat(1024 * 1024);
export default {
  manifest: {
    id: "r9-active",
    name: "R9 Active",
    version: "1.0.0",
    engineVersion: "^2.0.0",
    mode: "in-process",
    inject: { required: ["mcp"], optional: [] },
    provides: [],
    permissions: ["mcp:register"],
    contributes: { mcpTools: ["r9_tool"] },
  },
  async setup(ctx) {
    await ctx.effect(() => ctx.service("mcp").register({
      name: "r9_tool",
      description: "Supports 1MiB backpressure and cancellable wait",
      pluginId: "r9-active",
      inputJsonSchema: { type: "object", properties: { wait: { type: "boolean" } } },
      execute: async (args, callCtx) => {
        if (!args?.wait) return BIG;
        appendFileSync(${JSON.stringify(callsLog)}, "start;");
        await new Promise((resolve) => {
          const t = setTimeout(resolve, 700);
          callCtx.signal.addEventListener("abort", () => {
            clearTimeout(t);
            appendFileSync(${JSON.stringify(callsLog)}, "aborted;");
            resolve();
          }, { once: true });
        });
        if (!callCtx.signal.aborted) {
          appendFileSync(${JSON.stringify(callsLog)}, "commit;");
        }
        return "COMMITTED";
      },
    }));
  },
};
`,
    );

    try {
      const bundledCliEntry = await getBundledCliEntry();
      const driver = join(dir, "r9-driver.py");
      writeFileSync(
        driver,
        `
import json, os, select, subprocess, sys, time
from pathlib import Path

base_cmd = json.loads(sys.argv[1])
data_dir = sys.argv[2]
calls_log = Path(sys.argv[3])

def frame(**kwargs):
    return (json.dumps(dict(jsonrpc="2.0", **kwargs)) + "\\n").encode()

def call(i, wait=False):
    return frame(id=i, method="tools/call", params=dict(name="r9_tool", arguments=dict(wait=wait)))

def cancel(i):
    return frame(method="notifications/cancelled", params=dict(requestId=i))

results = {"active": {}, "combined": {}}

# 1. Split & combined write across 288/289/290 overload pings + 600 full-saturation termination
for mode in ["active", "combined"]:
    for pings in [288, 289, 290, 600]:
        calls_log.write_text("")
        p = subprocess.Popen(
            [*base_cmd, "--db", ":memory:", "--data-dir", data_dir],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        )
        try:
            p.stdin.write(call(1))
            p.stdin.flush()
            assert select.select([p.stdout], [], [], 4)[0]
            time.sleep(0.05)
            p.stdin.write(call(2, True))
            p.stdin.flush()
            for _ in range(120):
                if calls_log.read_text():
                    break
                time.sleep(0.005)
            assert calls_log.read_text() == "start;", calls_log.read_text()
            p.stdin.write(b"".join(frame(id=i, method="ping") for i in range(500, 506)))
            p.stdin.flush()
            time.sleep(0.06)
            flood = b"".join(frame(id=i, method="ping") for i in range(3, 3 + pings))
            if mode == "active":
                try:
                    p.stdin.write(flood)
                    p.stdin.flush()
                except BrokenPipeError:
                    pass
                time.sleep(0.08)
                try:
                    p.stdin.write(cancel(2))
                except BrokenPipeError:
                    pass
            else:
                try:
                    p.stdin.write(flood + cancel(2))
                except BrokenPipeError:
                    pass
            try:
                p.stdin.close()
            except BrokenPipeError:
                pass
            time.sleep(0.8)
            before_resume = calls_log.read_text()
            raw_out = p.stdout.read()
            err_txt = p.stderr.read().decode("utf-8", "replace")
            rc = p.wait(timeout=5)
            msgs = [json.loads(line) for line in raw_out.splitlines() if line.strip()] if rc == 0 else []
            id2 = [m for m in msgs if m.get("id") == 2]
            results[mode][str(pings)] = {
                "beforeResume": before_resume,
                "id2Code": id2[0].get("error", {}).get("code") if id2 and "error" in id2[0] else None,
                "rc": rc,
                "hasOverloadedErr": "overloaded" in err_txt,
            }
        finally:
            if p.poll() is None:
                p.kill()
                p.wait()

# 2. 1500-ping O(n) throughput check on real CLI subprocess
p_perf = subprocess.Popen(
    [*base_cmd, "--db", ":memory:", "--data-dir", data_dir],
    stdin=subprocess.PIPE,
    stdout=subprocess.PIPE,
    stderr=subprocess.PIPE,
)
try:
    p_perf.stdin.write(frame(id=9999, method="ping"))
    p_perf.stdin.flush()
    assert json.loads(p_perf.stdout.readline())["id"] == 9999
    data = b"".join(frame(id=i, method="ping") for i in range(1500))
    t0 = time.monotonic()
    assert os.write(p_perf.stdin.fileno(), data) == len(data)
    p_perf.stdin.close()
    msgs = [json.loads(line) for line in p_perf.stdout]
    rc_perf = p_perf.wait(timeout=5)
    elapsed_ms = round((time.monotonic() - t0) * 1000)
    results["perf1500"] = {"frames": len(msgs), "rc": rc_perf, "ms": elapsed_ms}
finally:
    if p_perf.poll() is None:
        p_perf.kill()
        p_perf.wait()

print(json.dumps(results))
`,
      );

      const py = Bun.spawn(
        [
          "python3",
          "-u",
          driver,
          JSON.stringify([process.execPath, bundledCliEntry, "mcp"]),
          dataDir,
          callsLog,
        ],
        { stdout: "pipe", stderr: "pipe" },
      );
      const [code, out, err] = await Promise.all([
        py.exited,
        new Response(py.stdout).text(),
        new Response(py.stderr).text(),
      ]);
      expect(err).toBe("");
      expect(code).toBe(0);

      const res = JSON.parse(out) as {
        active: Record<
          string,
          { beforeResume: string; id2Code: number | null; rc: number; hasOverloadedErr: boolean }
        >;
        combined: Record<
          string,
          { beforeResume: string; id2Code: number | null; rc: number; hasOverloadedErr: boolean }
        >;
        perf1500: { frames: number; rc: number; ms: number };
      };

      for (const mode of ["active", "combined"] as const) {
        for (const pings of ["288", "289", "290"]) {
          expect(res[mode][pings]).toEqual({
            beforeResume: "start;aborted;",
            id2Code: -32000,
            rc: 0,
            hasOverloadedErr: false,
          });
        }
        expect(res[mode]["600"]?.beforeResume).toBe("start;aborted;");
        expect(res[mode]["600"]?.rc).toBe(1);
        expect(res[mode]["600"]?.hasOverloadedErr).toBe(true);
      }

      expect(res.perf1500.frames).toBe(1500);
      expect(res.perf1500.rc).toBe(0);
      expect(res.perf1500.ms).toBeLessThan(500);
    } finally {
      if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  test("R10 P1 #1: real POSIX pipe CLI releases cancelled 64KiB requests without unbounded RSS growth", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agentx-mcp-r10-rss-"));
    try {
      const dataDir = join(dir, "data");
      const pluginDir = join(dataDir, "plugins", "r10-rss");
      mkdirSync(pluginDir, { recursive: true });
      writeFileSync(
        join(pluginDir, "plugin.json"),
        JSON.stringify({ id: "r10-rss", contributes: { mcpTools: ["r10_hello"] } }),
      );
      writeFileSync(
        join(pluginDir, "index.mjs"),
        `const BIG = "W".repeat(1024 * 1024);
export default {
  manifest: {
    id: "r10-rss",
    name: "R10 RSS",
    version: "1.0.0",
    engineVersion: "^2.0.0",
    mode: "in-process",
    inject: { required: ["mcp"], optional: [] },
    provides: [],
    permissions: ["mcp:register"],
    contributes: { mcpTools: ["r10_hello"] },
  },
  async setup(ctx) {
    await ctx.effect(() => ctx.service("mcp").register({
      name: "r10_hello",
      description: "Returns 1MiB to fill POSIX pipe for backpressure cancel RSS test",
      pluginId: "r10-rss",
      inputJsonSchema: { type: "object" },
      execute: async () => BIG,
    }));
  },
};
`,
      );

      const bundledCliEntry = await getBundledCliEntry();
      const driver = join(dir, "driver.py");
      writeFileSync(
        driver,
        `import json, os, select, subprocess, sys, time

cmd = json.loads(sys.argv[1]) + ["--data-dir", sys.argv[2]]

def frame(**data):
    return (json.dumps(dict(jsonrpc="2.0", **data)) + "\\n").encode()

def rss_mib(pid):
    try:
        for line in open(f"/proc/{pid}/status"):
            if line.startswith("VmRSS:"):
                return int(line.split()[1]) // 1024
    except OSError:
        return -1
    return -1

def run_mode(mode):
    p = subprocess.Popen(cmd, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    try:
        p.stdin.write(frame(id=1, method="tools/call", params={"name": "r10_hello", "arguments": {}}))
        p.stdin.flush()
        assert select.select([p.stdout], [], [], 5)[0], "timeout waiting for warmup response"
        p.stdin.write(b"".join(frame(id=i, method="ping") for i in range(2, 10)))
        p.stdin.flush()
        time.sleep(0.1)
        samples = [rss_mib(p.pid)]
        for r in range(1, 5):
            chunk = bytearray()
            for j in range(128):
                rid = r * 1000 + j
                params = {"name": "r10_hello", "arguments": {"pad": "x" * 65536}}
                req = frame(id=rid, method="tools/call", params=params) if mode == "cancel" else frame(method="notifications/initialized", params=params)
                chunk.extend(req)
                chunk.extend(frame(method="notifications/cancelled", params={"requestId": rid}))
            p.stdin.write(chunk)
            p.stdin.flush()
            time.sleep(0.1)
            samples.append(rss_mib(p.pid))
        p.stdin.close()
        msgs = [json.loads(line) for line in p.stdout]
        rc = p.wait(timeout=5)
        return {"samples": samples, "responses": len(msgs), "rc": rc}
    finally:
        if p.poll() is None:
            p.kill()
            p.wait()

print(json.dumps({"notify": run_mode("notify"), "cancel": run_mode("cancel")}))
`,
      );

      const py = Bun.spawn(
        [
          "python3",
          "-u",
          driver,
          JSON.stringify([process.execPath, bundledCliEntry, "mcp"]),
          dataDir,
        ],
        { stdout: "pipe", stderr: "pipe" },
      );
      const [code, out, err] = await Promise.all([
        py.exited,
        new Response(py.stdout).text(),
        new Response(py.stderr).text(),
      ]);
      expect(err).toBe("");
      expect(code).toBe(0);

      const res = JSON.parse(out) as {
        notify: { samples: number[]; responses: number; rc: number };
        cancel: { samples: number[]; responses: number; rc: number };
      };
      expect(res.notify.rc).toBe(0);
      expect(res.cancel.rc).toBe(0);
      expect(res.notify.responses).toBe(9);
      expect(res.cancel.responses).toBe(41);
      // On Linux (/proc/<pid>/status available), cancel RSS must stay flat and close to notify control
      // (previously leaked +60..75 MiB over 512 x 64KiB cancelled requests).
      const cancelFirst = res.cancel.samples[1] ?? -1;
      const cancelLast = res.cancel.samples[res.cancel.samples.length - 1] ?? -1;
      const notifyLast = res.notify.samples[res.notify.samples.length - 1] ?? -1;
      if (cancelFirst > 0 && cancelLast > 0 && notifyLast > 0) {
        expect(cancelLast - cancelFirst).toBeLessThan(24);
        expect(cancelLast - notifyLast).toBeLessThan(28);
      }
    } finally {
      if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);
});
