import type { V1PluginMigrator } from "@agentx/plugin-sdk";
import { NOTIFICATION_EVENT_TYPES, NOTIFICATIONS_PLUGIN_ID } from "../schema.ts";
import { NOTIFICATIONS_MIGRATIONS } from "./migrations.ts";

export const notificationsV1Migrator: V1PluginMigrator = {
  pluginId: NOTIFICATIONS_PLUGIN_ID,
  sourceTables: ["notification_settings"],
  migrate(ctx) {
    const sql = ctx.pluginDb.forPlugin(NOTIFICATIONS_PLUGIN_ID);
    sql.migrate(NOTIFICATIONS_MIGRATIONS);

    const rows = ctx.readTable("notification_settings");
    let imported = 0;

    for (const r of rows) {
      const orgId = String(r.org_id);
      const enabledInV1 = Boolean(r.webhook_enabled);
      const url = typeof r.webhook_url === "string" ? r.webhook_url.trim() : "";
      const secret = typeof r.webhook_secret === "string" ? r.webhook_secret : "";

      if (!enabledInV1) {
        if (url) {
          ctx.warn(`Notifications: skipped disabled v1 webhook setting for org "${orgId}"`);
        }
        continue;
      }
      if (!url) {
        ctx.warn(
          `Notifications: skipped enabled v1 webhook setting for org "${orgId}" because webhook_url is empty`,
        );
        continue;
      }

      const createdAt = ctx.parseTimestamp(r.created_at, `notification_settings:${orgId}`);
      const updatedAt = ctx.parseTimestamp(
        r.updated_at ?? r.created_at,
        `notification_settings:${orgId}`,
      );

      // RFC-002: convert enabled v1 org webhook into type='webhook' channel with enabled=0 to prevent duplicate deliveries.
      sql.run(
        `INSERT INTO p_notifications_channels (
          id, org_id, type, name, enabled, config_json, events_json, created_by, created_at, updated_at
        ) VALUES (?, ?, 'webhook', 'Migrated Webhook', 0, ?, ?, '', ?, ?)`,
        `nch_v1_${orgId}`,
        orgId,
        JSON.stringify({ url, secret }),
        JSON.stringify([...NOTIFICATION_EVENT_TYPES]),
        createdAt,
        updatedAt,
      );
      imported += 1;
    }

    if (imported > 0) {
      ctx.warn(
        `Notifications: imported ${imported} enabled v1 webhook channel(s) with enabled=false per RFC-002 safety policy`,
      );
    }

    return { channels: imported };
  },
};
