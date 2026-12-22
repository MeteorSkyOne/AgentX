import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { definePlugin } from "@agentx/plugin-sdk";
import type { AgentRuntimeProvider, RuntimeEvent } from "@agentx/protocol";
import { openKernelDatabase } from "../src/db/database.ts";
import { type AgentXKernel, createKernel } from "../src/kernel.ts";
import { migrateV1Core } from "../src/migrate-v1.ts";
import { AuthService } from "../src/services/auth.ts";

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

async function setupHttpEnv(options?: { passwordHashCost?: number }) {
  const dataDir = makeTempDir("agentx-m1-data-");
  const wsDir = makeTempDir("agentx-m1-ws-");
  const kernel = createKernel({
    dbPath: ":memory:",
    dataDir,
    setupToken: "tok-m1",
    passwordHashCost: options?.passwordHashCost,
  });
  kernels.push(kernel);

  const stub: AgentRuntimeProvider = {
    kind: "stub",
    displayName: "Stub",
    async startSession() {
      const queue: RuntimeEvent[] = [];
      let done = false;
      let waiter: (() => void) | null = null;
      const push = (ev: RuntimeEvent) => {
        queue.push(ev);
        if (ev.type === "completed" || ev.type === "failed" || ev.type === "canceled") done = true;
        waiter?.();
        waiter = null;
      };
      return {
        async send(input) {
          push({ type: "delta", text: `ok:${input.prompt}` });
          push({ type: "completed", text: `ok:${input.prompt}` });
        },
        async *events() {
          while (!done || queue.length > 0) {
            if (queue.length === 0) {
              await new Promise<void>((r) => {
                waiter = r;
              });
            }
            const ev = queue.shift();
            if (ev) yield ev;
          }
        },
        currentSessionId: () => "stub_m1",
        isAlive: () => true,
        async close() {
          done = true;
          waiter?.();
        },
        async respondToInputRequest() {},
      };
    },
  };
  kernel.runtimes.register(stub);
  await kernel.start();

  const setupRes = await kernel.httpApp.request("/api/core/auth/setup", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      setupToken: "tok-m1",
      username: "admin",
      displayName: "Admin User",
      password: "password123",
      orgName: "Org One",
    }),
  });
  const setup = (await setupRes.json()) as {
    user: { id: string };
    token: string;
    org: { id: string };
  };
  const authHeaders = { Authorization: `Bearer ${setup.token}` };
  const jsonHeaders = { ...authHeaders, "Content-Type": "application/json" };

  const ws = (await (
    await kernel.httpApp.request(`/api/core/orgs/${setup.org.id}/workspaces`, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({ name: "WS", path: wsDir }),
    })
  ).json()) as { id: string };

  const prj = (await (
    await kernel.httpApp.request(`/api/core/orgs/${setup.org.id}/projects`, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({ name: "Project", workspaceId: ws.id }),
    })
  ).json()) as { id: string };

  const textChannel = (await (
    await kernel.httpApp.request(`/api/core/projects/${prj.id}/channels`, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({ name: "general", type: "text" }),
    })
  ).json()) as { id: string };

  const forumChannel = (await (
    await kernel.httpApp.request(`/api/core/projects/${prj.id}/channels`, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({ name: "forum", type: "forum" }),
    })
  ).json()) as { id: string; projectId: string };

  return { kernel, setup, authHeaders, jsonHeaders, ws, prj, textChannel, forumChannel };
}

