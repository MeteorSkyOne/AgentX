import { describe, expect, test } from "bun:test";
import { openKernelDatabase } from "../src/db/database.ts";
import { AuthService } from "../src/services/auth.ts";
import { ChatService } from "../src/services/chat.ts";
import { PluginStorageService } from "../src/services/storage.ts";

describe("Kernel DB, Auth, Chat & PluginStorage (TDD)", () => {
  test("AuthService handles setup, login, token auth, and logout", async () => {
    const db = openKernelDatabase(":memory:");
    try {
      const auth = new AuthService(db, { setupToken: "setup-secret-123" });
      expect(auth.getStatus()).toEqual({ needsSetup: true });

      // Wrong setup token rejected
      await expect(
        auth.setupAdmin({
          setupToken: "wrong",
          username: "admin",
          displayName: "Admin",
          password: "password123",
        }),
      ).rejects.toThrow(/setup token/i);

      const setup = await auth.setupAdmin({
        setupToken: "setup-secret-123",
        username: "admin",
        displayName: "Admin User",
        password: "password123",
      });
      expect(setup.user.username).toBe("admin");
      expect(setup.token.length).toBeGreaterThan(20);
      expect(auth.getStatus()).toEqual({ needsSetup: false });

      // Duplicate setup rejected
      await expect(
        auth.setupAdmin({
          setupToken: "setup-secret-123",
          username: "admin2",
          displayName: "Admin 2",
          password: "password123",
        }),
      ).rejects.toThrow(/already/i);

      // Authenticate token
      const authed = auth.authenticate(setup.token);
      expect(authed?.id).toBe(setup.user.id);
      expect(auth.authenticate("invalid-token")).toBeNull();

      // Login with wrong password fails, right password succeeds
      await expect(auth.login("admin", "badpass")).rejects.toThrow(/invalid/i);
      const loggedIn = await auth.login("admin", "password123");
      expect(loggedIn.user.id).toBe(setup.user.id);

      // Logout revokes token
      auth.logout(loggedIn.token);
      expect(auth.authenticate(loggedIn.token)).toBeNull();
      expect(auth.authenticate(setup.token)?.id).toBe(setup.user.id);
    } finally {
      db.close();
    }
  });

  test("ChatService manages orgs, projects, channels, threads, inherited members, agents, and messages", async () => {
    const db = openKernelDatabase(":memory:");
    try {
      const auth = new AuthService(db, { setupToken: "tok" });
      const { user, org } = await auth.setupAdmin({
        setupToken: "tok",
        username: "owner",
        displayName: "Owner",
        password: "password123",
      });

      const chat = new ChatService(db);
      const workspace = chat.createWorkspace({
        orgId: org.id,
        name: "Main Repo",
        path: "/tmp/repo",
        createdBy: user.id,
      });
      const project = chat.createProject({
        orgId: org.id,
        name: "AgentX",
        workspaceId: workspace.id,
        createdBy: user.id,
      });
      const forum = chat.createChannel({
        orgId: org.id,
        projectId: project.id,
        type: "forum",
        name: "architecture",
      });
      const thread = chat.createThread({
        orgId: org.id,
        projectId: project.id,
        channelId: forum.id,
        title: "v2 design",
        createdBy: user.id,
      });

      const a1 = chat.createAgent({
        orgId: org.id,
        kind: "fake",
        name: "Neon",
        handle: "neon",
        configWorkspaceId: workspace.id,
      });
      const a2 = chat.createAgent({
        orgId: org.id,
        kind: "fake",
        name: "Astra",
        handle: "astra",
        configWorkspaceId: workspace.id,
      });

      // Bind both agents to channel
      chat.setConversationMembers("channel", forum.id, [{ agentId: a1.id }, { agentId: a2.id }]);

      // Thread with no explicit members inherits channel members
      const inherited = chat.resolveConversationAgents("thread", thread.id);
      expect(inherited.map((a) => a.handle).sort()).toEqual(["astra", "neon"]);

      // Explicit thread members restrict participants
      chat.setConversationMembers("thread", thread.id, [{ agentId: a1.id }]);
      const restricted = chat.resolveConversationAgents("thread", thread.id);
      expect(restricted.map((a) => a.handle)).toEqual(["neon"]);

      // Messages directly reference agent.id when senderType === "agent"
      const m1 = chat.createMessage({
        orgId: org.id,
        conversationType: "thread",
        conversationId: thread.id,
        senderType: "user",
        senderId: user.id,
        body: "Hello @neon",
      });
      const m2 = chat.createMessage({
        orgId: org.id,
        conversationType: "thread",
        conversationId: thread.id,
        senderType: "agent",
        senderId: a1.id,
        body: "Hi there",
        replyToId: m1.id,
      });

      const msgs = chat.listMessages("thread", thread.id);
      expect(msgs.map((m) => m.id)).toEqual([m1.id, m2.id]);
      expect(msgs[1]?.senderType).toBe("agent");
      expect(msgs[1]?.senderId).toBe(a1.id);
      expect(msgs[1]?.replyToId).toBe(m1.id);

      const updated = chat.updateMessage(m2.id, { body: "Hi updated" });
      expect(updated.body).toBe("Hi updated");

      chat.deleteMessage(m2.id);
      expect(chat.listMessages("thread", thread.id)).toHaveLength(1);
    } finally {
      db.close();
    }
  });

  test("PluginStorageService isolates KV by pluginId/scope, honors TTL, and merges layered config", async () => {
    const db = openKernelDatabase(":memory:");
    try {
      const storage = new PluginStorageService(db);

      storage.setKv("plugin-a", "global", "count", { n: 1 });
      storage.setKv("plugin-b", "global", "count", { n: 99 });
      expect(storage.getKv<{ n: number }>("plugin-a", "global", "count")).toEqual({ n: 1 });
      expect(storage.getKv<{ n: number }>("plugin-b", "global", "count")).toEqual({ n: 99 });

      // TTL expiration
      storage.setKv("plugin-a", "global", "ephemeral", "soon-gone", { ttlMs: 25 });
      expect(storage.getKv("plugin-a", "global", "ephemeral")).toBe("soon-gone");
      await Bun.sleep(40);
      expect(storage.getKv("plugin-a", "global", "ephemeral")).toBeUndefined();

      // Atomic incrementKv: creates, increments, isolates by pluginId, resets after TTL
      expect(storage.incrementKv("plugin-a", "global", "hits")).toBe(1);
      expect(storage.incrementKv("plugin-a", "global", "hits", 4)).toBe(5);
      expect(storage.incrementKv("plugin-b", "global", "hits")).toBe(1);
      expect(storage.incrementKv("plugin-a", "global", "hits", -2)).toBe(3);
      expect(storage.getKv<number>("plugin-a", "global", "hits")).toBe(3);
      expect(storage.incrementKv("plugin-a", "global", "exp_hits", 1, { ttlMs: 25 })).toBe(1);
      await Bun.sleep(40);
      expect(storage.incrementKv("plugin-a", "global", "exp_hits", 1)).toBe(1);

      // Layered config merge: global -> org -> project -> channel
      storage.setConfig("plugin-a", "global", "", { a: 1, b: 2, c: 3 });
      storage.setConfig("plugin-a", "org", "org_1", { b: 20 });
      storage.setConfig("plugin-a", "project", "prj_1", { c: 30, d: 40 });
      storage.setConfig("plugin-a", "channel", "chn_1", { d: 400 });

      expect(
        storage.getMergedConfig("plugin-a", {
          orgId: "org_1",
          projectId: "prj_1",
          channelId: "chn_1",
        }),
      ).toEqual({ a: 1, b: 20, c: 30, d: 400 });
    } finally {
      db.close();
    }
  });
});
