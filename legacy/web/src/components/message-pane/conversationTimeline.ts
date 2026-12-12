import type { ProcessItem } from "@/api/types";
import type { MessageRenderItem, StreamingMessage } from "./types";

export type ConversationRow = MessageRenderItem
  | { type: "stream"; item: StreamingMessage }
  | { type: "process"; key: string; process: ProcessItem[]; text: string; messageID?: string; senderID?: string; agentID?: string };

// Keep the persisted message intact for edit/copy/reply; only its displayed body is sliced.
export function buildConversationTimeline(items: MessageRenderItem[], streams: StreamingMessage[]): ConversationRow[] {
  const rows: ConversationRow[] = [];
  const users = items.flatMap(item => item.type === "message" && item.message.sender_type === "user" ? [item.message] : []);
  const before = new Map<string, ConversationRow[]>();
  function split(process: ProcessItem[], text: string, key: string, identity: { messageID?: string; senderID?: string; agentID?: string }, endedAt?: string) {
    let offset = 0;
    for (const user of users) {
      if (endedAt && Date.parse(user.created_at) >= Date.parse(endedAt)) continue;
      let end = offset;
      // Missing timestamps cannot safely be reconstructed for older replies.
      while (end < process.length && process[end].created_at && Date.parse(process[end].created_at!) < Date.parse(user.created_at)) end++;
      if (end === offset) continue;
      const count = end - offset;
      // Markers refer to the original process array. Move completed text blocks
      // with their process and rebase the remaining marker positions.
      const matches = [...text.matchAll(/<!-- process-break:(\d+) -->/g)];
      const boundary = matches.find(m => Number(m[1]) >= count) ?? matches.at(-1);
      const textEnd = boundary?.index ?? 0;
      const prefix = text.slice(0, textEnd);
      text = text.slice(textEnd).replace(/<!-- process-break:(\d+) -->/g, (_, n) => `<!-- process-break:${Math.max(0, Number(n) - count)} -->`);
      const fragments = before.get(user.id) ?? [];
      fragments.push({ type: "process", key: `${key}:before:${user.id}`, process: process.slice(offset, end), text: prefix, ...identity });
      before.set(user.id, fragments);
      offset = end;
    }
    return { process: process.slice(offset), text };
  }
  const tails: ConversationRow[] = items.map(item => {
    if (item.type !== "message" || item.message.sender_type !== "bot" || !item.message.metadata?.process?.length) return item;
    const message = item.message;
    const tail = split(message.metadata!.process!, message.body, message.id, { messageID: message.id, senderID: message.sender_id }, message.created_at);
    return { ...item, display: tail };
  });
  const live = streams.map(item => {
    const tail = split(item.process ?? [], item.text, item.runID, { agentID: item.agentID }, item.endedAt);
    return { type: "stream" as const, item: { ...item, ...tail, thinking: item.process?.length ? undefined : item.thinking } };
  });
  for (const item of tails) {
    if (item.type === "message") rows.push(...(before.get(item.message.id) ?? []));
    rows.push(item);
  }
  return [...rows, ...live];
}