describe("M1 Behavioral Parity Regressions", () => {
  test("D-06 / D-07: passwordless migration bootstrap, 72-byte/username validation, cost config & resetAdminCredentials", async () => {
    const db = openKernelDatabase(":memory:");
    try {
      const now = Date.now();
      db.sqlite
        .query(
          "INSERT INTO users (id, username, display_name, password_hash, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
        )
        .run("usr_mig", "legacy_user", "Legacy Admin", "", now, now);
      db.sqlite
        .query("INSERT INTO organizations (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)")
        .run("org_mig", "Legacy Org", now, now);
      db.sqlite
        .query("INSERT INTO org_members (org_id, user_id, role, created_at) VALUES (?, ?, ?, ?)")
        .run("org_mig", "usr_mig", "owner", now);

      const auth = new AuthService(db, { setupToken: "mig-tok", passwordHashCost: 5 });
      expect(auth.getStatus()).toEqual({ needsSetup: true });
      await expect(auth.login("legacy_user", "")).rejects.toThrow(/invalid/i);

      // Reject > 72-byte password and invalid username
      await expect(
        auth.setupAdmin({
          setupToken: "mig-tok",
          username: "bad user!",
          displayName: "Admin",
          password: "password123",
        }),
      ).rejects.toThrow(/invalid username/i);
      await expect(
        auth.setupAdmin({
          setupToken: "mig-tok",
          username: "owner.1",
          displayName: "Admin",
          password: "a".repeat(73),
        }),
      ).rejects.toThrow(/72 bytes/i);

      // In-place setup updates migrated passwordless user & preserves org
      const res = await auth.setupAdmin({
        setupToken: "mig-tok",
        username: "owner.1",
        displayName: "Bootstrapped",
        password: "password123",
      });
      expect(res.user.id).toBe("usr_mig");
      expect(res.org.id).toBe("org_mig");
      expect(auth.getStatus()).toEqual({ needsSetup: false });

      const storedHash = db.sqlite
        .query<{ password_hash: string }, [string]>("SELECT password_hash FROM users WHERE id = ?")
        .get("usr_mig")?.password_hash;
      expect(storedHash).toMatch(/^\$2[aby]\$05\$/);

      // resetAdminCredentials updates credentials and revokes all existing sessions
      const revoked: string[] = [];
      const unsub = auth.onLogout((h) => revoked.push(h));
      const updatedUser = await auth.resetAdminCredentials("new_admin", "new-password-123");
      unsub();

      expect(updatedUser.id).toBe("usr_mig");
      expect(updatedUser.username).toBe("new_admin");
      expect(auth.authenticate(res.token)).toBeNull();
      expect(revoked).toHaveLength(1);
      const loginNew = await auth.login("new_admin", "new-password-123");
      expect(loginNew.user.id).toBe("usr_mig");

      // Default cost resolves to 10 outside NODE_ENV=test
      const prevEnv = process.env.NODE_ENV;
      try {
        process.env.NODE_ENV = "production";
        const prodAuth = new AuthService(db, { setupToken: "x" });
        const resetProd = await prodAuth.resetAdminCredentials("prod_admin", "prod-password-123");
        expect(resetProd.username).toBe("prod_admin");
        const prodHash = db.sqlite
          .query<{ password_hash: string }, [string]>(
            "SELECT password_hash FROM users WHERE id = ?",
          )
          .get("usr_mig")?.password_hash;
        expect(prodHash).toMatch(/^\$2[aby]\$10\$/);
      } finally {
        process.env.NODE_ENV = prevEnv;
      }
    } finally {
      db.close();
    }
  });

  test("D-09: migrate-v1 defaults null channel team budgets to 6 / 12", () => {
    const dir = makeTempDir("agentx-m1-v1-");
    const v1Path = join(dir, "v1.db");
    const v1 = new Database(v1Path, { create: true });
    v1.exec(`
      CREATE TABLE users (id TEXT PRIMARY KEY, username TEXT, display_name TEXT NOT NULL, password_hash TEXT, password_updated_at TEXT, created_at TEXT NOT NULL);
      CREATE TABLE organizations (id TEXT PRIMARY KEY, name TEXT NOT NULL, created_at TEXT NOT NULL);
      CREATE TABLE memberships (org_id TEXT NOT NULL, user_id TEXT NOT NULL, role TEXT NOT NULL, created_at TEXT NOT NULL);
      CREATE TABLE workspaces (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, type TEXT NOT NULL, name TEXT NOT NULL, path TEXT NOT NULL, created_by TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE projects (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, name TEXT NOT NULL, workspace_id TEXT NOT NULL, created_by TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE channels (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, project_id TEXT NOT NULL, type TEXT NOT NULL, name TEXT NOT NULL, team_max_batches INTEGER, team_max_runs INTEGER, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, archived_at TEXT);
      CREATE TABLE threads (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, project_id TEXT NOT NULL, channel_id TEXT NOT NULL, title TEXT NOT NULL, created_by TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, archived_at TEXT);
      CREATE TABLE bot_users (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, display_name TEXT NOT NULL, created_at TEXT NOT NULL);
      CREATE TABLE agents (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, bot_user_id TEXT NOT NULL, kind TEXT NOT NULL, name TEXT NOT NULL, handle TEXT NOT NULL, description TEXT DEFAULT '', system_prompt TEXT DEFAULT '', system_prompt_mode TEXT DEFAULT 'append', model TEXT DEFAULT '', effort TEXT DEFAULT '', config_workspace_id TEXT NOT NULL, default_workspace_id TEXT, enabled INTEGER DEFAULT 1, fast_mode INTEGER DEFAULT 0, yolo_mode INTEGER DEFAULT 0, env_json TEXT DEFAULT '{}', created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE channel_agents (channel_id TEXT NOT NULL, agent_id TEXT NOT NULL, run_workspace_id TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE thread_agents (thread_id TEXT NOT NULL, agent_id TEXT NOT NULL, created_at TEXT NOT NULL);
      CREATE TABLE conversation_bindings (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, conversation_type TEXT NOT NULL, conversation_id TEXT NOT NULL, agent_id TEXT NOT NULL, workspace_id TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE messages (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, conversation_type TEXT NOT NULL, conversation_id TEXT NOT NULL, sender_type TEXT NOT NULL, sender_id TEXT NOT NULL, kind TEXT NOT NULL, body TEXT NOT NULL, metadata_json TEXT DEFAULT '{}', reply_to_message_id TEXT, created_at TEXT NOT NULL);
      INSERT INTO users VALUES ('u1', 'u1', 'User 1', '', NULL, '2026-01-01T00:00:00Z');
      INSERT INTO organizations VALUES ('o1', 'Org', '2026-01-01T00:00:00Z');
      INSERT INTO memberships VALUES ('o1', 'u1', 'owner', '2026-01-01T00:00:00Z');
      INSERT INTO workspaces VALUES ('w1', 'o1', 'local', 'W', '/tmp', 'u1', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
      INSERT INTO projects VALUES ('p1', 'o1', 'P', 'w1', 'u1', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
      INSERT INTO channels VALUES ('c1', 'o1', 'p1', 'text', 'general', NULL, NULL, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', NULL);
    `);
    v1.close();

    const target = openKernelDatabase(":memory:");
    try {
      migrateV1Core(v1Path, target);
      const row = target.sqlite
        .query<{ settings_json: string }, [string]>(
          "SELECT settings_json FROM channels WHERE id = ?",
        )
        .get("c1");
      expect(JSON.parse(row?.settings_json ?? "{}")).toEqual({
        teamMaxBatches: 6,
        teamMaxRuns: 12,
      });
    } finally {
      target.close();
    }
  });

  test("D-10 & D-11: agent handle validation/update/soft-delete reuse, org channels, thread order & member guards", async () => {
    const { kernel, setup, authHeaders, jsonHeaders, ws, textChannel, forumChannel } =
      await setupHttpEnv();

    // Invalid handle rejected
    const badHandle = await kernel.httpApp.request(`/api/core/orgs/${setup.org.id}/agents`, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({
        kind: "stub",
        name: "Bad",
        handle: "bad handle!",
        configWorkspaceId: ws.id,
      }),
    });
    expect(badHandle.status).toBe(400);

    // Create two agents
    const a1 = (await (
      await kernel.httpApp.request(`/api/core/orgs/${setup.org.id}/agents`, {
        method: "POST",
        headers: jsonHeaders,
        body: JSON.stringify({
          kind: "stub",
          name: "Alpha",
          handle: "alpha",
          configWorkspaceId: ws.id,
          defaultWorkspaceId: ws.id,
        }),
      })
    ).json()) as { id: string; handle: string };

    const a2 = (await (
      await kernel.httpApp.request(`/api/core/orgs/${setup.org.id}/agents`, {
        method: "POST",
        headers: jsonHeaders,
        body: JSON.stringify({
          kind: "stub",
          name: "Beta",
          handle: "beta",
          configWorkspaceId: ws.id,
          defaultWorkspaceId: ws.id,
        }),
      })
    ).json()) as { id: string; handle: string };

    // PATCH agent handle uniqueness + valid rename
    const dupPatch = await kernel.httpApp.request(`/api/core/agents/${a1.id}`, {
      method: "PATCH",
      headers: jsonHeaders,
      body: JSON.stringify({ handle: "beta" }),
    });
    expect(dupPatch.status).toBe(400);

    const okPatch = await kernel.httpApp.request(`/api/core/agents/${a1.id}`, {
      method: "PATCH",
      headers: jsonHeaders,
      body: JSON.stringify({ handle: "alpha_v2" }),
    });
    expect(okPatch.status).toBe(200);
    expect(((await okPatch.json()) as { handle: string }).handle).toBe("alpha_v2");

    // GET /orgs/:orgId/channels
    const orgChRes = await kernel.httpApp.request(`/api/core/orgs/${setup.org.id}/channels`, {
      headers: authHeaders,
    });
    expect(orgChRes.status).toBe(200);
    const orgChannels = (await orgChRes.json()) as Array<{ id: string }>;
    expect(orgChannels.map((c) => c.id)).toEqual([textChannel.id, forumChannel.id]);

    // Bind only a1 to forumChannel, create two threads
    await kernel.httpApp.request(`/api/core/channels/${forumChannel.id}/members`, {
      method: "PUT",
      headers: jsonHeaders,
      body: JSON.stringify({ members: [{ agentId: a1.id }] }),
    });

    const t1 = (await (
      await kernel.httpApp.request(`/api/core/channels/${forumChannel.id}/threads`, {
        method: "POST",
        headers: jsonHeaders,
        body: JSON.stringify({ title: "First" }),
      })
    ).json()) as { id: string; updatedAt: number };
    await Bun.sleep(5);
    const t2 = (await (
      await kernel.httpApp.request(`/api/core/channels/${forumChannel.id}/threads`, {
        method: "POST",
        headers: jsonHeaders,
        body: JSON.stringify({ title: "Second" }),
      })
    ).json()) as { id: string };

    // Thread title trim validation
    const whitespacePatch = await kernel.httpApp.request(`/api/core/threads/${t1.id}`, {
      method: "PATCH",
      headers: jsonHeaders,
      body: JSON.stringify({ title: "   " }),
    });
    expect(whitespacePatch.status).toBe(400);

    const renameT1 = await kernel.httpApp.request(`/api/core/threads/${t1.id}`, {
      method: "PATCH",
      headers: jsonHeaders,
      body: JSON.stringify({ title: "  First Updated  " }),
    });
    expect(renameT1.status).toBe(200);
    expect(await renameT1.json()).toMatchObject({
      title: "First Updated",
      updatedAt: t1.updatedAt,
    });

    // Renaming an older post preserves catalog order.
    const listedThreads = (await (
      await kernel.httpApp.request(`/api/core/channels/${forumChannel.id}/threads`, {
        headers: authHeaders,
      })
    ).json()) as Array<{ id: string }>;
    expect(listedThreads.map((t) => t.id)).toEqual([t2.id, t1.id]);

    // PUT /threads/:id/members rejects empty list & non-channel member a2
    expect(
      (
        await kernel.httpApp.request(`/api/core/threads/${t1.id}/members`, {
          method: "PUT",
          headers: jsonHeaders,
          body: JSON.stringify({ members: [] }),
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await kernel.httpApp.request(`/api/core/threads/${t1.id}/members`, {
          method: "PUT",
          headers: jsonHeaders,
          body: JSON.stringify({ members: [{ agentId: a2.id }] }),
        })
      ).status,
    ).toBe(400);

    // Agent reply in t1 before soft-delete, then delete a1 & reuse handle "alpha_v2"
    const msgByDeleted = kernel.chat.createMessage({
      orgId: setup.org.id,
      conversationType: "thread",
      conversationId: t1.id,
      senderType: "agent",
      senderId: a1.id,
      body: "From alpha_v2 before delete",
    });
    kernel.chat.createMessage({
      orgId: setup.org.id,
      conversationType: "thread",
      conversationId: t1.id,
      senderType: "user",
      senderId: setup.user.id,
      body: "Followup",
      replyToId: msgByDeleted.id,
    });

    const delAgent = await kernel.httpApp.request(`/api/core/agents/${a1.id}`, {
      method: "DELETE",
      headers: authHeaders,
    });
    expect(delAgent.status).toBe(204);
    expect(kernel.chat.getAgent(a1.id)).toBeNull();
    expect(kernel.chat.listAgents(setup.org.id).map((a) => a.id)).toEqual([a2.id]);
    expect(kernel.chat.resolveConversationMembers("channel", forumChannel.id)).toEqual([]);

    // Recreate new agent reusing "alpha_v2"
    const recreate = await kernel.httpApp.request(`/api/core/orgs/${setup.org.id}/agents`, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({
        kind: "stub",
        name: "Alpha Reborn",
        handle: "alpha_v2",
        configWorkspaceId: ws.id,
      }),
    });
    expect(recreate.status).toBe(201);

    // Export and listMessages still resolve deleted agent name cleanly without __deleted_ suffix
    const exp = await kernel.httpApp.request(`/api/core/threads/${t1.id}/export?format=markdown`, {
      headers: authHeaders,
    });
    const expText = await exp.text();
    expect(expText).toContain("Alpha (@alpha_v2)");
    expect(expText).toContain("Replying to [1]");
    expect(expText).not.toContain("__deleted_");

    const msgs = kernel.chat.listMessages("thread", t1.id);
    expect(msgs[1]?.replyTo?.senderName).toBe("Alpha");
  });

  test("HTTP attachment downloads leave a live subprocess stdout readable", async () => {
    const { kernel, authHeaders, textChannel } = await setupHttpEnv();
    const bytes = Buffer.alloc(1_648_543, "0123456789abcdef");
    const form = new FormData();
    form.append("files", new File([bytes], "download.bin"));
    const upload = await kernel.httpApp.request(
      `/api/core/conversations/channel/${textChannel.id}/messages`,
      { method: "POST", headers: authHeaders, body: form },
    );
    expect(upload.status).toBe(201);
    const { attachments } = (await upload.json()) as { attachments: [{ id: string }] };
    // The regression requires Bun.serve to actually send the body over a socket.
    const server = kernel.listen(0, "127.0.0.1");
    const url = `http://127.0.0.1:${server.port}/api/core/attachments/${attachments[0].id}/content`;
    const child = Bun.spawn(["cat"], { stdin: "pipe", stdout: "pipe", detached: true });
    const reader = child.stdout.getReader();
    const echo = async (pending: ReturnType<typeof reader.read>) => {
      await child.stdin.write("x");
      await child.stdin.flush();
      const { done, value } = await pending;
      expect(child.exitCode).toBeNull();
      expect(done).toBe(false);
      expect(new TextDecoder().decode(value)).toBe("x");
    };
    try {
      await echo(reader.read());
      for (const range of [false, false, true, true]) {
        const pending = reader.read();
        const res = await fetch(url, {
          headers: range ? { ...authHeaders, Range: "bytes=17-1600000" } : authHeaders,
        });
        const expected = range ? bytes.subarray(17, 1_600_001) : bytes;
        expect(res.status).toBe(range ? 206 : 200);
        expect(res.headers.get("Content-Range")).toBe(
          range ? `bytes 17-1600000/${bytes.length}` : null,
        );
        expect(Buffer.from(await res.arrayBuffer()).equals(expected)).toBe(true);
        await echo(pending);
        expect(res.headers.get("Content-Length")).toBe(String(expected.length));
      }
    } finally {
      child.kill();
      await child.exited;
      reader.releaseLock();
    }
  });

  test("D-13: attachment caps, 0-byte rejection, magic sniffing, UTF-8, Range 206/416, RFC 5987 & XSS guards", async () => {
    const { kernel, authHeaders, textChannel } = await setupHttpEnv();

    // > 5 files -> 400
    const tooMany = new FormData();
    tooMany.set("body", "too many");
    for (let i = 0; i < 6; i++) {
      tooMany.append("files", new File([`file-${i}`], `f${i}.txt`, { type: "text/plain" }));
    }
    expect(
      (
        await kernel.httpApp.request(`/api/core/conversations/channel/${textChannel.id}/messages`, {
          method: "POST",
          headers: authHeaders,
          body: tooMany,
        })
      ).status,
    ).toBe(400);

    // 0-byte file -> 400
    const emptyForm = new FormData();
    emptyForm.set("body", "empty file");
    emptyForm.append("files", new File([new Uint8Array(0)], "empty.txt", { type: "text/plain" }));
    expect(
      (
        await kernel.httpApp.request(`/api/core/conversations/channel/${textChannel.id}/messages`, {
          method: "POST",
          headers: authHeaders,
          body: emptyForm,
        })
      ).status,
    ).toBe(400);

    // Upload: disguised PNG, invalid UTF-8 .txt, CJK .md, .json, and .html
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
    const badUtf8 = new Uint8Array([0xff, 0xfe, 0x00, 0x41]);
    const form = new FormData();
    form.set("body", "attachments");
    form.append("files", new File([pngBytes], "img.bin", { type: "application/octet-stream" }));
    form.append("files", new File([badUtf8], "binary.txt", { type: "text/plain" }));
    form.append("files", new File(["# 标题\n内容"], "设计文档.md", { type: "" }));
    form.append("files", new File(['{"ok":true}'], "data.json", { type: "application/json" }));
    form.append(
      "files",
      new File(["<html><script>1</script></html>"], "evil.html", { type: "text/html" }),
    );

    const uploadRes = await kernel.httpApp.request(
      `/api/core/conversations/channel/${textChannel.id}/messages`,
      { method: "POST", headers: authHeaders, body: form },
    );
    expect(uploadRes.status).toBe(201);
    const created = (await uploadRes.json()) as {
      attachments: Array<{ id: string; filename: string; kind: string; contentType: string }>;
    };
    const byName = new Map(created.attachments.map((a) => [a.filename, a]));
    expect(byName.get("img.bin")?.kind).toBe("image");
    expect(byName.get("img.bin")?.contentType).toBe("image/png");
    expect(byName.get("binary.txt")?.kind).toBe("file");
    expect(byName.get("设计文档.md")?.kind).toBe("text");
    expect(byName.get("data.json")?.kind).toBe("text");

    // CJK .md inline + RFC 5987 filename* + private, no-store
    const mdAtt = byName.get("设计文档.md");
    if (!mdAtt) throw new Error("missing md attachment");
    const mdRes = await kernel.httpApp.request(`/api/core/attachments/${mdAtt.id}/content`, {
      headers: authHeaders,
    });
    expect(mdRes.status).toBe(200);
    expect(mdRes.headers.get("cache-control")).toBe("private, no-store");
    expect(mdRes.headers.get("content-disposition")).toContain("inline;");
    expect(mdRes.headers.get("content-disposition")).toContain(
      `filename*=UTF-8''${encodeURIComponent("设计文档.md")}`,
    );

    // .html MUST force attachment + sandbox CSP
    const htmlAtt = byName.get("evil.html");
    if (!htmlAtt) throw new Error("missing html attachment");
    const htmlRes = await kernel.httpApp.request(`/api/core/attachments/${htmlAtt.id}/content`, {
      headers: authHeaders,
    });
    expect(htmlRes.status).toBe(200);
    expect(htmlRes.headers.get("content-disposition")).toContain("attachment;");
    expect(htmlRes.headers.get("content-security-policy")).toContain("sandbox");

    // Spoofed .txt containing NUL bytes / invalid UTF-8 (kind === "file") MUST NOT be served inline
    const binAtt = byName.get("binary.txt");
    if (!binAtt) throw new Error("missing binary.txt attachment");
    const binRes = await kernel.httpApp.request(`/api/core/attachments/${binAtt.id}/content`, {
      headers: authHeaders,
    });
    expect(binRes.status).toBe(200);
    expect(binRes.headers.get("content-disposition")).toContain("attachment;");

    const nulPayload = new Uint8Array(100).fill(0x41);
    nulPayload[50] = 0x00;
    const nulForm = new FormData();
    nulForm.set("body", "spoofed nul txt");
    nulForm.append("files", new File([nulPayload], "spoof-nul.txt", { type: "text/plain" }));
    const nulUpload = await kernel.httpApp.request(
      `/api/core/conversations/channel/${textChannel.id}/messages`,
      { method: "POST", headers: authHeaders, body: nulForm },
    );
    expect(nulUpload.status).toBe(201);
    const nulCreated = (await nulUpload.json()) as {
      attachments: Array<{ id: string; kind: string; sizeBytes: number }>;
    };
    const nulAtt = nulCreated.attachments[0];
    expect(nulAtt?.kind).toBe("file");
    expect(nulAtt?.sizeBytes).toBe(100);
    if (!nulAtt) throw new Error("missing spoof-nul.txt attachment");
    const nulDl = await kernel.httpApp.request(`/api/core/attachments/${nulAtt.id}/content`, {
      headers: authHeaders,
    });
    expect(nulDl.status).toBe(200);
    expect(nulDl.headers.get("content-disposition")).toContain("attachment;");

    // HTTP Range 206 + 416
    const jsonAtt = byName.get("data.json");
    if (!jsonAtt) throw new Error("missing json attachment");
    const rangeRes = await kernel.httpApp.request(`/api/core/attachments/${jsonAtt.id}/content`, {
      headers: { ...authHeaders, Range: "bytes=0-4" },
    });
    expect(rangeRes.status).toBe(206);
    expect(rangeRes.headers.get("content-range")).toBe("bytes 0-4/11");
    expect(await rangeRes.text()).toBe('{"ok"');

    const badRange = await kernel.httpApp.request(`/api/core/attachments/${jsonAtt.id}/content`, {
      headers: { ...authHeaders, Range: "bytes=999-1000" },
    });
    expect(badRange.status).toBe(416);
  });

  test("D-14 & D-15: replyTo validation/preview, JSON/Markdown export (>500 msgs, process-break, deleted-reply, tool details)", async () => {
    const { kernel, setup, authHeaders, jsonHeaders, textChannel, forumChannel } =
      await setupHttpEnv();

    // Cross-conversation replyToId rejected with 400
    const chMsg = kernel.chat.createMessage({
      orgId: setup.org.id,
      conversationType: "channel",
      conversationId: textChannel.id,
      senderType: "user",
      senderId: setup.user.id,
      body: "in channel",
    });

    const thr = kernel.chat.createThread({
      orgId: setup.org.id,
      projectId: forumChannel.projectId,
      channelId: forumChannel.id,
      title: "Export Thread",
      createdBy: setup.user.id,
    });

    const badReply = await kernel.httpApp.request(
      `/api/core/conversations/thread/${thr.id}/messages`,
      {
        method: "POST",
        headers: jsonHeaders,
        body: JSON.stringify({ body: "bad reply", replyToId: chMsg.id }),
      },
    );
    expect(badReply.status).toBe(400);

    // Valid replyToId + deleted replyTo target handling
    const parentRes = await kernel.httpApp.request(
      `/api/core/conversations/thread/${thr.id}/messages`,
      {
        method: "POST",
        headers: jsonHeaders,
        body: JSON.stringify({ body: "parent body" }),
      },
    );
    const parentMsg = (await parentRes.json()) as { id: string };

    const childRes = await kernel.httpApp.request(
      `/api/core/conversations/thread/${thr.id}/messages`,
      {
        method: "POST",
        headers: jsonHeaders,
        body: JSON.stringify({ body: "child body", replyToId: parentMsg.id }),
      },
    );
    expect(childRes.status).toBe(201);
    const childMsg = (await childRes.json()) as {
      id: string;
      replyTo?: { id: string; senderName?: string; body: string; deleted?: boolean };
    };
    expect(childMsg.replyTo?.id).toBe(parentMsg.id);
    expect(childMsg.replyTo?.senderName).toBe("Admin User");
    expect(childMsg.replyTo?.body).toBe("parent body");

    // Delete parentMsg and verify replyTo shows deleted notice in both listMessages and export
    kernel.chat.deleteMessage(parentMsg.id);
    const listed = kernel.chat.listMessages("thread", thr.id);
    expect(listed[0]?.replyTo?.deleted).toBe(true);

    // Add a message with process-break markers and tool input/output, plus > 500 filler messages
    const reply = kernel.chat.createMessage({
      orgId: setup.org.id,
      conversationType: "thread",
      conversationId: thr.id,
      senderType: "agent",
      senderId: "agt_missing",
      replyToId: childMsg.id,
      body: "Part 1\n<!-- process-break:0 -->\nPart 2",
      metadata: {
        thinking: "deep thought",
        process: [
          {
            type: "tool_call",
            toolName: "bash",
            status: "completed",
            input: { cmd: "ls -la" },
            output: "total 0",
          },
        ],
      },
    });
    // The process-break index must also resolve through the on-demand detail endpoint.
    const itemUrl = `/api/core/messages/${reply.id}/process-items`;
    const detail = await kernel.httpApp.request(`${itemUrl}/0`, { headers: authHeaders });
    expect(detail.status).toBe(200);
    expect(await detail.json()).toMatchObject({
      item: { processIndex: 0, toolName: "bash", input: { cmd: "ls -la" }, output: "total 0" },
    });
    expect((await kernel.httpApp.request(`${itemUrl}/1`, { headers: authHeaders })).status).toBe(
      404,
    );
    expect((await kernel.httpApp.request(`${itemUrl}/-1`, { headers: authHeaders })).status).toBe(
      400,
    );

    for (let i = 0; i < 520; i++) {
      kernel.chat.createMessage({
        orgId: setup.org.id,
        conversationType: "thread",
        conversationId: thr.id,
        senderType: "user",
        senderId: setup.user.id,
        body: `bulk-${i}`,
      });
    }

    const mdRes = await kernel.httpApp.request(
      `/api/core/threads/${thr.id}/export?format=markdown&process=1`,
      { headers: authHeaders },
    );
    expect(mdRes.status).toBe(200);
    const md = await mdRes.text();
    expect(md).toContain("- Messages: 522");
    expect(md).toContain("_Reply to a deleted message_");
    expect(md).not.toContain("Replying to [1]");
    expect(md).not.toContain("process-break:");
    expect(md).toContain("Part 1\n\nPart 2");
    expect(md).toContain("<summary>Input</summary>");
    expect(md).toContain("<summary>Output</summary>");

    const jsonRes = await kernel.httpApp.request(`/api/core/threads/${thr.id}/export?format=json`, {
      headers: authHeaders,
    });
    expect(jsonRes.status).toBe(200);
    expect(jsonRes.headers.get("cache-control")).toBe("private, no-store");
    expect(jsonRes.headers.get("content-disposition")).toContain(".json");
    const jsonData = (await jsonRes.json()) as {
      id: string;
      messages: Array<{ body: string }>;
    };
    expect(jsonData.id).toBe(thr.id);
    expect(jsonData.messages).toHaveLength(522);
    expect(jsonData.messages[1]?.body).toBe("Part 1\n\nPart 2");

    // Retry body accepts optional agentId
    const retryEmpty = await kernel.httpApp.request(
      `/api/core/conversations/thread/${thr.id}/retry`,
      {
        method: "POST",
        headers: jsonHeaders,
        body: JSON.stringify({ agentId: "agt_1" }),
      },
    );
    expect(retryEmpty.status).toBe(409);
  });

  test("D-35(c)/(d)/(f): readonly kernel DB mode, dual HTTP listeners, startupBind & schema migration", async () => {
    const dir = makeTempDir("agentx-m1-ro-");
    const dbPath = join(dir, "agentx.db");

    // Create an older DB missing agents.deleted_at column
    const legacySchemaDb = new Database(dbPath, { create: true });
    legacySchemaDb.exec(`
      CREATE TABLE agents (
        id TEXT PRIMARY KEY, org_id TEXT NOT NULL, kind TEXT NOT NULL, name TEXT NOT NULL,
        handle TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', system_prompt TEXT NOT NULL DEFAULT '',
        system_prompt_mode TEXT NOT NULL DEFAULT 'append', model TEXT NOT NULL DEFAULT '',
        effort TEXT NOT NULL DEFAULT '', config_workspace_id TEXT NOT NULL, default_workspace_id TEXT,
        flags_json TEXT NOT NULL DEFAULT '{}', env_json TEXT NOT NULL DEFAULT '{}',
        mcp_config_json TEXT NOT NULL DEFAULT '{}', runtime_config_json TEXT NOT NULL DEFAULT '{}',
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      );
    `);
    legacySchemaDb.close();

    // Opening writable adds deleted_at idempotently and populates tables
    const rwKernel = createKernel({
      dbPath,
      dataDir: dir,
      setupToken: "ro-tok",
      startupBind: { listenIp: "127.0.0.1", listenPort: 3000, tlsEnabled: false },
    });
    kernels.push(rwKernel);
    await rwKernel.start();
    await rwKernel.auth.setupAdmin({
      setupToken: "ro-tok",
      username: "admin",
      displayName: "Admin",
      password: "password123",
    });
    const cols = rwKernel.db.sqlite
      .query<{ name: string }, []>("PRAGMA table_info(agents)")
      .all()
      .map((c) => c.name);
    expect(cols).toContain("deleted_at");
    await rwKernel.shutdown();

    // Re-open in readonly mode with a plugin registered -> no writes attempted, start() succeeds
    const roKernel = createKernel({
      dbPath,
      dataDir: dir,
      readonly: true,
    });
    kernels.push(roKernel);
    roKernel.pluginManager.registerPlugin(
      definePlugin({
        manifest: {
          id: "ro-test-plugin",
          name: "RO Test",
          version: "1.0.0",
          inject: { required: ["db"], optional: [] },
          permissions: [],
        },
        setup(ctx) {
          const handle = ctx.service("db").forPlugin("ro-test-plugin");
          expect(handle.isReadonly).toBe(true);
          expect(() => handle.run("DELETE FROM users")).toThrow(/read-only/i);
        },
      }),
    );
    const startRes = await roKernel.start();
    expect(startRes.failed).toEqual([]);
    expect(roKernel.auth.getStatus()).toEqual({ needsSetup: false });

    // Dual listeners & setStartupBind
    const srv1 = roKernel.listen(0, "127.0.0.1");
    const srv2 = roKernel.listenSecondary(0, "127.0.0.1");
    roKernel.setStartupBind({
      listenIp: "127.0.0.1",
      listenPort: srv1.port ?? 0,
      tlsEnabled: true,
      tlsListenPort: srv2.port ?? 0,
      addrOverride: "127.0.0.1:0",
    });
    expect(roKernel.systemRuntime.startupBind?.tlsListenPort).toBe(srv2.port);

    const [r1, r2] = await Promise.all([
      fetch(`http://127.0.0.1:${srv1.port}/healthz`),
      fetch(`http://127.0.0.1:${srv2.port}/healthz`),
    ]);
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
  });
});
