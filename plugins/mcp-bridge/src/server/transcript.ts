import type { Attachment, Message, ProcessItem, Thread } from "@agentx/protocol";

export const DEFAULT_PAGE_SIZE = 50;
export const MAX_PAGE_SIZE = 500;
export const DEFAULT_SEARCH_LIMIT = 20;
export const MAX_SEARCH_LIMIT = 100;
export const MAX_PAGE_BYTES = 40_000;
const PROCESS_TEXT_LIMIT = 600;
const SNIPPET_RADIUS = 160;
const PROCESS_BREAK_RE = /(\s*<!-- process-break:\d+ -->\s*)+/g;

export interface TranscriptMessage {
  index: number;
  id: string;
  senderType: Message["senderType"];
  senderName: string;
  body: string;
  replyToId: string | null;
  thinking: string;
  process: ProcessItem[];
  attachments: Attachment[];
  createdAt: number;
}

export interface TranscriptPost {
  id: string;
  orgId: string;
  projectId: string;
  projectName?: string;
  channelId: string;
  channelName?: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  archivedAt: number | null;
  messages: TranscriptMessage[];
}

export interface RenderTranscriptOptions {
  includeProcess?: boolean;
  offset?: number;
  limit?: number;
  maxBytes?: number;
  resume?: number;
}

export interface TranscriptPage {
  text: string;
  first: number;
  last: number;
  truncated: boolean;
  resume: number;
}

export interface SearchMatch {
  message: TranscriptMessage;
  snippet: string;
  inProcess: boolean;
}

export function buildTranscriptPost(
  thread: Thread,
  messages: Message[],
  resolveSenderName: (msg: Message) => string,
  meta: { projectName?: string; channelName?: string } = {},
): TranscriptPost {
  return {
    id: thread.id,
    orgId: thread.orgId,
    projectId: thread.projectId,
    projectName: meta.projectName,
    channelId: thread.channelId,
    channelName: meta.channelName,
    title: thread.title,
    createdAt: thread.createdAt,
    updatedAt: thread.updatedAt,
    archivedAt: thread.archivedAt ?? null,
    messages: messages.map((msg, i) => ({
      index: i + 1,
      id: msg.id,
      senderType: msg.senderType,
      senderName: resolveSenderName(msg),
      body: msg.body.replace(PROCESS_BREAK_RE, "\n\n").trim(),
      replyToId: msg.replyToId ?? null,
      thinking: typeof msg.metadata.thinking === "string" ? msg.metadata.thinking.trim() : "",
      process: extractProcessItems(msg.metadata),
      attachments: msg.attachments ?? [],
      createdAt: msg.createdAt,
    })),
  };
}

function extractProcessItems(metadata: Record<string, unknown>): ProcessItem[] {
  const raw = metadata.process;
  if (!Array.isArray(raw)) return [];
  const items: ProcessItem[] = [];
  for (const item of raw) {
    if (
      typeof item === "object" &&
      item !== null &&
      typeof (item as { type?: unknown }).type === "string"
    ) {
      items.push(item as ProcessItem);
    }
  }
  return items;
}

function getEffectiveProcessItems(msg: TranscriptMessage): ProcessItem[] {
  if (msg.process.length > 0) return msg.process;
  if (msg.thinking) return [{ type: "thinking", text: msg.thinking }];
  return [];
}

function formatUtc(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "unknown";
  return new Date(ms)
    .toISOString()
    .replace("T", " ")
    .replace(/\.\d{3}Z$/, " UTC");
}

function oneLine(value: string): string {
  return value.trim().split(/\s+/).filter(Boolean).join(" ");
}

function truncateChars(value: string, limit: number): string {
  const chars = Array.from(value);
  if (chars.length <= limit) return value;
  return `${chars.slice(0, limit).join("")}...`;
}

function compactValue(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return truncateChars(oneLine(value), PROCESS_TEXT_LIMIT);
  try {
    return truncateChars(JSON.stringify(value), PROCESS_TEXT_LIMIT);
  } catch {
    return "";
  }
}

function formatProcessLine(item: ProcessItem): string {
  if (item.type === "tool_call") {
    let line = `- tool \`${item.toolName ?? ""}\``;
    if (item.status) line += ` (${item.status})`;
    const summary = compactValue(item.input);
    if (summary) line += `: ${summary}`;
    return line;
  }
  if (item.type === "tool_result") {
    const summary =
      compactValue(item.output) || truncateChars(oneLine(item.text ?? ""), PROCESS_TEXT_LIMIT);
    return summary ? `  - result: ${summary}` : "";
  }
  const summary = truncateChars(oneLine(item.text ?? ""), PROCESS_TEXT_LIMIT);
  return summary ? `- ${item.type}: ${summary}` : "";
}

