import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  Agent,
  AuthServiceContract,
  Channel,
  ChatServiceContract,
  McpRegistryContract,
  McpToolRegistration,
  Message,
  Organization,
  Project,
  StoredAttachmentContract,
  Thread,
  User,
  Workspace,
} from "@agentx/plugin-sdk";
import { createTestHost } from "@agentx/plugin-sdk/testing";
import { Hono } from "hono";
import type { McpBridgeOverviewResponse } from "../src/schema.ts";
import { createMcpBridgePlugin, type McpBridgePluginOptions } from "../src/server/index.ts";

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

// Minimal valid 1x1 PNG bytes
const VALID_PNG = Buffer.from(
  "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082",
  "hex",
);

function createMcpHarness(options: { dataDir: string; pluginOptions?: McpBridgePluginOptions }) {
  const now = Date.now();
  const wsA: Workspace = {
    id: "ws_a",
    orgId: "org_a",
    type: "local",
    name: "WS A",
    path: makeTempDir("agentx-mcp-wsa-"),
    config: {},
    createdBy: "usr_alice",
    createdAt: now,
    updatedAt: now,
  };
  const wsB: Workspace = {
    id: "ws_b",
    orgId: "org_b",
    type: "local",
    name: "WS B",
    path: makeTempDir("agentx-mcp-wsb-"),
    config: {},
    createdBy: "usr_outsider",
    createdAt: now,
    updatedAt: now,
  };

  const alice: User = {
    id: "usr_alice",
    username: "alice",
    displayName: "Alice Owner",
    createdAt: now,
    updatedAt: now,
  };
  const member: User = {
    id: "usr_member",
    username: "bob",
    displayName: "Bob Member",
    createdAt: now,
    updatedAt: now,
  };
  const outsider: User = {
    id: "usr_outsider",
    username: "eve",
    displayName: "Eve Outsider",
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
  const orgAMember: Organization = { ...orgA, role: "member" };
  const orgB: Organization = {
    id: "org_b",
    name: "Org B",
    role: "owner",
    createdAt: now,
    updatedAt: now,
  };

  const projA: Project = {
    id: "prj_a",
    orgId: "org_a",
    name: "Project A",
    workspaceId: wsA.id,
    createdBy: alice.id,
    createdAt: now,
    updatedAt: now,
  };
  const projB: Project = {
    id: "prj_b",
    orgId: "org_b",
    name: "Project B",
    workspaceId: wsB.id,
    createdBy: outsider.id,
    createdAt: now,
    updatedAt: now,
  };

  const chA: Channel = {
    id: "chn_a",
    orgId: "org_a",
    projectId: projA.id,
    type: "forum",
    name: "general",
    settings: { teamMaxBatches: 3, teamMaxRuns: 8 },
    archivedAt: null,
    createdAt: now,
    updatedAt: now,
  };
  const chB: Channel = {
    id: "chn_b",
    orgId: "org_b",
    projectId: projB.id,
    type: "forum",
    name: "secret",
    settings: { teamMaxBatches: 3, teamMaxRuns: 8 },
    archivedAt: null,
    createdAt: now,
    updatedAt: now,
  };

  const thrA: Thread = {
    id: "thr_a",
    orgId: "org_a",
    projectId: projA.id,
    channelId: chA.id,
    title: "Architecture Discussion",
    createdBy: alice.id,
    archivedAt: null,
    createdAt: now,
    updatedAt: now,
  };
  const thrB: Thread = {
    id: "thr_b",
    orgId: "org_b",
    projectId: projB.id,
    channelId: chB.id,
    title: "Org B Top Secret",
    createdBy: outsider.id,
    archivedAt: null,
    createdAt: now,
    updatedAt: now,
  };

  const agentA: Agent = {
    id: "agt_a",
    orgId: "org_a",
    kind: "fake",
    name: "Neon",
    handle: "neon",
    description: "",
    systemPrompt: "",
    systemPromptMode: "append",
    model: "",
    effort: "",
    configWorkspaceId: wsA.id,
    defaultWorkspaceId: wsA.id,
    flags: { enabled: true, fastMode: false, yoloMode: false },
    env: {},
    mcpConfig: { disabledTools: [], disabledPlugins: [] },
    runtimeConfig: {},
    createdAt: now,
    updatedAt: now,
  };

  const attachmentsDir = join(options.dataDir, "attachments");
  const outsideDir = makeTempDir("agentx-mcp-outside-");
  const secretFile = join(outsideDir, "secret.txt");
  writeFileSync(secretFile, "TOP_SECRET_OUTSIDE_ROOT");

  const pngPath = join(attachmentsDir, "img.png");
  const txtPath = join(attachmentsDir, "notes.txt");
  const binPath = join(attachmentsDir, "bin.dat");
  const symlinkPath = join(attachmentsDir, "escape.txt");

  Bun.spawnSync(["mkdir", "-p", attachmentsDir]);
  writeFileSync(join(options.dataDir, "agentx.db"), "SQLITE_SECRET_HEADER");
  writeFileSync(pngPath, VALID_PNG);
  const largeText = `${"Line 1: alpha\n"}${"中文测试数据-".repeat(2500)}END_MARKER\n`;
  writeFileSync(txtPath, largeText);
  writeFileSync(binPath, Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x00, 0x01, 0x02, 0x00]));
  symlinkSync(secretFile, symlinkPath);

  const attachments = new Map<string, StoredAttachmentContract>([
    [
      "att_png",
      {
        id: "att_png",
        orgId: "org_a",
        messageId: "msg_1",
        filename: "diagram.png",
        contentType: "application/octet-stream", // intentionally mislabeled to test magic-byte sniff
        kind: "file",
        sizeBytes: VALID_PNG.length,
        storagePath: "img.png",
        createdAt: now,
      },
    ],
    [
      "att_txt",
      {
        id: "att_txt",
        orgId: "org_a",
        messageId: "msg_1",
        filename: "notes.txt",
        contentType: "text/plain",
        kind: "text",
        sizeBytes: 42,
        storagePath: "notes.txt",
        createdAt: now,
      },
    ],
    [
      "att_bin",
      {
        id: "att_bin",
        orgId: "org_a",
        messageId: "msg_1",
        filename: "binary.elf",
        contentType: "application/octet-stream",
        kind: "file",
        sizeBytes: 8,
        storagePath: "bin.dat",
        createdAt: now,
      },
    ],
    [
      "att_symlink",
      {
        id: "att_symlink",
        orgId: "org_a",
        messageId: "msg_1",
        filename: "escape.txt",
        contentType: "text/plain",
        kind: "text",
        sizeBytes: 23,
        storagePath: "escape.txt",
        createdAt: now,
      },
    ],
    [
      "att_traversal",
      {
        id: "att_traversal",
        orgId: "org_a",
        messageId: "msg_1",
        filename: "trav.txt",
        contentType: "text/plain",
        kind: "text",
        sizeBytes: 23,
        storagePath: "../agentx.db",
        createdAt: now,
      },
    ],
    [
      "att_orgb",
      {
        id: "att_orgb",
        orgId: "org_b",
        messageId: "msg_b1",
        filename: "orgb.txt",
        contentType: "text/plain",
        kind: "text",
        sizeBytes: 10,
        storagePath: "notes.txt",
        createdAt: now,
      },
    ],
  ]);

  const messagesByConv = new Map<string, Message[]>([
    [
      thrA.id,
      [
        {
          id: "msg_1",
          orgId: "org_a",
          conversationType: "thread",
          conversationId: thrA.id,
          senderType: "user",
          senderId: alice.id,
          kind: "text",
          body: "Hello team, please review the MCP bridge design and check attachment notes.",
          metadata: {},
          replyToId: null,
          attachments: [
            {
              id: "att_png",
              messageId: "msg_1",
              filename: "diagram.png",
              contentType: "image/png",
              kind: "image",
              sizeBytes: VALID_PNG.length,
              createdAt: now,
            },
          ],
          createdAt: now,
          updatedAt: now,
        },
        {
          id: "msg_2",
          orgId: "org_a",
          conversationType: "thread",
          conversationId: thrA.id,
          senderType: "agent",
          senderId: agentA.id,
          kind: "text",
          body: "Design looks solid! Keyword_Alpha confirmed.",
          metadata: {
            thinking: "Internal secret reasoning: Thinking_Token_XYZ",
            process: [
              { type: "thinking", text: "Internal secret reasoning: Thinking_Token_XYZ" },
              {
                type: "tool_call",
                toolName: "read_file",
                status: "completed",
                input: { p: "a.ts" },
              },
            ],
          },
          replyToId: "msg_1",
          attachments: [],
          createdAt: now + 1000,
          updatedAt: now + 1000,
        },
      ],
    ],
    [
      thrB.id,
      [
        {
          id: "msg_b1",
          orgId: "org_b",
          conversationType: "thread",
          conversationId: thrB.id,
          senderType: "user",
          senderId: outsider.id,
          kind: "text",
          body: "Confidential Org B financial report",
          metadata: {},
          replyToId: null,
          attachments: [],
          createdAt: now,
          updatedAt: now,
        },
      ],
    ],
  ]);

  const projects = new Map<string, Project>([
    [projA.id, projA],
    [projB.id, projB],
  ]);
  const workspaces = new Map<string, Workspace>([
    [wsA.id, wsA],
    [wsB.id, wsB],
  ]);
  const channels = new Map<string, Channel>([
    [chA.id, chA],
    [chB.id, chB],
  ]);
  const threads = new Map<string, Thread>([
    [thrA.id, thrA],
    [thrB.id, thrB],
  ]);
  const agents = new Map<string, Agent>([[agentA.id, agentA]]);
  const users = new Map<string, User>([
    [alice.id, alice],
    [member.id, member],
    [outsider.id, outsider],
  ]);

  const mcpTools = new Map<string, McpToolRegistration>();
  const mcpRegistry: McpRegistryContract = {
    register(tool) {
      mcpTools.set(tool.name, tool);
      return () => {
        if (mcpTools.get(tool.name) === tool) mcpTools.delete(tool.name);
      };
    },
    get(name) {
      return mcpTools.get(name);
    },
    list() {
      return Array.from(mcpTools.values()).map(({ execute: _, ...d }) => d);
    },
  };

  const chatStub: ChatServiceContract = {
    getWorkspace: (id) => workspaces.get(id) ?? null,
    listWorkspaces: (orgId) => Array.from(workspaces.values()).filter((w) => w.orgId === orgId),
    getProject: (id) => projects.get(id) ?? null,
    listProjects: (orgId) => Array.from(projects.values()).filter((p) => p.orgId === orgId),
    getChannel: (id) => channels.get(id) ?? null,
    listChannels: (projectId) =>
      Array.from(channels.values()).filter((c) => c.projectId === projectId),
    getThread: (id) => threads.get(id) ?? null,
    listThreads: (channelId) =>
      Array.from(threads.values()).filter((t) => t.channelId === channelId),
    getAgent: (id) => agents.get(id) ?? null,
    listAgents: (orgId) => Array.from(agents.values()).filter((a) => a.orgId === orgId),
    updateAgentMcpConfig: (id, config) => {
      const a = agents.get(id);
      if (!a) throw new Error("agent_not_found");
      const updated = { ...a, mcpConfig: config, updatedAt: Date.now() };
      agents.set(id, updated);
      return updated;
    },
    getMessage: (msgId) => {
      for (const msgs of messagesByConv.values()) {
        const found = msgs.find((m) => m.id === msgId);
        if (found) return found;
      }
      return null;
    },
    listMessages: (_convType, convId, opts) => {
      const limit = typeof opts === "number" ? opts : (opts?.limit ?? 500);
      return (messagesByConv.get(convId) ?? []).slice(0, limit);
    },
    getAttachment: (id) => attachments.get(id) ?? null,
    resolveConversationOrgId: (convId) =>
      channels.get(convId)?.orgId ?? threads.get(convId)?.orgId ?? null,
    resolveConversationProject: (convId) => {
      const ch = channels.get(convId);
      if (ch) return projects.get(ch.projectId) ?? null;
      const thr = threads.get(convId);
      if (thr) {
        const parentCh = channels.get(thr.channelId);
        return parentCh ? (projects.get(parentCh.projectId) ?? null) : null;
      }
      return null;
    },
  };

  const authStub: AuthServiceContract = {
    isOrgMember: (userId, orgId) => {
      if (userId === alice.id || userId === member.id) return orgId === "org_a";
      if (userId === outsider.id) return orgId === "org_b";
      return false;
    },
    listOrganizationsForUser: (userId) => {
      if (userId === alice.id) return [orgA];
      if (userId === member.id) return [orgAMember];
      if (userId === outsider.id) return [orgB];
      return [];
    },
    getUser: (id) => users.get(id) ?? null,
  };

  const host = createTestHost();
  host.engine.provideHostService("chat", chatStub);
  host.engine.provideHostService("auth", authStub);
  host.engine.provideHostService("mcp", mcpRegistry);
  host.register(
    createMcpBridgePlugin({
      dataDir: options.dataDir,
      dbPath: "/tmp/test-agentx.db",
      ...options.pluginOptions,
    }),
  );

  const activeUser: { current: User | null } = { current: alice };
  const app = new Hono<{ Variables: { user?: User } }>();
  app.use("/api/plugins/*", async (c, next) => {
    if (activeUser.current) {
      c.set("user", activeUser.current);
    }
    await next();
  });
  app.route("/api/plugins", host.routers.createDispatcher());

  return {
    host,
    app,
    activeUser,
    alice,
    member,
    outsider,
    projA,
    projB,
    thrA,
    thrB,
    agentA,
    mcpRegistry,
  };
}

