import { describe, expect, test } from "bun:test";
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
import { runCli } from "../src/cli.ts";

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

describe("@agentx/plugin-mcp-bridge full Kernel + SQLite + HTTP + CLI stdio + hot-reload integration (M3 Batch 6)", () => {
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
});