function renderMessageMarkdown(
  msg: TranscriptMessage,
  indexById: Map<string, number>,
  includeProcess: boolean,
): string {
  const parts: string[] = [
    `\n---\n\n## [${msg.index}] ${msg.senderName} (${msg.senderType}) - ${formatUtc(msg.createdAt)}\n\n`,
  ];
  if (msg.senderType !== "agent" && msg.replyToId) {
    const idx = indexById.get(msg.replyToId);
    parts.push(idx !== undefined ? `_Reply to [${idx}]_\n\n` : "_Reply to a deleted message_\n\n");
  }
  if (msg.body) {
    parts.push(`${msg.body}\n`);
  }
  if (msg.attachments.length > 0) {
    parts.push("\nAttachments:\n");
    for (const att of msg.attachments) {
      parts.push(`- ${att.filename} (\`${att.id}\`, ${att.contentType}, ${att.sizeBytes} bytes)\n`);
    }
  }
  if (includeProcess) {
    const items = getEffectiveProcessItems(msg);
    if (items.length > 0) {
      parts.push("\n<details><summary>Process</summary>\n\n");
      for (const item of items) {
        if (item.type === "thinking") {
          const text = (item.text ?? "").trim();
          if (text) parts.push(`\n_Thinking:_\n\n${text}\n\n`);
          continue;
        }
        const line = formatProcessLine(item);
        if (line) parts.push(`${line}\n`);
      }
      parts.push("\n</details>\n");
    }
  }
  return parts.join("");
}

/** Cuts UTF-8 bytes at or below `limit` without splitting a multi-byte code point. */
export function cutUtf8Buffer(buf: Uint8Array, limit: number): Uint8Array {
  if (buf.byteLength <= limit) return buf;
  if (limit <= 0) return new Uint8Array(0);
  let end = limit;
  while (end > 0 && ((buf[end] ?? 0) & 0xc0) === 0x80) {
    end -= 1;
  }
  return buf.subarray(0, end);
}

function advanceToUtf8Start(buf: Uint8Array, offset: number): number {
  let idx = Math.max(0, offset);
  while (idx < buf.byteLength && ((buf[idx] ?? 0) & 0xc0) === 0x80) {
    idx += 1;
  }
  return idx;
}

export function renderTranscriptPage(
  post: TranscriptPost,
  opts: RenderTranscriptOptions = {},
): TranscriptPage {
  const offset = Math.max(0, Math.floor(opts.offset ?? 0));
  const limit = opts.limit && opts.limit > 0 ? Math.floor(opts.limit) : post.messages.length;
  const maxBytes = opts.maxBytes ?? MAX_PAGE_BYTES;
  const resume = Math.max(0, Math.floor(opts.resume ?? 0));
  const includeProcess = Boolean(opts.includeProcess);
  const end = Math.min(post.messages.length, offset + limit);

  const indexById = new Map<string, number>();
  for (const m of post.messages) indexById.set(m.id, m.index);

  const encoder = new TextEncoder();
  const decoder = new TextDecoder("utf-8");

  let first = 0;
  let last = 0;
  let truncated = false;
  let nextResume = 0;
  let bodyBytes = 0;
  const bodyChunks: string[] = [];

  for (let i = offset; i < end; i++) {
    const msg = post.messages[i];
    if (!msg) continue;
    const rawContent = renderMessageMarkdown(msg, indexById, includeProcess);
    const contentBytes = encoder.encode(rawContent);
    let startByte = 0;
    let prefix = "";
    if (i === offset && resume > 0 && resume < contentBytes.byteLength) {
      startByte = advanceToUtf8Start(contentBytes, resume);
      prefix = `\n---\n\n## [${msg.index}] ${msg.senderName} (${msg.senderType}), continued\n\n`;
    }
    const prefixBytes = encoder.encode(prefix);
    const remainingBytes = contentBytes.subarray(startByte);
    const entryByteLen = prefixBytes.byteLength + remainingBytes.byteLength;

    let chunkText = prefix + decoder.decode(remainingBytes);
    if (maxBytes > 0 && bodyBytes + entryByteLen > maxBytes) {
      if (first !== 0) break;
      const budget = Math.max(1, maxBytes - prefixBytes.byteLength);
      let kept = cutUtf8Buffer(remainingBytes, budget);
      if (kept.byteLength === 0 && remainingBytes.byteLength > 0) {
        // Keep at least one full UTF-8 code point
        let cpEnd = 1;
        while (
          cpEnd < remainingBytes.byteLength &&
          ((remainingBytes[cpEnd] ?? 0) & 0xc0) === 0x80
        ) {
          cpEnd += 1;
        }
        kept = remainingBytes.subarray(0, cpEnd);
      }
      chunkText = `${prefix}${decoder.decode(kept)}\n\n[message truncated]\n`;
      truncated = true;
      nextResume = startByte + kept.byteLength;
    }

    bodyChunks.push(chunkText);
    bodyBytes += encoder.encode(chunkText).byteLength;
    if (first === 0) first = msg.index;
    last = msg.index;
    if (truncated) break;
  }

  const header: string[] = [
    `# ${post.title.trim() || "Untitled post"}\n\n`,
    `- Post ID: \`${post.id}\`\n`,
  ];
  if (post.projectName) header.push(`- Project: ${post.projectName}\n`);
  if (post.channelName) header.push(`- Channel: #${post.channelName}\n`);
  header.push(`- Created: ${formatUtc(post.createdAt)}\n`);
  header.push(`- Updated: ${formatUtc(post.updatedAt)}\n`);
  if (post.archivedAt !== null) header.push(`- Deleted: ${formatUtc(post.archivedAt)}\n`);
  header.push(`- Messages: ${post.messages.length}\n`);
  if (first !== 0 && (first > 1 || last < post.messages.length)) {
    header.push(`- Showing: messages ${first}-${last}\n`);
  }

  return {
    text: header.join("") + bodyChunks.join(""),
    first,
    last,
    truncated,
    resume: nextResume,
  };
}