describe("@agentx/plugin-mcp-bridge (sandboxed built-in tools, isolation, RBAC & LIFO unload)", () => {
  test("get_post, search_post, get_attachment work with paging, image sniffing, confinement, and org isolation", async () => {
    const dataDir = makeTempDir("agentx-mcp-data-");
    const h = createMcpHarness({ dataDir });
    const started = await h.host.start();
    expect(started.failed).toEqual([]);

    const callRpc = async (projectId: string, body: unknown, query = "") => {
      const res = await h.app.request(`/api/plugins/mcp-bridge/projects/${projectId}/rpc${query}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      return { status: res.status, data: (await res.json()) as Record<string, unknown> };
    };

    try {
      // tools/list returns built-in tools
      const listRes = await callRpc(h.projA.id, { jsonrpc: "2.0", id: 1, method: "tools/list" });
      expect(listRes.status).toBe(200);
      const toolNames = (listRes.data.result as { tools: { name: string }[] }).tools.map(
        (t) => t.name,
      );
      expect(toolNames).toEqual(["get_attachment", "get_post", "search_post"]);

      // get_post renders transcript without process by default
      const postRes = await callRpc(h.projA.id, {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "get_post", arguments: { post_id: h.thrA.id } },
      });
      const postText = (postRes.data.result as { content: { text: string }[] }).content[0]?.text;
      expect(postText).toContain("Architecture Discussion");
      expect(postText).toContain("Keyword_Alpha");
      expect(postText).not.toContain("_Reply to [1]_");
      expect(postText).not.toContain("Thinking_Token_XYZ");

      // get_post with include_process=true reveals thinking & tool calls
      const procRes = await callRpc(h.projA.id, {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "get_post", arguments: { post_id: h.thrA.id, include_process: true } },
      });
      const procText = (procRes.data.result as { content: { text: string }[] }).content[0]?.text;
      expect(procText).toContain("Thinking_Token_XYZ");
      expect(procText).toContain("read_file");

      // search_post matches case-insensitively and ignores thinking unless include_process=true
      const searchNoProc = await callRpc(h.projA.id, {
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: {
          name: "search_post",
          arguments: { post_id: h.thrA.id, query: "thinking_token_xyz" },
        },
      });
      expect(
        (searchNoProc.data.result as { content: { text: string }[] }).content[0]?.text,
      ).toContain("No messages match");

      const searchWithProc = await callRpc(h.projA.id, {
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: {
          name: "search_post",
          arguments: { post_id: h.thrA.id, query: "thinking_token_xyz", include_process: true },
        },
      });
      expect(
        (searchWithProc.data.result as { content: { text: string }[] }).content[0]?.text,
      ).toContain("Thinking_Token_XYZ");

      // get_attachment: PNG sniffed as image/png despite mislabeled DB mimeType
      const pngRes = await callRpc(h.projA.id, {
        jsonrpc: "2.0",
        id: 6,
        method: "tools/call",
        params: {
          name: "get_attachment",
          arguments: { post_id: h.thrA.id, attachment_id: "att_png" },
        },
      });
      const pngItems = (
        pngRes.data.result as {
          content: Array<{ type: string; mimeType?: string; data?: string }>;
        }
      ).content;
      const imgBlock = pngItems.find((i) => i.type === "image");
      expect(imgBlock?.mimeType).toBe("image/png");
      expect(imgBlock?.data).toBe(VALID_PNG.toString("base64"));

      // get_attachment: UTF-8 multi-byte text paging across 40KB page boundary
      const txtPage1 = await callRpc(h.projA.id, {
        jsonrpc: "2.0",
        id: 7,
        method: "tools/call",
        params: {
          name: "get_attachment",
          arguments: { post_id: h.thrA.id, attachment_id: "att_txt", offset: 0 },
        },
      });
      const txt1 = (txtPage1.data.result as { content: { text: string }[] }).content[0]?.text ?? "";
      expect(txt1).toContain("Line 1: alpha");
      expect(txt1).toContain("Attachment truncated at byte");
      const offsetMatch = txt1.match(/offset=(\d+)/);
      expect(offsetMatch).not.toBeNull();
      const nextOffset = Number(offsetMatch?.[1]);
      expect(nextOffset).toBeGreaterThan(30_000);

      const txtPage2 = await callRpc(h.projA.id, {
        jsonrpc: "2.0",
        id: "7b",
        method: "tools/call",
        params: {
          name: "get_attachment",
          arguments: { post_id: h.thrA.id, attachment_id: "att_txt", offset: nextOffset },
        },
      });
      const txt2 = (txtPage2.data.result as { content: { text: string }[] }).content[0]?.text ?? "";
      expect(txt2).toContain("END_MARKER");

      // get_attachment: binary non-image rejected
      const binRes = await callRpc(h.projA.id, {
        jsonrpc: "2.0",
        id: 8,
        method: "tools/call",
        params: {
          name: "get_attachment",
          arguments: { post_id: h.thrA.id, attachment_id: "att_bin" },
        },
      });
      expect((binRes.data.result as { isError?: boolean }).isError).toBe(true);

      // get_attachment: symlink escape & path traversal rejected without leaking secret
      for (const attId of ["att_symlink", "att_traversal"]) {
        const esc = await callRpc(h.projA.id, {
          jsonrpc: "2.0",
          id: `esc-${attId}`,
          method: "tools/call",
          params: {
            name: "get_attachment",
            arguments: { post_id: h.thrA.id, attachment_id: attId },
          },
        });
        const result = esc.data.result as { isError?: boolean; content: { text: string }[] };
        expect(result.isError).toBe(true);
        expect(result.content[0]?.text).not.toContain("TOP_SECRET_OUTSIDE_ROOT");
        expect(result.content[0]?.text).not.toContain("SQLITE_SECRET_HEADER");
      }

      // Cross-org isolation on built-in tools: Org A cannot read Org B thread or attachment
      const crossPost = await callRpc(h.projA.id, {
        jsonrpc: "2.0",
        id: 9,
        method: "tools/call",
        params: { name: "get_post", arguments: { post_id: h.thrB.id } },
      });
      expect((crossPost.data.result as { isError?: boolean }).isError).toBe(true);
      expect((crossPost.data.result as { content: { text: string }[] }).content[0]?.text).toContain(
        "no AgentX post found",
      );

      const crossAtt = await callRpc(h.projA.id, {
        jsonrpc: "2.0",
        id: 10,
        method: "tools/call",
        params: {
          name: "get_attachment",
          arguments: { post_id: h.thrB.id, attachment_id: "att_orgb" },
        },
      });
      expect((crossAtt.data.result as { isError?: boolean }).isError).toBe(true);

      // Cross-org HTTP endpoints return 404
      h.activeUser.current = h.outsider;
      const crossOverview = await h.app.request(
        `/api/plugins/mcp-bridge/projects/${h.projA.id}/overview`,
      );
      expect(crossOverview.status).toBe(404);
      const crossRpc = await callRpc(h.projA.id, { jsonrpc: "2.0", id: 11, method: "ping" });
      expect(crossRpc.status).toBe(404);
    } finally {
      await h.host.close();
    }
  });

  test("enforces RBAC on policy endpoints, layers project + agent policies, and cleans up on LIFO stop", async () => {
    const dataDir = makeTempDir("agentx-mcp-rbac-");
    const h = createMcpHarness({ dataDir });
    await h.host.start();

    try {
      // Member gets read-only overview and 403 on policy mutation
      h.activeUser.current = h.member;
      const memberOverviewRes = await h.app.request(
        `/api/plugins/mcp-bridge/projects/${h.projA.id}/overview`,
      );
      expect(memberOverviewRes.status).toBe(200);
      const memberOverview = (await memberOverviewRes.json()) as McpBridgeOverviewResponse;
      expect(memberOverview.canManage).toBe(false);
      expect(memberOverview.servers).toEqual([]);

      const memberPut = await h.app.request(
        `/api/plugins/mcp-bridge/projects/${h.projA.id}/policy`,
        {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ disabledTools: ["get_post"] }),
        },
      );
      expect(memberPut.status).toBe(403);

      // Owner disables `search_post` at project level & disables `get_attachment` for agentA
      h.activeUser.current = h.alice;
      const ownerPut = await h.app.request(
        `/api/plugins/mcp-bridge/projects/${h.projA.id}/policy`,
        {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ disabledTools: ["search_post"] }),
        },
      );
      expect(ownerPut.status).toBe(200);

      const agentPut = await h.app.request(
        `/api/plugins/mcp-bridge/projects/${h.projA.id}/agents/${h.agentA.id}/policy`,
        {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ disabledTools: ["get_attachment"] }),
        },
      );
      expect(agentPut.status).toBe(200);

      // RPC scoped to agentA only exposes `get_post`
      const rpcRes = await h.app.request(
        `/api/plugins/mcp-bridge/projects/${h.projA.id}/rpc?agentId=${h.agentA.id}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
        },
      );
      const rpcBody = (await rpcRes.json()) as { result: { tools: { name: string }[] } };
      expect(rpcBody.result.tools.map((t) => t.name)).toEqual(["get_post"]);

      // LIFO stop cleans up built-in tools and HTTP routes
      await h.host.engine.stopPlugin("mcp-bridge");
      expect(h.mcpRegistry.get("get_post")).toBeUndefined();
      expect(h.mcpRegistry.get("search_post")).toBeUndefined();
      expect(h.mcpRegistry.get("get_attachment")).toBeUndefined();

      const afterStop = await h.app.request(
        `/api/plugins/mcp-bridge/projects/${h.projA.id}/overview`,
      );
      expect(afterStop.status).toBe(404);
    } finally {
      await h.host.close();
    }
  });

  test("R1 P2 #1 & P2 #2: correlates HTTP Mcp-Session-Id cancellation, rejects malformed {} with -32600, and validates MCP-Protocol-Version header", async () => {
    const dataDir = makeTempDir("agentx-mcp-http-r1-");
    const h = createMcpHarness({ dataDir });
    await h.host.start();

    let started = false;
    let aborted = false;
    const disposeWait = h.mcpRegistry.register({
      name: "slow_http",
      pluginId: "test-http",
      description: "Wait for cancel",
      inputJsonSchema: { type: "object", properties: {} },
      execute: async (_args, ctx) => {
        started = true;
        return new Promise<string>((resolve, reject) => {
          const t = setTimeout(() => resolve("finished"), 2_000);
          ctx?.signal?.addEventListener(
            "abort",
            () => {
              aborted = true;
              clearTimeout(t);
              reject(new Error("aborted"));
            },
            { once: true },
          );
        });
      },
    });

    try {
      const rpcUrl = `/api/plugins/mcp-bridge/projects/${h.projA.id}/rpc`;

      // initialize returns Mcp-Session-Id header and honest listChanged=false
      const initRes = await h.app.request(rpcUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: { protocolVersion: "2025-11-25" },
        }),
      });
      expect(initRes.status).toBe(200);
      const sessionId = initRes.headers.get("Mcp-Session-Id");
      expect(sessionId).toBeTruthy();
      const initBody = (await initRes.json()) as {
        result: { capabilities: { tools: { listChanged: boolean } } };
      };
      expect(initBody.result.capabilities.tools.listChanged).toBe(false);

      // Start slow_http call and cancel it via separate HTTP POST notifications/cancelled
      const callPromise = h.app.request(rpcUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Mcp-Session-Id": sessionId ?? "",
          "MCP-Protocol-Version": "2025-11-25",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "slow_http", arguments: {} },
        }),
      });
      for (let i = 0; i < 100 && !started; i++) {
        await new Promise((r) => setTimeout(r, 10));
      }
      expect(started).toBe(true);

      const cancelRes = await h.app.request(rpcUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Mcp-Session-Id": sessionId ?? "",
          "MCP-Protocol-Version": "2025-11-25",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          method: "notifications/cancelled",
          params: { requestId: 2 },
        }),
      });
      expect(cancelRes.status).toBe(202);

      const callRes = await callPromise;
      expect(callRes.status).toBe(200);
      const callBody = (await callRes.json()) as { error?: { code: number; message: string } };
      expect(callBody.error?.code).toBe(-32000);
      expect(aborted).toBe(true);

      // Malformed `{}` returns JSON-RPC -32600 (NOT HTTP 202 empty)
      const emptyRes = await h.app.request(rpcUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      });
      expect(emptyRes.status).toBe(200);
      const emptyBody = (await emptyRes.json()) as { error?: { code: number } };
      expect(emptyBody.error?.code).toBe(-32600);

      // Unsupported MCP-Protocol-Version header returns HTTP 400
      const badVerRes = await h.app.request(rpcUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "MCP-Protocol-Version": "2000-01-01",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "ping" }),
      });
      expect(badVerRes.status).toBe(400);

      // R1 P1 #3: Atomic single-tool PATCH preserves allowlist & disabledPlugins for BOTH project and agent policies
      await h.app.request(`/api/plugins/mcp-bridge/projects/${h.projA.id}/policy`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          allowlist: ["get_post", "search_post", "get_attachment"],
          disabledPlugins: ["other-plugin"],
          disabledTools: [],
        }),
      });
      const [p1, p2] = await Promise.all([
        h.app.request(`/api/plugins/mcp-bridge/projects/${h.projA.id}/policy/tools`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ toolName: "search_post", enabled: false }),
        }),
        h.app.request(`/api/plugins/mcp-bridge/projects/${h.projA.id}/policy/tools`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ toolName: "get_post", enabled: false }),
        }),
      ]);
      expect(p1.status).toBe(200);
      expect(p2.status).toBe(200);

      const ovAfter = (await (
        await h.app.request(`/api/plugins/mcp-bridge/projects/${h.projA.id}/overview`)
      ).json()) as McpBridgeOverviewResponse;
      expect(ovAfter.projectPolicy.disabledTools).toEqual(["get_post", "search_post"]);
      expect(ovAfter.projectPolicy.disabledPlugins).toEqual(["other-plugin"]);
      expect(ovAfter.projectPolicy.allowlist).toEqual([
        "get_attachment",
        "get_post",
        "search_post",
      ]);

      // Agent atomic PATCH also preserves allowlist & disabledPlugins across concurrent toggles
      await h.app.request(
        `/api/plugins/mcp-bridge/projects/${h.projA.id}/agents/${h.agentA.id}/policy`,
        {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            allowlist: ["get_attachment", "get_post"],
            disabledPlugins: ["noisy-plugin"],
            disabledTools: [],
          }),
        },
      );
      const [a1, a2] = await Promise.all([
        h.app.request(
          `/api/plugins/mcp-bridge/projects/${h.projA.id}/agents/${h.agentA.id}/policy/tools`,
          {
            method: "PATCH",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ toolName: "get_attachment", enabled: false }),
          },
        ),
        h.app.request(
          `/api/plugins/mcp-bridge/projects/${h.projA.id}/agents/${h.agentA.id}/policy/tools`,
          {
            method: "PATCH",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ toolName: "get_post", enabled: false }),
          },
        ),
      ]);
      expect(a1.status).toBe(200);
      expect(a2.status).toBe(200);
      const ovAgent = (await (
        await h.app.request(`/api/plugins/mcp-bridge/projects/${h.projA.id}/overview`)
      ).json()) as McpBridgeOverviewResponse;
      const agentSummary = ovAgent.agents.find((a) => a.id === h.agentA.id);
      expect(agentSummary?.mcpConfig?.disabledTools).toEqual(["get_attachment", "get_post"]);
      expect(agentSummary?.mcpConfig?.disabledPlugins).toEqual(["noisy-plugin"]);
      expect(agentSummary?.mcpConfig?.allowlist).toEqual(["get_attachment", "get_post"]);
    } finally {
      disposeWait();
      await h.host.close();
    }
  });

  test("enforces route validation, RBAC, external-server opt-in, limit/conflict checks, and RPC header/size guards", async () => {
    const dataDir = makeTempDir("agentx-mcp-routes-cov-");
    const h = createMcpHarness({ dataDir });
    await h.host.start();
    try {
      // Unauthenticated -> 401
      h.activeUser.current = null;
      const unauthRes = await h.app.request(
        `/api/plugins/mcp-bridge/projects/${h.projA.id}/overview`,
      );
      expect(unauthRes.status).toBe(401);

      // Member role -> 403 on all admin policy/server mutation routes
      h.activeUser.current = h.member;
      for (const [path, method, body] of [
        [`/api/plugins/mcp-bridge/projects/${h.projA.id}/policy`, "PUT", { disabledTools: [] }],
        [
          `/api/plugins/mcp-bridge/projects/${h.projA.id}/policy/tools`,
          "PATCH",
          { toolName: "get_post", enabled: false },
        ],
        [
          `/api/plugins/mcp-bridge/projects/${h.projA.id}/agents/${h.agentA.id}/policy`,
          "PUT",
          { disabledTools: [] },
        ],
        [
          `/api/plugins/mcp-bridge/projects/${h.projA.id}/agents/${h.agentA.id}/policy/tools`,
          "PATCH",
          { toolName: "get_post", enabled: false },
        ],
        [`/api/plugins/mcp-bridge/projects/${h.projA.id}/servers`, "POST", {}],
      ] as const) {
        const res = await h.app.request(path, {
          method,
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        });
        expect(res.status).toBe(403);
      }

      // Admin role -> invalid JSON (400), validation failure (400), agent_not_found (404), external_mcp_disabled (403)
      h.activeUser.current = h.alice;
      for (const [path, method] of [
        [`/api/plugins/mcp-bridge/projects/${h.projA.id}/policy`, "PUT"],
        [`/api/plugins/mcp-bridge/projects/${h.projA.id}/policy/tools`, "PATCH"],
        [`/api/plugins/mcp-bridge/projects/${h.projA.id}/agents/${h.agentA.id}/policy`, "PUT"],
        [
          `/api/plugins/mcp-bridge/projects/${h.projA.id}/agents/${h.agentA.id}/policy/tools`,
          "PATCH",
        ],
      ] as const) {
        const badJson = await h.app.request(path, {
          method,
          headers: { "Content-Type": "application/json" },
          body: "{bad",
        });
        expect(badJson.status).toBe(400);

        const badSchema = await h.app.request(path, {
          method,
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ disabledTools: [""], toolName: "", enabled: "nope" }),
        });
        expect(badSchema.status).toBe(400);
      }

      const missingAgentPut = await h.app.request(
        `/api/plugins/mcp-bridge/projects/${h.projA.id}/agents/agt_missing/policy`,
        {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ disabledTools: [] }),
        },
      );
      expect(missingAgentPut.status).toBe(404);

      const missingAgentPatch = await h.app.request(
        `/api/plugins/mcp-bridge/projects/${h.projA.id}/agents/agt_missing/policy/tools`,
        {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ toolName: "get_post", enabled: false }),
        },
      );
      expect(missingAgentPatch.status).toBe(404);

      const disabledPost = await h.app.request(
        `/api/plugins/mcp-bridge/projects/${h.projA.id}/servers`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ name: "S", slug: "s", command: "echo" }),
        },
      );
      expect(disabledPost.status).toBe(403);

      // RPC workspace_not_found, invalid_session_id, and payload_too_large guards
      const badWs = await h.app.request(
        `/api/plugins/mcp-bridge/projects/${h.projA.id}/rpc?workspaceId=ws_missing`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
        },
      );
      expect(badWs.status).toBe(404);

      const badSess = await h.app.request(`/api/plugins/mcp-bridge/projects/${h.projA.id}/rpc`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Mcp-Session-Id": "bad session with spaces",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      });
      expect(badSess.status).toBe(400);

      const tooLarge = await h.app.request(`/api/plugins/mcp-bridge/projects/${h.projA.id}/rpc`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": String(20 * 1024 * 1024),
        },
        body: "{}",
      });
      expect(tooLarge.status).toBe(413);

      const missingServerDel = await h.app.request("/api/plugins/mcp-bridge/servers/msv_none", {
        method: "DELETE",
      });
      expect(missingServerDel.status).toBe(404);
    } finally {
      await h.host.close();
    }
  });

  test("D-36 regressions: rejects non-numeric offset/limit/resume, slices Unicode codepoints cleanly, falls back to stored image MIME, and handles readonly DB without plugin tables", async () => {
    const dataDir = makeTempDir("agentx-mcp-d36-");
    const h = createMcpHarness({ dataDir });
    await h.host.start();

    const callRpc = async (body: unknown) => {
      const res = await h.app.request(`/api/plugins/mcp-bridge/projects/${h.projA.id}/rpc`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      return (await res.json()) as {
        result?: {
          isError?: boolean;
          content: Array<{ type: string; text?: string; mimeType?: string }>;
        };
      };
    };

    try {
      // 1. Non-numeric offset / limit / resume -> isError: true
      for (const [tool, badArgs] of [
        ["get_post", { post_id: h.thrA.id, offset: "abc" }],
        ["get_post", { post_id: h.thrA.id, limit: "10" }],
        ["get_post", { post_id: h.thrA.id, resume: 1.5 }],
        ["search_post", { post_id: h.thrA.id, query: "Keyword_Alpha", limit: "5" }],
        ["get_attachment", { post_id: h.thrA.id, attachment_id: "att_txt", offset: "nope" }],
      ] as const) {
        const res = await callRpc({
          jsonrpc: "2.0",
          id: `bad-${tool}`,
          method: "tools/call",
          params: { name: tool, arguments: badArgs },
        });
        expect(res.result?.isError).toBe(true);
      }

      // 2. Unicode codepoint slicing in searchTranscriptPost (no split surrogate pairs)
      const { searchTranscriptPost } = await import("../src/server/transcript.ts");
      const emojiPad = "🚀".repeat(200);
      const hits = searchTranscriptPost(
        {
          id: "thr_u",
          orgId: "org_a",
          projectId: "prj_a",
          title: "Unicode",
          createdAt: 1,
          updatedAt: 1,
          archivedAt: null,
          channelId: "chn_a",
          messages: [
            {
              index: 1,
              id: "msg_u",
              senderType: "user",
              senderName: "Alice",
              body: `${emojiPad}FIND_ME${emojiPad}`,
              replyToId: null,
              thinking: "",
              process: [],
              attachments: [],
              createdAt: 1,
            },
          ],
        },
        "FIND_ME",
      );
      expect(hits).toHaveLength(1);
      const snippet = hits[0]?.snippet ?? "";
      expect(snippet).toContain("FIND_ME");
      expect(() => encodeURIComponent(snippet)).not.toThrow();

      // 3. storedType image MIME fallback when magic sniff is unknown binary bytes
      const { readAttachmentForMcp } = await import("../src/server/attachments.ts");
      const unknownImgPath = join(dataDir, "attachments", "unknown-header.webp");
      writeFileSync(unknownImgPath, Buffer.from([0x01, 0x02, 0x03, 0xff, 0xfe, 0x00, 0x10]));
      const fallbackRes = readAttachmentForMcp(
        h.thrA.id,
        {
          id: "att_webp_fallback",
          orgId: "org_a",
          messageId: "msg_1",
          filename: "photo.webp",
          contentType: "image/webp",
          kind: "image",
          sizeBytes: 7,
          storagePath: "unknown-header.webp",
          createdAt: Date.now(),
        },
        { dataDir },
      );
      expect(fallbackRes.isError).toBeUndefined();
      expect(fallbackRes.content.find((c) => c.type === "image")?.mimeType).toBe("image/webp");

      // 4. Read-only DB without p_mcp_bridge_* tables gracefully falls back
      const { Database } = await import("bun:sqlite");
      const { SqlitePluginDatabase } = await import("@agentx/plugin-sdk");
      const { McpBridgeStore } = await import("../src/server/store.ts");
      const roDbPath = join(dataDir, "empty-ro.db");
      const initDb = new Database(roDbPath, { create: true });
      initDb.exec("CREATE TABLE dummy (id TEXT PRIMARY KEY);");
      initDb.close();

      const roSqlite = new Database(roDbPath, { readonly: true });
      try {
        const roPluginDb = new SqlitePluginDatabase(roSqlite, { readonly: true });
        const roSql = roPluginDb.forPlugin("mcp-bridge", { tablePrefix: "p_mcp_bridge_" });
        const roStore = new McpBridgeStore(roSql);
        expect(roStore.getProjectPolicy("org_a", "prj_a")).toEqual({
          disabledTools: [],
          disabledPlugins: [],
        });
        expect(roStore.listAllServers()).toEqual([]);
        expect(roStore.listServersByProject("org_a", "prj_a")).toEqual([]);
        expect(roStore.getServerById("mcps_missing")).toBeNull();
      } finally {
        roSqlite.close();
      }
    } finally {
      await h.host.close();
    }
  });
});
