import type { PluginSqlHandle } from "@agentx/plugin-sdk";
import { newId } from "@agentx/protocol";
import {
  MAX_CHANNELS_PER_ORG,
  type NotificationChannel,
  type NotificationEventType,
} from "../schema.ts";
import {
  ChannelLimitError,
  type ChannelRow,
  redactChannel,
  toStoredChannel,
  UnknownProviderError,
} from "./store-mappers.ts";
import type { NotifierProvider, StoredNotificationChannel } from "./webhook.ts";

export interface CreateChannelStoreInput {
  orgId: string;
  type: string;
  name: string;
  enabled: boolean;
  url?: string;
  secret?: string;
  events: NotificationEventType[];
  config?: Record<string, unknown>;
  createdBy: string;
  now: number;
}

export interface UpdateChannelStoreInput {
  orgId: string;
  channelId: string;
  name?: string;
  enabled?: boolean;
  url?: string;
  secret?: string | null;
  events?: NotificationEventType[];
  config?: Record<string, unknown>;
  now: number;
}

export function listNotificationChannels(
  sql: PluginSqlHandle,
  orgId: string,
): NotificationChannel[] {
  const rows = sql.all<ChannelRow>(
    `SELECT * FROM p_notifications_channels
     WHERE org_id = ?
     ORDER BY created_at ASC, id ASC`,
    orgId,
  );
  return rows.map((row) => redactChannel(toStoredChannel(row)));
}

export function getStoredNotificationChannel(
  sql: PluginSqlHandle,
  orgId: string,
  channelId: string,
): StoredNotificationChannel | null {
  const row = sql.get<ChannelRow>(
    `SELECT * FROM p_notifications_channels WHERE id = ? AND org_id = ?`,
    channelId,
    orgId,
  );
  return row ? toStoredChannel(row) : null;
}

export function createNotificationChannel(
  sql: PluginSqlHandle,
  providers: ReadonlyMap<string, NotifierProvider>,
  input: CreateChannelStoreInput,
): NotificationChannel {
  const provider = providers.get(input.type);
  if (!provider) throw new UnknownProviderError(input.type);

  const mergedConfig: Record<string, unknown> = {
    ...(input.config ?? {}),
  };
  if (input.type === "webhook") {
    if (input.url !== undefined) mergedConfig.url = input.url;
    if (input.secret !== undefined) mergedConfig.secret = input.secret;
  }
  const validatedConfig = provider.validateConfig(mergedConfig, input.enabled);
  const dedupedEvents = Array.from(new Set(input.events));

  return sql.transaction((tx) => {
    const countRow = tx.get<{ cnt: number }>(
      `SELECT COUNT(*) AS cnt FROM p_notifications_channels WHERE org_id = ?`,
      input.orgId,
    );
    if ((countRow?.cnt ?? 0) >= MAX_CHANNELS_PER_ORG) {
      throw new ChannelLimitError();
    }
    const id = newId("nch");
    tx.run(
      `INSERT INTO p_notifications_channels (
        id, org_id, type, name, enabled, config_json, events_json, created_by, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      input.orgId,
      input.type,
      input.name,
      input.enabled ? 1 : 0,
      JSON.stringify(validatedConfig),
      JSON.stringify(dedupedEvents),
      input.createdBy,
      input.now,
      input.now,
    );
    return redactChannel({
      id,
      orgId: input.orgId,
      type: input.type,
      name: input.name,
      enabled: input.enabled,
      events: dedupedEvents,
      config: validatedConfig,
      createdBy: input.createdBy,
      createdAt: input.now,
      updatedAt: input.now,
    });
  });
}

export function updateNotificationChannel(
  sql: PluginSqlHandle,
  providers: ReadonlyMap<string, NotifierProvider>,
  input: UpdateChannelStoreInput,
): NotificationChannel | null {
  return sql.transaction((tx) => {
    const existingRow = tx.get<ChannelRow>(
      `SELECT * FROM p_notifications_channels WHERE id = ? AND org_id = ?`,
      input.channelId,
      input.orgId,
    );
    if (!existingRow) return null;

    const existing = toStoredChannel(existingRow);
    const provider = providers.get(existing.type);
    if (!provider) throw new UnknownProviderError(existing.type);

    const nextName = input.name ?? existing.name;
    const nextEnabled = input.enabled ?? existing.enabled;
    const nextEvents = input.events ? Array.from(new Set(input.events)) : existing.events;

    const nextConfigRaw: Record<string, unknown> = {
      ...existing.config,
      ...(input.config ?? {}),
    };
    if (existing.type === "webhook") {
      if (input.url !== undefined) nextConfigRaw.url = input.url;
      if (input.secret !== undefined) {
        nextConfigRaw.secret = input.secret === null ? "" : input.secret;
      }
    }
    const validatedConfig = provider.validateConfig(nextConfigRaw, nextEnabled);

    tx.run(
      `UPDATE p_notifications_channels
       SET name = ?, enabled = ?, config_json = ?, events_json = ?, updated_at = ?
       WHERE id = ? AND org_id = ?`,
      nextName,
      nextEnabled ? 1 : 0,
      JSON.stringify(validatedConfig),
      JSON.stringify(nextEvents),
      input.now,
      existing.id,
      input.orgId,
    );

    return redactChannel({
      ...existing,
      name: nextName,
      enabled: nextEnabled,
      events: nextEvents,
      config: validatedConfig,
      updatedAt: input.now,
    });
  });
}

export function deleteNotificationChannel(
  sql: PluginSqlHandle,
  orgId: string,
  channelId: string,
): boolean {
  const res = sql.run(
    `DELETE FROM p_notifications_channels WHERE id = ? AND org_id = ?`,
    channelId,
    orgId,
  );
  return res.changes > 0;
}