function flattenValueForSearch(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    return value.map(flattenValueForSearch).filter(Boolean).join("\n");
  }
  if (typeof value === "object") {
    const obj = value as Record<string, unknown>;
    return Object.keys(obj)
      .sort()
      .map((k) => flattenValueForSearch(obj[k]))
      .filter(Boolean)
      .join("\n");
  }
  return String(value);
}

function processSearchText(items: ProcessItem[]): string {
  const parts: string[] = [];
  for (const item of items) {
    for (const piece of [
      item.toolName ?? "",
      item.text ?? "",
      flattenValueForSearch(item.input),
      flattenValueForSearch(item.output),
    ]) {
      const trimmed = piece.trim();
      if (trimmed) parts.push(trimmed);
    }
  }
  return parts.length > 0 ? `\n${parts.join("\n")}` : "";
}

export function searchTranscriptPost(
  post: TranscriptPost,
  query: string,
  opts: { includeProcess?: boolean; limit?: number } = {},
): SearchMatch[] {
  const terms = query
    .trim()
    .split(/\s+/)
    .map((t) => t.toLowerCase())
    .filter(Boolean);
  if (terms.length === 0) return [];
  const limit = opts.limit && opts.limit > 0 ? Math.floor(opts.limit) : DEFAULT_SEARCH_LIMIT;
  const matches: SearchMatch[] = [];

  for (const msg of post.messages) {
    let visible = msg.body;
    for (const att of msg.attachments) {
      visible += `\n${att.filename}${att.id ? ` ${att.id}` : ""}`;
    }
    const visibleChars = Array.from(visible);
    const fullText = opts.includeProcess
      ? visible + processSearchText(getEffectiveProcessItems(msg))
      : visible;
    const lower = fullText.toLowerCase();

    let firstAt = -1;
    let allFound = true;
    for (const term of terms) {
      const idx = lower.indexOf(term);
      if (idx < 0) {
        allFound = false;
        break;
      }
      if (firstAt < 0 || idx < firstAt) firstAt = idx;
    }
    if (!allFound || firstAt < 0) continue;

    const fullChars = Array.from(fullText);
    const firstCp = Array.from(lower.slice(0, firstAt)).length;
    const start = Math.max(0, firstCp - SNIPPET_RADIUS);
    const end = Math.min(fullChars.length, firstCp + SNIPPET_RADIUS);
    let snippetText = oneLine(fullChars.slice(start, end).join(""));
    if (start > 0) snippetText = `...${snippetText}`;
    if (end < fullChars.length) snippetText = `${snippetText}...`;

    matches.push({
      message: msg,
      snippet: snippetText,
      inProcess: firstCp >= visibleChars.length,
    });
    if (matches.length >= limit) break;
  }

  return matches;
}
