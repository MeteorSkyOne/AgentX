import type { PluginSqlHandle } from "@agentx/plugin-sdk";

export const DEFAULT_RETENTION_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
export const DEFAULT_MAX_ITEMS_PER_ORG = 10_000;
export const DEFAULT_MAX_DELIVERIES_PER_ORG = 20_000;

export interface RetentionPruneOptions {
  maxAgeMs?: number;
  maxItemsPerOrg?: number;
  maxDeliveriesPerOrg?: number;
}

export function pruneNotificationsRetention(
  sql: PluginSqlHandle,
  now: number,
  options: RetentionPruneOptions = {},
): { deletedItems: number; deletedDeliveries: number } {
  if (sql.isClosed) return { deletedItems: 0, deletedDeliveries: 0 };
  const maxAgeMs = Math.max(1, options.maxAgeMs ?? DEFAULT_RETENTION_MAX_AGE_MS);
  const maxItemsPerOrg = Math.max(1, options.maxItemsPerOrg ?? DEFAULT_MAX_ITEMS_PER_ORG);
  const maxDeliveriesPerOrg = Math.max(
    1,
    options.maxDeliveriesPerOrg ?? DEFAULT_MAX_DELIVERIES_PER_ORG,
  );
  const cutoff = now - maxAgeMs;

  return sql.transaction((tx) => {
    let deletedDeliveries = tx.run(
      `DELETE FROM p_notifications_deliveries WHERE created_at < ?`,
      cutoff,
    ).changes;
    let deletedItems = tx.run(
      `DELETE FROM p_notifications_items WHERE created_at < ?`,
      cutoff,
    ).changes;

    const overDeliveries = tx.all<{ org_id: string }>(
      `SELECT org_id FROM p_notifications_deliveries GROUP BY org_id HAVING COUNT(*) > ?`,
      maxDeliveriesPerOrg,
    );
    for (const row of overDeliveries) {
      deletedDeliveries += tx.run(
        `DELETE FROM p_notifications_deliveries
         WHERE org_id = ?
           AND id NOT IN (
             SELECT id FROM p_notifications_deliveries
             WHERE org_id = ?
             ORDER BY created_at DESC, id DESC
             LIMIT ?
           )`,
        row.org_id,
        row.org_id,
        maxDeliveriesPerOrg,
      ).changes;
    }

    const overItems = tx.all<{ org_id: string }>(
      `SELECT org_id FROM p_notifications_items GROUP BY org_id HAVING COUNT(*) > ?`,
      maxItemsPerOrg,
    );
    for (const row of overItems) {
      deletedItems += tx.run(
        `DELETE FROM p_notifications_items
         WHERE org_id = ?
           AND id NOT IN (
             SELECT id FROM p_notifications_items
             WHERE org_id = ?
             ORDER BY created_at DESC, id DESC
             LIMIT ?
           )`,
        row.org_id,
        row.org_id,
        maxItemsPerOrg,
      ).changes;
    }

    return { deletedItems, deletedDeliveries };
  });
}
