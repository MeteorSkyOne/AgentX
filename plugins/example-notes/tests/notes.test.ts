import { describe, expect, test } from "bun:test";
import { hc, type PluginStorageContract, type SlashCommandRegistration } from "@agentx/plugin-sdk";
import { createTestHost } from "@agentx/plugin-sdk/testing";
import exampleNotesPlugin from "../src/server/index.ts";
import type { NotesRoutes } from "../src/server/routes.ts";

function makeMemoryStorage(): PluginStorageContract {
  const kv = new Map<string, unknown>();
  return {
    setKv(pluginId, scope, key, val) {
      kv.set(`${pluginId}:${scope}:${key}`, val);
    },
    getKv<T>(pluginId: string, scope: string, key: string) {
      return kv.get(`${pluginId}:${scope}:${key}`) as T | undefined;
    },
    deleteKv(pluginId, scope, key) {
      kv.delete(`${pluginId}:${scope}:${key}`);
    },
    listKv<T>(pluginId: string, scope: string, prefix = "") {
      const p = `${pluginId}:${scope}:${prefix}`;
      const base = `${pluginId}:${scope}:`;
      const out: Array<{ key: string; value: T }> = [];
      for (const [k, v] of kv.entries()) {
        if (k.startsWith(p)) out.push({ key: k.slice(base.length), value: v as T });
      }
      return out;
    },
    setConfig() {},
    getMergedConfig: () => ({}),
  };
}

describe("plugins/example-notes (North Star #1 TDD)", () => {
  test("provides typed Hono RPC CRUD, /note slash command, hook, KV persistence, and zero-leak stop", async () => {
    const host = createTestHost();
    const commands = new Map<string, SlashCommandRegistration>();
    host.engine.provideHostService("storage", makeMemoryStorage());
    host.engine.provideHostService("commands", {
      register(cmd) {
        commands.set(cmd.name, cmd);
        return () => {
          commands.delete(cmd.name);
        };
      },
      get: (name) => commands.get(name),
      list: () => Array.from(commands.values()).map(({ execute: _, ...d }) => d),
    });

    host.register(exampleNotesPlugin);
    const startRes = await host.start();
    expect(startRes.failed).toEqual([]);

    // 1. Typed Hono RPC calls against dynamic plugin dispatcher
    const client = hc<NotesRoutes>("http://localhost/api/plugins/example-notes", {
      fetch: (input: string | Request | URL, init?: RequestInit) =>
        Promise.resolve(host.httpApp.request(input, init)),
    });

    const createRes = await host.request("/api/plugins/example-notes/notes", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ title: "RFC Checklist", body: "Ship M1 cleanly" }),
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as { id: string; title: string };
    expect(created.title).toBe("RFC Checklist");

    const listRes = await client.notes.$get();
    expect(listRes.status).toBe(200);
    const listed = await listRes.json();
    expect(listed.notes).toHaveLength(1);

    // 2. Slash command /note creates a note directly from chat
    const noteCmd = commands.get("note");
    expect(noteCmd).toBeDefined();
    const cmdOut = await noteCmd?.execute({
      orgId: "org_1",
      conversationType: "channel",
      conversationId: "chn_1",
      senderId: "usr_1",
      rawArgs: "Quick thought",
      targetHandles: [],
    });
    expect(cmdOut?.body).toContain("Saved note");

    // 3. Hook expands #note:<id> in outgoing messages
    const expanded = await host.engine.hooks.run("message.beforeSend", {
      body: `Please check #note:${created.id}`,
    });
    expect(expanded.body).toContain("RFC Checklist");

    // 4. Stop plugin unwinds route, command, and hook cleanly
    await host.engine.stopPlugin("@agentx/plugin-example-notes");
    expect((await host.request("/api/plugins/example-notes/notes")).status).toBe(404);
    expect(commands.has("note")).toBe(false);
    expect(
      (await host.engine.hooks.run("message.beforeSend", { body: `#note:${created.id}` })).body,
    ).toBe(`#note:${created.id}`);

    await host.close();
  });
});
