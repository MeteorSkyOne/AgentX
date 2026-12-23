import type { Message } from "@agentx/protocol";
import type { ActiveStreamRun } from "../../stores/streamMerge.ts";
import type { ExtendedProcessItem } from "./subagentGrouping.ts";

export type MessageRenderItem =
  | {
      type: "message";
      message: Message;
      display?: { text: string; process: ExtendedProcessItem[] };
    }
  | { type: "team"; sessionID: string; messages: Message[] };

export type ConversationRow =
  | MessageRenderItem
  | { type: "stream"; item: ActiveStreamRun }
  | {
      type: "process";
      key: string;
      process: ExtendedProcessItem[];
      text: string;
      messageID?: string;
      senderID?: string;
      agentID?: string;
    };

export function buildConversationTimeline(
  items: MessageRenderItem[],
  streams: ActiveStreamRun[],
): ConversationRow[] {
  const rows: ConversationRow[] = [];
  const users: Message[] = [];
  const savedRuns = new Set<string>();
  for (const item of items) {
    if (item.type === "message" && item.message.senderType === "user") users.push(item.message);
    if (!streams.length) continue;
    for (const message of item.type === "team" ? item.messages : [item.message]) {
      const runId = message.metadata?.runId;
      if (message.senderType === "agent" && typeof runId === "string") savedRuns.add(runId);
    }
  }
  const before = new Map<string, ConversationRow[]>();

  function split(
    process: ExtendedProcessItem[],
    text: string,
    key: string,
    identity: { messageID?: string; senderID?: string; agentID?: string },
    endedAt?: number,
  ) {
    let offset = 0;
    for (const user of users) {
      if (endedAt !== undefined && user.createdAt >= endedAt) continue;
      let end = offset;
      while (end < process.length) {
        const proc = process[end];
        if (!proc || proc.createdAt === undefined || proc.createdAt >= user.createdAt) {
          break;
        }
        end += 1;
      }
      if (end === offset) continue;
      const count = end - offset;
      const matches = [...text.matchAll(/<!-- process-break:(\d+) -->/g)];
      const boundary = matches.find((m) => Number(m[1]) >= count) ?? matches[matches.length - 1];
      const textEnd = boundary?.index ?? 0;
      const prefix = text.slice(0, textEnd);
      text = text
        .slice(textEnd)
        .replace(
          /<!-- process-break:(\d+) -->/g,
          (_, n) => `<!-- process-break:${Math.max(0, Number(n) - count)} -->`,
        );
      const fragments = before.get(user.id) ?? [];
      fragments.push({
        type: "process",
        key: `${key}:before:${user.id}`,
        process: process.slice(offset, end),
        text: prefix,
        ...identity,
      });
      before.set(user.id, fragments);
      offset = end;
    }
    return { process: process.slice(offset), text };
  }

  const tails: ConversationRow[] = items.map((item) => {
    if (item.type !== "message" || item.message.senderType !== "agent") {
      return item;
    }
    const rawProcess = item.message.metadata?.process;
    if (!Array.isArray(rawProcess) || rawProcess.length === 0) {
      return item;
    }
    const tail = split(
      rawProcess as ExtendedProcessItem[],
      item.message.body,
      item.message.id,
      { messageID: item.message.id, senderID: item.message.senderId },
      item.message.createdAt,
    );
    return { ...item, display: tail };
  });

  // message.created can arrive before run.completed or run.failed. Drop the
  // corresponding preview before split() can insert duplicate process rows.
  const live = streams
    .filter((item) => !savedRuns.has(item.runId))
    .map((item) => {
      const tail = split((item.process ?? []) as ExtendedProcessItem[], item.text, item.runId, {
        agentID: item.agentId,
      });
      return {
        type: "stream" as const,
        item: {
          ...item,
          ...tail,
          thinking: item.process?.length ? "" : item.thinking,
        },
      };
    });

  for (const item of tails) {
    if (item.type === "message") {
      rows.push(...(before.get(item.message.id) ?? []));
    }
    rows.push(item);
  }
  return [...rows, ...live];
}
