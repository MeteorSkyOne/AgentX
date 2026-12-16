import type { Attachment, Message, ProjectSearchHit } from "@agentx/protocol";
import { and, asc, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import type { KernelDatabase } from "../db/database.ts";
import { agents, channels, messages, orgMembers, projects, threads, users } from "../db/schema.ts";
import { listAttachmentsByMessageIds } from "./chat-extras.ts";
import { formatAgentOriginalHandle, mapMessageRow } from "./chat-records.ts";

const MAX_EXPORT_MESSAGES = 100_000;
const PROCESS_BREAK_RE = /(\s*<!--\s*process-break:\d+\s*-->\s*)+/g;

export interface ThreadExportJsonMessage {
  index: number;
  id: string;
  senderType: Message["senderType"];
  senderId: string;
  senderName: string;
  kind: string;
  body: string;
  replyToId: string | null;
  thinking?: string;
  process?: unknown[];
  attachments: Attachment[];
  createdAt: number;
}

export interface ThreadExportJson {
  id: string;
  title: string;
  projectId: string;
  projectName?: string;
  channelId: string;
  channelName?: string;
  createdAt: number;
  updatedAt: number;
  archivedAt: number | null;
  messages: ThreadExportJsonMessage[];
}

function buildSnippet(text: string, query: string, maxLen = 160): string {
  const normalized = text.replace(/\s+/g, " ").trim();
  if (normalized.length <= maxLen) return normalized;
  const idx = normalized.toLowerCase().indexOf(query.toLowerCase());
  if (idx < 0) return `${normalized.slice(0, maxLen - 1)}…`;
  const start = Math.max(0, idx - 50);
  const end = Math.min(normalized.length, idx + query.length + 90);
  const prefix = start > 0 ? "…" : "";
  const suffix = end < normalized.length ? "…" : "";
  return `${prefix}${normalized.slice(start, end)}${suffix}`;
}

export function searchProjectRecords(
  kdb: KernelDatabase,
  projectId: string,
  rawQuery: string,
  limit = 30,
): ProjectSearchHit[] {
  const q = rawQuery.trim();
  if (!q) return [];
  const cap = Math.min(Math.max(limit, 1), 100);
  const needle = q.toLowerCase();

  const channelRows = kdb.db
    .select({ id: channels.id, name: channels.name })
    .from(channels)
    .where(and(eq(channels.projectId, projectId), isNull(channels.archivedAt)))
    .all();
  const channelNameById = new Map(channelRows.map((c) => [c.id, c.name]));

  const threadRows = kdb.db
    .select()
    .from(threads)
    .where(and(eq(threads.projectId, projectId), isNull(threads.archivedAt)))
    .orderBy(desc(threads.updatedAt))
    .all();

  const threadById = new Map(threadRows.map((t) => [t.id, t]));
  const hits: ProjectSearchHit[] = [];

  for (const t of threadRows) {
    if (hits.length >= cap) break;
    const chName = channelNameById.get(t.channelId);
    if (!chName) continue;
    if (t.title.toLowerCase().includes(needle)) {
      hits.push({
        kind: "thread",
        threadId: t.id,
        channelId: t.channelId,
        channelName: chName,
        threadTitle: t.title,
        snippet: buildSnippet(t.title, q),
        createdAt: t.createdAt,
      });
    }
  }

  if (hits.length < cap && threadRows.length > 0) {
    const threadIds = threadRows.map((t) => t.id);
    const remaining = cap - hits.length;
    const msgRows = kdb.db
      .select({
        id: messages.id,
        conversationId: messages.conversationId,
        body: messages.body,
        createdAt: messages.createdAt,
      })
      .from(messages)
      .where(
        and(
          eq(messages.conversationType, "thread"),
          inArray(messages.conversationId, threadIds),
          sql`instr(lower(${messages.body}), ${needle}) > 0`,
        ),
      )
      .orderBy(desc(messages.createdAt))
      .limit(remaining)
      .all();

    for (const m of msgRows) {
      const t = threadById.get(m.conversationId);
      if (!t) continue;
      const chName = channelNameById.get(t.channelId);
      if (!chName) continue;
      hits.push({
        kind: "message",
        threadId: t.id,
        channelId: t.channelId,
        channelName: chName,
        threadTitle: t.title,
        messageId: m.id,
        snippet: buildSnippet(m.body, q),
        createdAt: m.createdAt,
      });
    }
  }

  hits.sort((a, b) => b.createdAt - a.createdAt);
  return hits.slice(0, cap);
}

function formatIso(ts: number): string {
  return new Date(ts).toISOString();
}

function cleanExportBody(body: string): string {
  return body.replace(PROCESS_BREAK_RE, "\n\n").trim();
}

function formatJsonBlock(value: unknown, maxLen = 600): string {
  if (value === undefined || value === null) return "";
  let text: string;
  if (typeof value === "string") {
    text = value.trim();
  } else {
    try {
      text = JSON.stringify(value, null, 2);
    } catch {
      text = String(value);
    }
  }
  if (!text) return "";
  const chars = Array.from(text);
  if (chars.length > maxLen) {
    text = `${chars.slice(0, maxLen).join("")}...`;
  }
  return text;
}

function formatProcessMarkdown(metadata: Record<string, unknown>): string {
  const lines: string[] = [];
  const thinking = typeof metadata.thinking === "string" ? metadata.thinking.trim() : "";
  if (thinking) {
    lines.push(
      `<details>\n<summary>Thinking</summary>\n\n\`\`\`text\n${thinking}\n\`\`\`\n\n</details>`,
    );
  }
  const proc = metadata.process;
  if (Array.isArray(proc) && proc.length > 0) {
    const blocks: string[] = [];
    for (const entry of proc) {
      if (typeof entry !== "object" || entry === null) continue;
      const rec = entry as Record<string, unknown>;
      const type = typeof rec.type === "string" ? rec.type : "step";
      const toolName =
        typeof rec.toolName === "string"
          ? rec.toolName
          : typeof rec.tool_name === "string"
            ? rec.tool_name
            : "";
      const status = typeof rec.status === "string" ? ` (${rec.status})` : "";
      const inputStr = formatJsonBlock(rec.input);
      const outputStr = formatJsonBlock(rec.output ?? rec.text);

      if (type === "thinking") {
        const text = typeof rec.text === "string" ? rec.text.trim() : "";
        if (text && !thinking) {
          blocks.push(`_Thinking:_\n\n\`\`\`text\n${text}\n\`\`\``);
        }
        continue;
      }

      const header = toolName ? `- **${type}** \`${toolName}\`${status}` : `- **${type}**${status}`;
      const detailParts: string[] = [];
      if (inputStr) {
        detailParts.push(
          `<details>\n<summary>Input</summary>\n\n\`\`\`json\n${inputStr}\n\`\`\`\n\n</details>`,
        );
      }
      if (outputStr) {
        detailParts.push(
          `<details>\n<summary>Output</summary>\n\n\`\`\`text\n${outputStr}\n\`\`\`\n\n</details>`,
        );
      }
      if (detailParts.length > 0) {
        blocks.push(`${header}\n\n${detailParts.join("\n\n")}`);
      } else {
        blocks.push(header);
      }
    }
    if (blocks.length > 0) {
      lines.push(
        `<details>\n<summary>Process Steps</summary>\n\n${blocks.join("\n\n")}\n\n</details>`,
      );
    }
  }
  return lines.join("\n\n");
}

function loadThreadExportContext(kdb: KernelDatabase, threadId: string) {
  const thr = kdb.db.select().from(threads).where(eq(threads.id, threadId)).get();
  if (!thr) return null;

  const project = kdb.db.select().from(projects).where(eq(projects.id, thr.projectId)).get();
  const channel = kdb.db.select().from(channels).where(eq(channels.id, thr.channelId)).get();
  const msgRows = kdb.db
    .select()
    .from(messages)
    .where(and(eq(messages.conversationType, "thread"), eq(messages.conversationId, thr.id)))
    .orderBy(asc(messages.createdAt), sql`rowid ASC`)
    .limit(MAX_EXPORT_MESSAGES)
    .all();

  const attByMessage = new Map<string, Attachment[]>();
  for (let i = 0; i < msgRows.length; i += 500) {
    const chunkIds = msgRows.slice(i, i + 500).map((r) => r.id);
    for (const [msgId, list] of listAttachmentsByMessageIds(kdb, chunkIds)) {
      attByMessage.set(msgId, list);
    }
  }
  const msgs = msgRows.map((r) => mapMessageRow(r, attByMessage.get(r.id) ?? []));

  const userNames = new Map(
    kdb.db
      .select({ id: users.id, displayName: users.displayName, username: users.username })
      .from(orgMembers)
      .innerJoin(users, eq(orgMembers.userId, users.id))
      .where(eq(orgMembers.orgId, thr.orgId))
      .all()
      .map((u) => [u.id, u.displayName || u.username]),
  );
  const missingUserIds = Array.from(
    new Set(
      msgs
        .filter((m) => m.senderType === "user" && !userNames.has(m.senderId))
        .map((m) => m.senderId),
    ),
  );
  if (missingUserIds.length > 0) {
    for (const u of kdb.db
      .select({ id: users.id, displayName: users.displayName, username: users.username })
      .from(users)
      .where(inArray(users.id, missingUserIds))
      .all()) {
      userNames.set(u.id, u.displayName || u.username);
    }
  }

  const agentNames = new Map(
    kdb.db
      .select({ id: agents.id, name: agents.name, handle: agents.handle })
      .from(agents)
      .where(eq(agents.orgId, thr.orgId))
      .all()
      .map((a) => [a.id, `${a.name} (@${formatAgentOriginalHandle(a.handle, a.id)})`]),
  );

  const resolveSender = (m: Message): string =>
    m.senderType === "user"
      ? (userNames.get(m.senderId) ?? m.senderId)
      : m.senderType === "agent"
        ? (agentNames.get(m.senderId) ?? m.senderId)
        : m.senderId;

  const title = thr.title.trim() || "Untitled Thread";
  const slug = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 48);

  return { thr, project, channel, msgs, resolveSender, title, slug };
}

