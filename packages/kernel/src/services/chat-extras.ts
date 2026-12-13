import {
  type Agent,
  type AgentMcpConfig,
  AgentMcpConfigSchema,
  type Attachment,
} from "@agentx/protocol";
import { eq } from "drizzle-orm";
import type { KernelDatabase } from "../db/database.ts";
import { agents, attachments } from "../db/schema.ts";
import { mapAgentRow } from "./chat-records.ts";

export interface StoredAttachmentRecord extends Attachment {
  orgId: string;
  storagePath: string;
}

export function getAttachmentRecord(
  kdb: KernelDatabase,
  id: string,
): StoredAttachmentRecord | null {
  const row = kdb.db.select().from(attachments).where(eq(attachments.id, id)).get();
  if (!row) return null;
  return {
    id: row.id,
    messageId: row.messageId,
    orgId: row.orgId,
    filename: row.filename,
    contentType: row.contentType,
    kind: (row.kind === "image" || row.kind === "text" ? row.kind : "file") as Attachment["kind"],
    sizeBytes: row.sizeBytes,
    storagePath: row.storagePath,
    createdAt: row.createdAt,
  };
}

export function updateAgentMcpConfigRecord(
  kdb: KernelDatabase,
  agentId: string,
  mcpConfig: AgentMcpConfig,
): Agent {
  const existing = kdb.db.select().from(agents).where(eq(agents.id, agentId)).get();
  if (!existing) {
    throw new Error(`Agent "${agentId}" not found`);
  }
  const normalized = AgentMcpConfigSchema.parse(mcpConfig);
  const now = Date.now();
  kdb.db
    .update(agents)
    .set({ mcpConfigJson: JSON.stringify(normalized), updatedAt: now })
    .where(eq(agents.id, agentId))
    .run();
  return mapAgentRow({
    ...existing,
    mcpConfigJson: JSON.stringify(normalized),
    updatedAt: now,
  });
}
