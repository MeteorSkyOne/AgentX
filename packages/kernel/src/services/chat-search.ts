import type { ProjectSearchHit } from "@agentx/protocol";
import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import type { KernelDatabase } from "../db/database.ts";
import { agents, channels, messages, orgMembers, projects, threads, users } from "../db/schema.ts";
import { listMessageRecords } from "./chat-records.ts";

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
    const items: string[] = [];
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
      if (toolName) items.push(`- **${type}** \`${toolName}\`${status}`);
      else items.push(`- **${type}**${status}`);
    }
    if (items.length > 0) {
      lines.push(
        `<details>\n<summary>Process Steps</summary>\n\n${items.join("\n")}\n\n</details>`,
      );
    }
  }
  return lines.join("\n\n");
}

export function exportThreadMarkdownRecord(
  kdb: KernelDatabase,
  threadId: string,
  options: { includeProcess?: boolean } = {},
): { filename: string; markdown: string } | null {
  const thr = kdb.db.select().from(threads).where(eq(threads.id, threadId)).get();
  if (!thr) return null;

  const project = kdb.db.select().from(projects).where(eq(projects.id, thr.projectId)).get();
  const channel = kdb.db.select().from(channels).where(eq(channels.id, thr.channelId)).get();
  const msgs = listMessageRecords(kdb, "thread", thr.id, 500);

  const userNames = new Map(
    kdb.db
      .select({ id: users.id, displayName: users.displayName, username: users.username })
      .from(orgMembers)
      .innerJoin(users, eq(orgMembers.userId, users.id))
      .where(eq(orgMembers.orgId, thr.orgId))
      .all()
      .map((u) => [u.id, u.displayName || u.username]),
  );
  const agentNames = new Map(
    kdb.db
      .select({ id: agents.id, name: agents.name, handle: agents.handle })
      .from(agents)
      .where(eq(agents.orgId, thr.orgId))
      .all()
      .map((a) => [a.id, `${a.name} (@${a.handle})`]),
  );

  const indexById = new Map<string, number>();
  msgs.forEach((m, i) => {
    indexById.set(m.id, i + 1);
  });

  const title = thr.title.trim() || "Untitled Thread";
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
    const senderLabel =
      m.senderType === "user"
        ? (userNames.get(m.senderId) ?? m.senderId)
        : m.senderType === "agent"
          ? (agentNames.get(m.senderId) ?? m.senderId)
          : m.senderId;

    out.push(
      "",
      "---",
      "",
      `## [${idx + 1}] ${senderLabel} (${m.senderType}) - ${formatIso(m.createdAt)}`,
      "",
    );
    if (m.replyToId) {
      const refIdx = indexById.get(m.replyToId);
      if (refIdx) out.push(`> Replying to [${refIdx}]`, "");
    }
    if (m.body.trim()) {
      out.push(m.body.trim(), "");
    }
    if (m.attachments.length > 0) {
      out.push(
        "Attachments: " +
          m.attachments
            .map((a) => `\`${a.filename}\` (${a.contentType}, ${a.sizeBytes} bytes)`)
            .join(", "),
        "",
      );
    }
    if (options.includeProcess) {
      const procMd = formatProcessMarkdown(m.metadata);
      if (procMd) out.push(procMd, "");
    }
  });

  const slug = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 48);
  const filename = `${slug ? `${slug}-` : ""}${thr.id}.md`;
  return { filename, markdown: out.join("\n") };
}
