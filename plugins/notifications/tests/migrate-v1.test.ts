import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { SqlitePluginDatabase, type V1PluginMigratorContext } from "@agentx/plugin-sdk";
import {
  NOTIFICATIONS_MIGRATIONS,
  NotificationsStore,
  notificationsV1Migrator,
  WebhookNotifierProvider,
} from "../src/server/index.ts";

function makeCtx(
  tables: Record<string, Record<string, unknown>[]>,
  pluginDb: SqlitePluginDatabase,
  warnings: string[],
): V1PluginMigratorContext {
  return {
    tableExists: (name) => name in tables,
    readTable: (name) => tables[name] ?? [],
    pluginDb,
    parseTimestamp: (raw) => Date.parse(String(raw)),
    parseOptionalTimestamp: (raw) => (raw ? Date.parse(String(raw)) : null),
    warn: (msg) => warnings.push(msg),
  };
}

describe("notificationsV1Migrator (RFC-002 TDD)", () => {
  test("converts enabled org webhooks to disabled webhook channels and skips disabled/empty entries", () => {
    const sqlite = new Database(":memory:");
    const pluginDb = new SqlitePluginDatabase(sqlite);
    const warnings: string[] = [];

    try {
      const counts = notificationsV1Migrator.migrate(
        makeCtx(
          {
            notification_settings: [
              {
                org_id: "org_1",
                webhook_enabled: 1,
                webhook_url: "https://hooks.example.com/agentx",
                webhook_secret: "whsec_secret_123",
                created_at: "2026-01-01T00:00:00Z",
                updated_at: "2026-01-02T00:00:00Z",
              },
              {
                org_id: "org_disabled",
                webhook_enabled: 0,
                webhook_url: "https://hooks.example.com/old",
                webhook_secret: "",
                created_at: "2026-01-01T00:00:00Z",
                updated_at: "2026-01-01T00:00:00Z",
              },
              {
                org_id: "org_empty",
                webhook_enabled: 1,
                webhook_url: "   ",
                webhook_secret: "",
                created_at: "2026-01-01T00:00:00Z",
                updated_at: "2026-01-01T00:00:00Z",
              },
            ],
          },
          pluginDb,
          warnings,
        ),
      );

      expect(counts).toEqual({ channels: 1 });
      expect(warnings.some((w) => w.includes("enabled=false"))).toBe(true);
      expect(warnings.some((w) => w.includes("org_disabled"))).toBe(true);
      expect(warnings.some((w) => w.includes("org_empty"))).toBe(true);

      const sql = pluginDb.forPlugin("notifications");
      sql.migrate(NOTIFICATIONS_MIGRATIONS);
      const store = new NotificationsStore(
        sql,
        new Map([["webhook", new WebhookNotifierProvider()]]),
      );

      const channels = store.listChannels("org_1");
      expect(channels).toHaveLength(1);
      expect(channels[0]?.type).toBe("webhook");
      expect(channels[0]?.enabled).toBe(false);
      expect(channels[0]?.url).toBe("https://hooks.example.com/agentx");
      expect(channels[0]?.secretConfigured).toBe(true);
      expect(channels[0]?.events).toEqual(["agent.message.created", "agent.input.request"]);

      const stored = store.getStoredChannel("org_1", "nch_v1_org_1");
      expect(stored?.config.secret).toBe("whsec_secret_123");
    } finally {
      sqlite.close();
    }
  });
});
