import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { definePlugin } from "@agentx/plugin-sdk";
import type { AgentRuntimeProvider, RuntimeEvent } from "@agentx/protocol";
import { eq } from "drizzle-orm";
import { openKernelDatabase } from "../src/db/database.ts";
import { agentSessions, orgMembers, users } from "../src/db/schema.ts";
import { type AgentXKernel, createKernel } from "../src/kernel.ts";

const tempDirs: string[] = [];
const kernels: AgentXKernel[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (kernels.length > 0) {
    const k = kernels.pop();
    if (k) await k.shutdown();
  }
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d) rmSync(d, { recursive: true, force: true });
  }
});

async function setupBasicKernel(options?: { version?: string; buildVersion?: string }) {
  const dataDir = makeTempDir("agentx-http-parity-");
  const workspaceDir = makeTempDir("agentx-ws-parity-");
  const kernel = createKernel({
    dbPath: ":memory:",
    dataDir,
    setupToken: "setup-parity",
    version: options?.version,
    buildVersion: options?.buildVersion,
  });
  kernels.push(kernel);

  let holdRunResolve: (() => void) | null = null;
  let holdNextRun = false;

  const stubRuntime: AgentRuntimeProvider = {
    kind: "stub",
    displayName: "Stub",
    async startSession() {
      const queue: RuntimeEvent[] = [];
      let waiter: (() => void) | null = null;
      let done = false;
      const push = (ev: RuntimeEvent) => {
        queue.push(ev);
        if (ev.type === "completed" || ev.type === "failed" || ev.type === "canceled") done = true;
        waiter?.();
        waiter = null;
      };
      return {
        async send(input, signal) {
          if (holdNextRun) {
            holdNextRun = false;
            await new Promise<void>((resolve) => {
              holdRunResolve = resolve;
              signal?.addEventListener("abort", () => resolve(), { once: true });
            });
          }
          const reply = `Echo: ${input.prompt}`;
          push({
            type: "delta",
            text: reply,
            thinking: "thinking step",
            process: [
              { type: "tool_call", toolName: "read_file", toolCallId: "tc_1", input: { p: "a" } },
            ],
          });
          push({ type: "completed", text: reply });
        },
        async *events() {
          while (!done || queue.length > 0) {
            if (queue.length === 0) {
              await new Promise<void>((r) => {
                waiter = r;
              });
            }
            while (queue.length > 0) {
              const ev = queue.shift();
              if (ev) yield ev;
            }
          }
        },
        currentSessionId: () => "stub_sess_1",
        isAlive: () => true,
        async close() {
          done = true;
          waiter?.();
        },
        async respondToInputRequest() {},
        async stopSubagent() {},
      };
    },
    async getLimits({ agent }) {
      return {
        agentId: agent.id,
        kind: agent.kind,
        available: true,
        plan: "pro",
        windows: [{ label: "5h", usedPercent: 20, remainingPercent: 80 }],
        fetchedAt: Date.now(),
      };
    },
    async listSkills({ agent }) {
      return [
        {
          name: "review",
          description: "Review PRs",
          source: "workspace",
          agentId: agent.id,
        },
      ];
    },
  };

  const basicRuntime: AgentRuntimeProvider = {
    kind: "basic",
    displayName: "Basic",
    async startSession() {
      throw new Error("unused");
    },
  };

  kernel.engine.register(
    definePlugin({
      manifest: {
        id: "test-parity-plugin",
        name: "Test Parity",
        version: "1.0.0",
        inject: { required: ["runtimes", "commands"], optional: [] },
        permissions: ["runtime:register"],
      },
      async setup(ctx) {
        await ctx.effect(() => ctx.service("runtimes").register(stubRuntime));
        await ctx.effect(() => ctx.service("runtimes").register(basicRuntime));
        await ctx.effect(() =>
          ctx.service("commands").register({
            name: "ping",
            description: "Ping command",
            supportsTargets: false,
            pluginId: "test-parity-plugin",
            async execute() {
              return { body: "pong" };
            },
          }),
        );
      },
    }),
  );

  await kernel.start();

  const setupRes = await kernel.httpApp.request("/api/core/auth/setup", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      setupToken: "setup-parity",
      username: "admin",
      displayName: "Admin",
      password: "password123",
      orgName: "Acme",
    }),
  });
  const setup = (await setupRes.json()) as {
    user: { id: string };
    token: string;
    org: { id: string };
  };

  const authHeaders = { Authorization: `Bearer ${setup.token}` };
  const jsonHeaders = { ...authHeaders, "Content-Type": "application/json" };

  const wsRes = await kernel.httpApp.request(`/api/core/orgs/${setup.org.id}/workspaces`, {
    method: "POST",
    headers: jsonHeaders,
    body: JSON.stringify({ name: "Main", path: workspaceDir }),
  });
  const workspace = (await wsRes.json()) as { id: string };

  const prjRes = await kernel.httpApp.request(`/api/core/orgs/${setup.org.id}/projects`, {
    method: "POST",
    headers: jsonHeaders,
    body: JSON.stringify({ name: "App", workspaceId: workspace.id }),
  });
  const project = (await prjRes.json()) as { id: string };

  const chRes = await kernel.httpApp.request(`/api/core/projects/${project.id}/channels`, {
    method: "POST",
    headers: jsonHeaders,
    body: JSON.stringify({ name: "general", type: "text" }),
  });
  const channel = (await chRes.json()) as { id: string };

  const agtRes = await kernel.httpApp.request(`/api/core/orgs/${setup.org.id}/agents`, {
    method: "POST",
    headers: jsonHeaders,
    body: JSON.stringify({
      kind: "stub",
      name: "Coder",
      handle: "coder",
      configWorkspaceId: workspace.id,
      defaultWorkspaceId: workspace.id,
      env: { SECRET_KEY: "super-secret-123", KEEP_KEY: "keep-val" },
    }),
  });
  const agent = (await agtRes.json()) as { id: string; env: Record<string, string> };

  await kernel.httpApp.request(`/api/core/channels/${channel.id}/members`, {
    method: "PUT",
    headers: jsonHeaders,
    body: JSON.stringify({ members: [{ agentId: agent.id }] }),
  });

  return {
    kernel,
    setup,
    authHeaders,
    jsonHeaders,
    workspace,
    project,
    channel,
    agent,
    setHoldNextRun: (v: boolean) => {
      holdNextRun = v;
    },
    releaseHoldRun: () => {
      holdRunResolve?.();
      holdRunResolve = null;
    },
  };
}

