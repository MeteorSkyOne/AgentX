import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type AuthServiceContract,
  type OrchestratorServiceContract,
  type RuntimeRegistryContract,
  renderRuntimePromptWithAttachments,
  type SlashCommandRegistration,
  SqlitePluginDatabase,
  type SystemRuntimeServiceContract,
} from "../src/index.ts";

describe("@agentx/plugin-sdk M0 contracts", () => {
  test("supports M0 service contract extensions cleanly", async () => {
    const auth: AuthServiceContract = {
      isOrgMember: () => true,
      isOrgAdmin: (userId, orgId) => userId === "usr_admin" && orgId === "org_1",
      listOrganizationsForUser: () => [],
    };
    expect(auth.isOrgAdmin?.("usr_admin", "org_1")).toBe(true);
    expect(auth.isOrgAdmin?.("usr_member", "org_1")).toBe(false);

    const orch: OrchestratorServiceContract = {
      sendMessage: async () => {
        throw new Error("not used");
      },
      getActiveRunCount: () => 2,
      waitForIdle: async () => true,
    };
    expect(orch.getActiveRunCount?.()).toBe(2);

    let resetKind = "";
    const runtimes: RuntimeRegistryContract = {
      register: () => () => {},
      get: () => undefined,
      list: () => [],
      resetIdle: async (kind) => {
        resetKind = kind;
      },
    };
    await runtimes.resetIdle?.("claude");
    expect(resetKind).toBe("claude");

    const sysRuntime: SystemRuntimeServiceContract = {
      version: "2.0.0",
      buildVersion: "test",
      dataDir: "/tmp/data",
      attachmentsDir: "/tmp/attachments",
      runtimeCommands: { claude: "claude" },
      maxConcurrentRuns: 4,
      startupBind: {
        listenIp: "127.0.0.1",
        listenPort: 8080,
        tlsEnabled: true,
        tlsListenPort: 8443,
        addrOverride: "0.0.0.0:9000",
      },
      requestRestart: async () => false,
    };
    expect(sysRuntime.startupBind?.tlsListenPort).toBe(8443);

    const cmd: SlashCommandRegistration = {
      name: "demo",
      description: "Demo",
      supportsTargets: false,
      pluginId: "@agentx/plugin-demo",
      execute: async () => ({ body: "ok" }),
    };
    expect(cmd.supportsTargets).toBe(false);
  });

  test("SqlitePluginDatabase readonly mode skips DDL, allows reads, and rejects writes/migrations", () => {
    const base = mkdtempSync(join(tmpdir(), "agentx-sdk-ro-"));
    const dbPath = join(base, "plugins.db");

    try {
      // 1. Seed a real database in read-write mode
      {
        const rwSqlite = new Database(dbPath, { create: true });
        const rwDb = new SqlitePluginDatabase(rwSqlite);
        const notes = rwDb.forPlugin("notes");
        notes.migrate([
          {
            version: 1,
            name: "init",
            upSql: "CREATE TABLE p_notes_items (id TEXT PRIMARY KEY, body TEXT NOT NULL);",
          },
        ]);
        notes.run("INSERT INTO p_notes_items (id, body) VALUES (?, ?)", "n1", "hello");
        rwDb.markClosed();
        rwSqlite.close();
      }

      // 2. Open the database with SQLite { readonly: true } + SqlitePluginDatabase(..., { readonly: true })
      {
        const roSqlite = new Database(dbPath, { readonly: true });
        const roDb = new SqlitePluginDatabase(roSqlite, { readonly: true });
        expect(roDb.isReadonly).toBe(true);

        const notes = roDb.forPlugin("notes");
        expect(notes.isReadonly).toBe(true);
        expect(notes.all("SELECT id, body FROM p_notes_items")).toEqual([
          { id: "n1", body: "hello" },
        ]);
        expect(notes.get("SELECT body FROM p_notes_items WHERE id = ?", "n1")).toEqual({
          body: "hello",
        });

        // Read-only transaction works for SELECT queries
        const count = notes.transaction((tx) => {
          expect(tx.get<{ cnt: number }>("SELECT COUNT(*) AS cnt FROM p_notes_items")?.cnt).toBe(1);
          expect(() => tx.run("DELETE FROM p_notes_items")).toThrow(/read-only/i);
          return 1;
        });
        expect(count).toBe(1);

        // Mutations & migrations are rejected cleanly
        expect(() =>
          notes.migrate([
            {
              version: 2,
              name: "add-col",
              upSql: "ALTER TABLE p_notes_items ADD COLUMN extra TEXT;",
            },
          ]),
        ).toThrow(/read-only/i);
        expect(() =>
          notes.run("INSERT INTO p_notes_items (id, body) VALUES (?, ?)", "n2", "nope"),
        ).toThrow(/read-only/i);
        expect(() => notes.get("DELETE FROM p_notes_items WHERE id = ?", "n1")).toThrow(
          /read-only/i,
        );
        expect(() => notes.all("UPDATE p_notes_items SET body = 'x'")).toThrow(/read-only/i);

        // Namespace conflict checks still work in readonly mode without inserting rows
        expect(() => roDb.forPlugin("notes", { tablePrefix: "p_other_" })).toThrow(
          /already bound/i,
        );
        expect(() => roDb.forPlugin("notes-sub")).toThrow(/overlaps/i);

        // Unclaimed non-conflicting plugin handle can be opened readonly without writing to plugin_sql_namespaces
        const other = roDb.forPlugin("unclaimed");
        expect(other.isReadonly).toBe(true);
        expect(
          other.get("SELECT plugin_id FROM plugin_sql_namespaces WHERE plugin_id = ?", "unclaimed"),
        ).toBeNull();

        roDb.markClosed();
        roSqlite.close();
      }

      // 3. Opening a DB with no plugin_sql_namespaces table at all in readonly mode skips DDL cleanly
      {
        const barePath = join(base, "bare.db");
        const seedBare = new Database(barePath, { create: true });
        seedBare.exec(
          "CREATE TABLE p_custom_rows (v TEXT NOT NULL); INSERT INTO p_custom_rows VALUES ('a');",
        );
        seedBare.close();

        const bareRo = new Database(barePath, { readonly: true });
        const barePluginDb = new SqlitePluginDatabase(bareRo, { readonly: true });
        expect(
          barePluginDb.forPlugin("custom").all<{ v: string }>("SELECT v FROM p_custom_rows"),
        ).toEqual([{ v: "a" }]);
        expect(
          bareRo.query("SELECT name FROM sqlite_master WHERE name = 'plugin_migrations'").get(),
        ).toBeNull();
        barePluginDb.markClosed();
        bareRo.close();
      }
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test("renderRuntimePromptWithAttachments matches v1 Input.RenderedPrompt()", () => {
    // Plain prompt, no context, no attachments
    expect(renderRuntimePromptWithAttachments({ prompt: "Hello", attachments: [] })).toBe("Hello");

    // Context + prompt, no attachments
    expect(
      renderRuntimePromptWithAttachments({
        prompt: "What next?",
        context: "Conversation history:\nUser: Hi",
        attachments: [],
      }),
    ).toBe("Conversation history:\nUser: Hi\n\nCurrent user message:\nWhat next?");

    // Empty/whitespace prompt with attachments falls back to v1 standard message
    expect(
      renderRuntimePromptWithAttachments({
        prompt: "   ",
        attachments: [
          {
            id: "att_1",
            filename: "diagram.png",
            contentType: "image/png",
            kind: "image",
            sizeBytes: 2048,
            localPath: "/data/attachments/att_1.png",
          },
        ],
      }),
    ).toBe(
      [
        "Please review the attached file(s).",
        "",
        "Attachments available to this agent:",
        "- diagram.png (image, image/png, 2048 bytes): /data/attachments/att_1.png",
      ].join("\n"),
    );

    // Context + prompt + multiple attachments with partial metadata and ID fallback
    expect(
      renderRuntimePromptWithAttachments({
        prompt: "Inspect these",
        context: "Recent messages:\n- Alice: check logs",
        attachments: [
          {
            id: "att_2",
            filename: "",
            contentType: "",
            kind: "file",
            sizeBytes: 0,
            localPath: "/tmp/raw.bin",
          },
          {
            id: "att_3",
            filename: "notes.md",
            contentType: "text/markdown",
            kind: "text",
            sizeBytes: 512,
            localPath: "",
          },
        ],
      }),
    ).toBe(
      [
        "Recent messages:",
        "- Alice: check logs",
        "",
        "Current user message:",
        "Inspect these",
        "",
        "Attachments available to this agent:",
        "- att_2 (file): /tmp/raw.bin",
        "- notes.md (text, text/markdown, 512 bytes)",
      ].join("\n"),
    );
  });
});