export function exportThreadMarkdownRecord(
  kdb: KernelDatabase,
  threadId: string,
  options: { includeProcess?: boolean } = {},
): { filename: string; markdown: string } | null {
  const ctx = loadThreadExportContext(kdb, threadId);
  if (!ctx) return null;
  const { thr, project, channel, msgs, resolveSender, title, slug } = ctx;

  const indexById = new Map<string, number>();
  msgs.forEach((m, i) => {
    indexById.set(m.id, i + 1);
  });

  const out: string[] = [
    `# ${title}`,
    "",
    `- Thread ID: \`${thr.id}\``,
    ...(project ? [`- Project: ${project.name}`] : []),
    ...(channel ? [`- Channel: #${channel.name}`] : []),
    `- Created: ${formatIso(thr.createdAt)}`,
    `- Updated: ${formatIso(thr.updatedAt)}`,
    ...(thr.archivedAt ? [`- Archived: ${formatIso(thr.archivedAt)}`] : []),
    `- Messages: ${msgs.length}`,
  ];

  msgs.forEach((m, idx) => {
    out.push(
      "",
      "---",
      "",
      `## [${idx + 1}] ${resolveSender(m)} (${m.senderType}) - ${formatIso(m.createdAt)}`,
      "",
    );
    if (m.senderType !== "agent" && m.replyToId) {
      const refIdx = indexById.get(m.replyToId);
      if (refIdx) out.push(`> Replying to [${refIdx}]`, "");
      else out.push("> _Reply to a deleted message_", "");
    }
    const cleanedBody = cleanExportBody(m.body);
    if (cleanedBody) {
      out.push(cleanedBody, "");
    }
    if (m.attachments.length > 0) {
      out.push(
        `Attachments: ${m.attachments
          .map((a) => `\`${a.filename}\` (${a.contentType}, ${a.sizeBytes} bytes)`)
          .join(", ")}`,
        "",
      );
    }
    if (options.includeProcess) {
      const procMd = formatProcessMarkdown(m.metadata);
      if (procMd) out.push(procMd, "");
    }
  });

  const filename = `${slug ? `${slug}-` : ""}${thr.id}.md`;
  return { filename, markdown: out.join("\n") };
}

export function exportThreadJsonRecord(
  kdb: KernelDatabase,
  threadId: string,
): { filename: string; data: ThreadExportJson } | null {
  const ctx = loadThreadExportContext(kdb, threadId);
  if (!ctx) return null;
  const { thr, project, channel, msgs, resolveSender, slug } = ctx;

  const data: ThreadExportJson = {
    id: thr.id,
    title: thr.title,
    projectId: thr.projectId,
    ...(project ? { projectName: project.name } : {}),
    channelId: thr.channelId,
    ...(channel ? { channelName: channel.name } : {}),
    createdAt: thr.createdAt,
    updatedAt: thr.updatedAt,
    archivedAt: thr.archivedAt ?? null,
    messages: msgs.map((m, idx) => {
      const thinking = typeof m.metadata.thinking === "string" ? m.metadata.thinking.trim() : "";
      const proc = Array.isArray(m.metadata.process) ? m.metadata.process : undefined;
      return {
        index: idx + 1,
        id: m.id,
        senderType: m.senderType,
        senderId: m.senderId,
        senderName: resolveSender(m),
        kind: m.kind,
        body: cleanExportBody(m.body),
        replyToId: m.replyToId ?? null,
        ...(thinking ? { thinking } : {}),
        ...(proc && proc.length > 0 ? { process: proc } : {}),
        attachments: m.attachments,
        createdAt: m.createdAt,
      };
    }),
  };

  const filename = `${slug ? `${slug}-` : ""}${thr.id}.json`;
  return { filename, data };
}