describe("Kernel HTTP Parity (M-FE1)", () => {
  test("/healthz returns buildVersion and /me/preferences gets & persists UserPreferences", async () => {
    const { kernel, authHeaders, jsonHeaders } = await setupBasicKernel({
      version: "2.1.0-dev.10+g0123456789ab",
      buildVersion: "2.1.0-dev.10+g0123456789ab-ui",
    });

    const health = await kernel.httpApp.request("/healthz");
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({
      status: "ok",
      version: "2.1.0-dev.10+g0123456789ab",
      buildVersion: "2.1.0-dev.10+g0123456789ab-ui",
    });

    const prefsGet = await kernel.httpApp.request("/api/core/me/preferences", {
      headers: authHeaders,
    });
    expect(prefsGet.status).toBe(200);
    expect(await prefsGet.json()).toEqual({
      showTtft: true,
      showTps: true,
      hideAvatars: false,
      theme: "dark",
      density: "comfortable",
    });

    const prefsPut = await kernel.httpApp.request("/api/core/me/preferences", {
      method: "PUT",
      headers: jsonHeaders,
      body: JSON.stringify({
        showTtft: false,
        hideAvatars: true,
        theme: "light",
        density: "compact",
      }),
    });
    expect(prefsPut.status).toBe(200);
    const updated = (await prefsPut.json()) as {
      showTtft: boolean;
      hideAvatars: boolean;
      theme: string;
    };
    expect(updated.showTtft).toBe(false);
    expect(updated.hideAvatars).toBe(true);
    expect(updated.theme).toBe("light");

    const prefsAfter = await kernel.httpApp.request("/api/core/me/preferences", {
      headers: authHeaders,
    });
    expect(await prefsAfter.json()).toEqual(updated);
  });

  test("project, channel, thread PATCH/DELETE, multipart thread create, members, export markdown, and search", async () => {
    const { kernel, setup, authHeaders, jsonHeaders, project, channel, agent } =
      await setupBasicKernel();

    // Create forum channel
    const forumRes = await kernel.httpApp.request(`/api/core/projects/${project.id}/channels`, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({ name: "forum", type: "forum" }),
    });
    const forum = (await forumRes.json()) as { id: string };

    // Rename channel + update settings
    const chPatch = await kernel.httpApp.request(`/api/core/channels/${forum.id}`, {
      method: "PATCH",
      headers: jsonHeaders,
      body: JSON.stringify({
        name: "discussions",
        settings: { teamMaxBatches: 2, teamMaxRuns: 4 },
      }),
    });
    expect(chPatch.status).toBe(200);
    const patchedCh = (await chPatch.json()) as {
      name: string;
      settings: { teamMaxBatches: number; teamMaxRuns: number };
    };
    expect(patchedCh.name).toBe("discussions");
    expect(patchedCh.settings.teamMaxBatches).toBe(2);

    // Assign agent to forum channel so initial thread post gets an agent reply with process steps
    await kernel.httpApp.request(`/api/core/channels/${forum.id}/members`, {
      method: "PUT",
      headers: jsonHeaders,
      body: JSON.stringify({ members: [{ agentId: agent.id }] }),
    });

    const hiddenPost = await kernel.httpApp.request(`/api/core/channels/${channel.id}/threads`, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({ title: "Invisible in a text channel" }),
    });
    expect(hiddenPost.status).toBe(400);
    expect(kernel.chat.listThreads(channel.id)).toHaveLength(0);

    const invalidTitle = new FormData();
    invalidTitle.set("title", "a".repeat(201));
    const tooLong = await kernel.httpApp.request(`/api/core/channels/${forum.id}/threads`, {
      method: "POST",
      headers: authHeaders,
      body: invalidTitle,
    });
    expect(tooLong.status).toBe(400);
    expect(kernel.chat.listThreads(forum.id)).toHaveLength(0);

    // Multipart thread create with body + file attachment
    const form = new FormData();
    form.set("title", "Auth Bug");
    form.set("body", "  Investigate token leak  ");
    form.append("files", new File(["trace-line-1"], "trace.txt", { type: "text/plain" }));

    const thrCreate = await kernel.httpApp.request(`/api/core/channels/${forum.id}/threads`, {
      method: "POST",
      headers: authHeaders,
      body: form,
    });
    expect(thrCreate.status).toBe(201);
    const createdPayload = (await thrCreate.json()) as {
      thread: { id: string; title: string };
      message?: { id: string; body: string; attachments: Array<{ id: string; filename: string }> };
    };
    expect(createdPayload.thread.title).toBe("Auth Bug");
    expect(createdPayload.message?.body).toBe("Investigate token leak");
    expect(createdPayload.message?.attachments).toHaveLength(1);
    expect(createdPayload.message?.attachments[0]?.filename).toBe("trace.txt");

    await kernel.orchestrator.waitForIdle(2_000);

    // PUT and GET /threads/:threadId/members
    const putMembers = await kernel.httpApp.request(
      `/api/core/threads/${createdPayload.thread.id}/members`,
      {
        method: "PUT",
        headers: jsonHeaders,
        body: JSON.stringify({ members: [{ agentId: agent.id }] }),
      },
    );
    expect(putMembers.status).toBe(200);

    const getMembers = await kernel.httpApp.request(
      `/api/core/threads/${createdPayload.thread.id}/members`,
      { headers: authHeaders },
    );
    expect(getMembers.status).toBe(200);
    const threadMembers = (await getMembers.json()) as Array<{
      agent: { id: string; env: Record<string, string> };
    }>;
    expect(threadMembers).toHaveLength(1);
    expect(threadMembers[0]?.agent.id).toBe(agent.id);
    expect(threadMembers[0]?.agent.env.SECRET_KEY).toBe("[REDACTED]");

    // Project search across thread title & message body
    const searchTitle = await kernel.httpApp.request(
      `/api/core/projects/${project.id}/search?q=Auth&limit=10`,
      { headers: authHeaders },
    );
    expect(searchTitle.status).toBe(200);
    const searchTitleJson = (await searchTitle.json()) as {
      hits: Array<{ kind: string; threadId: string }>;
    };
    expect(searchTitleJson.hits.some((h) => h.threadId === createdPayload.thread.id)).toBe(true);

    const searchMsg = await kernel.httpApp.request(
      `/api/core/projects/${project.id}/search?q=token+leak`,
      { headers: authHeaders },
    );
    expect(searchMsg.status).toBe(200);
    const searchMsgJson = (await searchMsg.json()) as {
      hits: Array<{ kind: string; messageId?: string }>;
    };
    expect(searchMsgJson.hits.some((h) => h.kind === "message")).toBe(true);

    // Thread markdown export with & without process=1
    const expPlain = await kernel.httpApp.request(
      `/api/core/threads/${createdPayload.thread.id}/export?format=markdown`,
      { headers: authHeaders },
    );
    expect(expPlain.status).toBe(200);
    expect(expPlain.headers.get("content-type")).toContain("text/markdown");
    expect(expPlain.headers.get("content-disposition")).toContain(".md");
    const plainMd = await expPlain.text();
    expect(plainMd).toContain("# Auth Bug");
    expect(plainMd).toContain("Investigate token leak");
    expect(plainMd).not.toContain("thinking step");

    const expWithProcess = await kernel.httpApp.request(
      `/api/core/threads/${createdPayload.thread.id}/export?format=markdown&process=1`,
      { headers: authHeaders },
    );
    expect(expWithProcess.status).toBe(200);
    const procMd = await expWithProcess.text();
    expect(procMd).toContain("read_file");

    // Thread PATCH & DELETE (archive)
    const thrPatch = await kernel.httpApp.request(`/api/core/threads/${createdPayload.thread.id}`, {
      method: "PATCH",
      headers: jsonHeaders,
      body: JSON.stringify({ title: "Auth Bug Fixed" }),
    });
    expect(thrPatch.status).toBe(200);
    expect(((await thrPatch.json()) as { title: string }).title).toBe("Auth Bug Fixed");

    const thrDel = await kernel.httpApp.request(`/api/core/threads/${createdPayload.thread.id}`, {
      method: "DELETE",
      headers: authHeaders,
    });
    expect(thrDel.status).toBe(204);

    // Project PATCH & DELETE
    const prjPatch = await kernel.httpApp.request(`/api/core/projects/${project.id}`, {
      method: "PATCH",
      headers: jsonHeaders,
      body: JSON.stringify({ name: "App Renamed" }),
    });
    expect(prjPatch.status).toBe(200);
    expect(((await prjPatch.json()) as { name: string }).name).toBe("App Renamed");

    // Archive channel
    const chDel = await kernel.httpApp.request(`/api/core/channels/${channel.id}`, {
      method: "DELETE",
      headers: authHeaders,
    });
    expect(chDel.status).toBe(204);

    // Delete project
    const prjDel = await kernel.httpApp.request(`/api/core/projects/${project.id}`, {
      method: "DELETE",
      headers: authHeaders,
    });
    expect(prjDel.status).toBe(204);
    expect(setup.org.id).toBeTruthy();
  });

  test("agent env is scoped to organization admins and never cached or returned in lists", async () => {
    const { kernel, setup, authHeaders, agent, workspace, project, channel } =
      await setupBasicKernel();
    const url = `/api/core/agents/${agent.id}/env`;
    const get = (path = url) => kernel.httpApp.request(path, { headers: authHeaders });
    expect((await kernel.httpApp.request(url)).status).toBe(401);
    expect((await get("/api/core/agents/missing/env")).status).toBe(404);
    const env = await get();
    expect(env.headers.get("cache-control")).toBe("no-store");
    expect(await env.json()).toEqual({ SECRET_KEY: "super-secret-123", KEEP_KEY: "keep-val" });
    const agents = await get(`/api/core/orgs/${setup.org.id}/agents`);
    expect(await agents.json()).toMatchObject([{ env: { SECRET_KEY: "[REDACTED]" } }]);
    const membership = eq(orgMembers.userId, setup.user.id);
    kernel.db.db.update(orgMembers).set({ role: "admin" }).where(membership).run();
    expect((await get()).status).toBe(200);
    kernel.db.db.update(orgMembers).set({ role: "member" }).where(membership).run();
    expect((await get()).status).toBe(403);
    // Members can still resolve the agent's workspace and project without reading secrets.
    for (const [path, id] of [
      [`orgs/${setup.org.id}/workspaces`, workspace.id],
      [`orgs/${setup.org.id}/projects`, project.id],
      [`projects/${project.id}/channels`, channel.id],
      [`orgs/${setup.org.id}/agents`, agent.id],
    ] as const) {
      const result = await get(`/api/core/${path}`);
      expect(result.status).toBe(200);
      const body = await result.text();
      expect(body).toContain(id);
      expect(body).not.toContain("super-secret-123");
    }
    kernel.db.db.delete(orgMembers).where(membership).run();
    expect((await get()).status).toBe(403);
  });

  test("agent PATCH preserves [REDACTED] secrets + applies envPatch, limits, channels, and DELETE", async () => {
    const { kernel, authHeaders, jsonHeaders, workspace, channel, agent } =
      await setupBasicKernel();

    expect(agent.env.SECRET_KEY).toBe("[REDACTED]");

    // Sending env with "[REDACTED]" must NOT overwrite existing secret in DB
    const patchRedacted = await kernel.httpApp.request(`/api/core/agents/${agent.id}`, {
      method: "PATCH",
      headers: jsonHeaders,
      body: JSON.stringify({
        name: "Coder v2",
        env: { SECRET_KEY: "[REDACTED]", NEW_KEY: "new-val" },
      }),
    });
    expect(patchRedacted.status).toBe(200);
    const storedAfter = kernel.chat.getAgent(agent.id);
    expect(storedAfter?.name).toBe("Coder v2");
    expect(storedAfter?.env.SECRET_KEY).toBe("super-secret-123");
    expect(storedAfter?.env.NEW_KEY).toBe("new-val");
    expect(storedAfter?.env.KEEP_KEY).toBeUndefined();

    // envPatch set + unset
    const patchEnv = await kernel.httpApp.request(`/api/core/agents/${agent.id}`, {
      method: "PATCH",
      headers: jsonHeaders,
      body: JSON.stringify({
        envPatch: { set: { ADDED_KEY: "added" }, unset: ["NEW_KEY"] },
      }),
    });
    expect(patchEnv.status).toBe(200);
    const storedPatch = kernel.chat.getAgent(agent.id);
    expect(storedPatch?.env.SECRET_KEY).toBe("super-secret-123");
    expect(storedPatch?.env.ADDED_KEY).toBe("added");
    expect(storedPatch?.env.NEW_KEY).toBeUndefined();

    // GET /agents/:id/limits
    const limitsRes = await kernel.httpApp.request(`/api/core/agents/${agent.id}/limits`, {
      headers: authHeaders,
    });
    expect(limitsRes.status).toBe(200);
    const limits = (await limitsRes.json()) as { available: boolean; plan?: string };
    expect(limits.available).toBe(true);
    expect(limits.plan).toBe("pro");

    // Agent on runtime without getLimits falls back cleanly
    if (!storedPatch) throw new Error("missing storedPatch");
    const basicAgtRes = await kernel.httpApp.request(`/api/core/orgs/${storedPatch.orgId}/agents`, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({
        kind: "basic",
        name: "Basic",
        handle: "basic",
        configWorkspaceId: workspace.id,
      }),
    });
    const basicAgent = (await basicAgtRes.json()) as { id: string };
    const basicLimitsRes = await kernel.httpApp.request(
      `/api/core/agents/${basicAgent.id}/limits`,
      {
        headers: authHeaders,
      },
    );
    expect(basicLimitsRes.status).toBe(200);
    expect(((await basicLimitsRes.json()) as { available: boolean }).available).toBe(false);

    // GET /agents/:id/channels
    const chRes = await kernel.httpApp.request(`/api/core/agents/${agent.id}/channels`, {
      headers: authHeaders,
    });
    expect(chRes.status).toBe(200);
    const boundChannels = (await chRes.json()) as Array<{ id: string }>;
    expect(boundChannels.map((c) => c.id)).toContain(channel.id);

    // DELETE /agents/:id
    const delRes = await kernel.httpApp.request(`/api/core/agents/${agent.id}`, {
      method: "DELETE",
      headers: authHeaders,
    });
    expect(delRes.status).toBe(204);
    expect(kernel.chat.getAgent(agent.id)).toBeNull();
  });

  test("message edit, delete (authz checks), retry (409 while running), context, skills, subagents/stop, mcp/setup", async () => {
    const {
      kernel,
      setup,
      authHeaders,
      jsonHeaders,
      channel,
      agent,
      setHoldNextRun,
      releaseHoldRun,
    } = await setupBasicKernel();

    const blank = await kernel.httpApp.request(
      `/api/core/conversations/channel/${channel.id}/messages`,
      { method: "POST", headers: jsonHeaders, body: JSON.stringify({ body: "  \n   " }) },
    );
    expect(blank.status).toBe(400);

    // Send a user message -> agent replies
    const sendRes = await kernel.httpApp.request(
      `/api/core/conversations/channel/${channel.id}/messages`,
      {
        method: "POST",
        headers: jsonHeaders,
        body: JSON.stringify({ body: "   first question   " }),
      },
    );
    expect(sendRes.status).toBe(201);
    const userMsg = (await sendRes.json()) as { id: string; body: string };
    expect(userMsg.body).toBe("first question");
    await kernel.orchestrator.waitForIdle(2_000);

    // List messages -> user + agent reply
    const listRes1 = await kernel.httpApp.request(
      `/api/core/conversations/channel/${channel.id}/messages`,
      { headers: authHeaders },
    );
    const msgs1 = (await listRes1.json()) as Array<{
      id: string;
      senderType: string;
      body: string;
    }>;
    expect(msgs1).toHaveLength(2);
    const botMsg = msgs1[1];
    if (!botMsg) throw new Error("missing botMsg");
    expect(botMsg.senderType).toBe("agent");

    // Edit user message
    const editRes = await kernel.httpApp.request(`/api/core/messages/${userMsg.id}`, {
      method: "PATCH",
      headers: jsonHeaders,
      body: JSON.stringify({ body: "edited question" }),
    });
    expect(editRes.status).toBe(200);
    expect(((await editRes.json()) as { body: string }).body).toBe("edited question");

    // Empty body rejected with 400
    const emptyEdit = await kernel.httpApp.request(`/api/core/messages/${userMsg.id}`, {
      method: "PATCH",
      headers: jsonHeaders,
      body: JSON.stringify({ body: "   " }),
    });
    expect(emptyEdit.status).toBe(400);

    // Add second org member (non-admin) -> cannot edit or delete admin's message (403)
    const now = Date.now();
    kernel.db.db
      .insert(users)
      .values({
        id: "usr_member2",
        username: "member2",
        displayName: "Member 2",
        passwordHash: await Bun.password.hash("secret123", { algorithm: "bcrypt", cost: 4 }),
        createdAt: now,
        updatedAt: now,
      })
      .run();
    kernel.db.db
      .insert(orgMembers)
      .values({
        orgId: setup.org.id,
        userId: "usr_member2",
        role: "member",
        createdAt: now,
      })
      .run();
    const login2Res = await kernel.httpApp.request("/api/core/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: "member2", password: "secret123" }),
    });
    const { token: token2 } = (await login2Res.json()) as { token: string };

    const forbiddenEdit = await kernel.httpApp.request(`/api/core/messages/${userMsg.id}`, {
      method: "PATCH",
      headers: { Authorization: `Bearer ${token2}`, "Content-Type": "application/json" },
      body: JSON.stringify({ body: "hijack" }),
    });
    expect(forbiddenEdit.status).toBe(403);

    const forbiddenDel = await kernel.httpApp.request(`/api/core/messages/${userMsg.id}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${token2}` },
    });
    expect(forbiddenDel.status).toBe(403);

    // Retry trailing bot message
    setHoldNextRun(true);
    const retryRes = await kernel.httpApp.request(
      `/api/core/conversations/channel/${channel.id}/retry`,
      {
        method: "POST",
        headers: jsonHeaders,
        body: JSON.stringify({ messageId: botMsg.id }),
      },
    );
    expect(retryRes.status).toBe(200);

    // While running, another retry returns 409
    const retryConflict = await kernel.httpApp.request(
      `/api/core/conversations/channel/${channel.id}/retry`,
      {
        method: "POST",
        headers: jsonHeaders,
        body: JSON.stringify({}),
      },
    );
    expect(retryConflict.status).toBe(409);

    releaseHoldRun();
    await kernel.orchestrator.waitForIdle(2_000);

    // Seed context usage on agent_sessions & query GET /conversations/:type/:id/context
    kernel.db.db
      .update(agentSessions)
      .set({
        contextUsageJson: JSON.stringify({
          totalTokens: 1500,
          contextWindowTokens: 200000,
          model: "claude-sonnet-4-5",
        }),
      })
      .where(eq(agentSessions.agentId, agent.id))
      .run();

    const ctxRes = await kernel.httpApp.request(
      `/api/core/conversations/channel/${channel.id}/context`,
      { headers: authHeaders },
    );
    expect(ctxRes.status).toBe(200);
    const ctxJson = (await ctxRes.json()) as {
      sessions: Array<{ agentId: string; contextTokens?: number; contextWindow?: number }>;
    };
    expect(ctxJson.sessions).toHaveLength(1);
    expect(ctxJson.sessions[0]?.contextTokens).toBe(1500);
    expect(ctxJson.sessions[0]?.contextWindow).toBe(200000);

    // GET /conversations/:type/:id/skills
    const skillsRes = await kernel.httpApp.request(
      `/api/core/conversations/channel/${channel.id}/skills`,
      { headers: authHeaders },
    );
    expect(skillsRes.status).toBe(200);
    const skills = (await skillsRes.json()) as Array<{ name: string; agentHandle?: string }>;
    expect(skills.some((s) => s.name === "ping")).toBe(true);
    expect(skills.some((s) => s.name === "review" && s.agentHandle === "coder")).toBe(true);

    // POST /conversations/:type/:id/subagents/stop
    const stopRes = await kernel.httpApp.request(
      `/api/core/conversations/channel/${channel.id}/subagents/stop`,
      {
        method: "POST",
        headers: jsonHeaders,
        body: JSON.stringify({ subagentId: "tc_1" }),
      },
    );
    expect(stopRes.status).toBe(200);
    expect(await stopRes.json()).toEqual({ stopped: false });

    // GET /mcp/setup
    const mcpSetup = await kernel.httpApp.request("/api/core/mcp/setup", {
      headers: authHeaders,
    });
    expect(mcpSetup.status).toBe(200);
    const setupPayload = (await mcpSetup.json()) as { command: string };
    expect(typeof setupPayload.command).toBe("string");

    // DELETE message
    const delRes = await kernel.httpApp.request(`/api/core/messages/${userMsg.id}`, {
      method: "DELETE",
      headers: authHeaders,
    });
    expect(delRes.status).toBe(204);
    expect(kernel.chat.getMessage(userMsg.id)).toBeNull();
  });

  test("enforces 404, 400, 403 error boundaries and limits error fallback", async () => {
    const { kernel, setup, authHeaders, jsonHeaders, project, channel } = await setupBasicKernel();

    // Register a runtime whose getLimits throws
    kernel.runtimes.register({
      kind: "throwing",
      displayName: "Throwing",
      async startSession() {
        throw new Error("unused");
      },
      async getLimits() {
        throw new Error("probe crashed");
      },
    });
    const ws = kernel.chat.listWorkspaces(setup.org.id)[0];
    if (!ws) throw new Error("missing workspace");
    const throwAgt = kernel.chat.createAgent({
      orgId: setup.org.id,
      kind: "throwing",
      name: "Thrower",
      handle: "thrower",
      configWorkspaceId: ws.id,
    });

    const limErr = await kernel.httpApp.request(`/api/core/agents/${throwAgt.id}/limits`, {
      headers: authHeaders,
    });
    expect(limErr.status).toBe(200);
    const limBody = (await limErr.json()) as { available: boolean; error?: string };
    expect(limBody.available).toBe(false);
    expect(limBody.error).toContain("probe crashed");

    expect(
      (
        await kernel.httpApp.request("/api/core/projects/prj_missing", {
          method: "DELETE",
          headers: authHeaders,
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await kernel.httpApp.request(`/api/core/projects/${project.id}`, {
          method: "PATCH",
          headers: jsonHeaders,
          body: JSON.stringify({ workspaceId: "wks_invalid" }),
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await kernel.httpApp.request("/api/core/channels/chn_missing", {
          method: "DELETE",
          headers: authHeaders,
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await kernel.httpApp.request("/api/core/threads/thr_missing/members", {
          headers: authHeaders,
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await kernel.httpApp.request("/api/core/agents/agt_missing", {
          method: "DELETE",
          headers: authHeaders,
        })
      ).status,
    ).toBe(404);

    // Multipart thread create missing title -> 400
    const badForm = new FormData();
    badForm.set("title", "   ");
    expect(
      (
        await kernel.httpApp.request(`/api/core/channels/${channel.id}/threads`, {
          method: "POST",
          headers: authHeaders,
          body: badForm,
        })
      ).status,
    ).toBe(400);
  });

  test("opening a disk DB waits for another process to release SQLite before enabling WAL", async () => {
    const path = join(makeTempDir("agentx-db-lock-"), "test.db");
    // Use an independent process: the synchronous SQLite busy handler blocks this event loop.
    const owner = Bun.spawn(
      [
        process.execPath,
        "-e",
        `import { Database } from "bun:sqlite";
         const db = new Database(process.argv.at(-1));
         db.exec("BEGIN EXCLUSIVE; CREATE TABLE previous_owner(id INTEGER);");
         console.log("locked");
         await Bun.stdin.text();
         await Bun.sleep(100);
         db.exec("COMMIT");
         db.close();`,
        path,
      ],
      { stdin: "pipe", stdout: "pipe", stderr: "inherit" },
    );
    try {
      const ready = await owner.stdout.getReader().read();
      expect(new TextDecoder().decode(ready.value).trim()).toBe("locked");
      owner.stdin.end();
      const db = openKernelDatabase(path);
      try {
        expect(db.sqlite.query("SELECT * FROM previous_owner").all()).toEqual([]);
        expect(db.sqlite.query("PRAGMA journal_mode").get()).toEqual({ journal_mode: "wal" });
        expect(db.sqlite.query("PRAGMA busy_timeout").get()).toEqual({ timeout: 5000 });
      } finally {
        db.close();
      }
      expect(await owner.exited).toBe(0);
    } finally {
      if (owner.exitCode === null) owner.kill();
      await owner.exited;
    }
  });

  test("creates secondary SQLite indexes and configures WAL + synchronous=NORMAL on disk DB", () => {
    const dir = makeTempDir("agentx-db-pragma-");
    const kdb = openKernelDatabase(join(dir, "test.db"));
    try {
      const syncRow = kdb.sqlite.query<{ synchronous: number }, []>("PRAGMA synchronous;").get();
      expect(syncRow?.synchronous).toBe(1);
      const indexes = kdb.sqlite
        .query<{ name: string }, []>(
          "SELECT name FROM sqlite_master WHERE type = 'index' AND name NOT LIKE 'sqlite_%'",
        )
        .all()
        .map((r) => r.name);
      for (const expected of [
        "attachments_message_idx",
        "messages_reply_to_idx",
        "org_members_user_idx",
        "threads_project_arch_upd_idx",
        "threads_channel_idx",
        "channels_project_idx",
        "agents_org_idx",
        "projects_org_idx",
      ]) {
        expect(indexes).toContain(expected);
      }
    } finally {
      kdb.close();
    }
  });
});
