import { describe, expect, it } from "vitest";
import type { Message, ProcessItem } from "@/api/types";
import { buildConversationTimeline } from "./conversationTimeline";
import type { MessageRenderItem } from "./types";

const time = (n: number) => `2026-12-01T10:00:${String(n).padStart(2, "0")}Z`;
const user = (n: number): MessageRenderItem => ({ type: "message", message: { id: `u${n}`, sender_type: "user", created_at: time(n) } as Message });
const process: ProcessItem[] = [2, 4, 6].map((n, i) => ({ type: "thinking", text: `thought${n}`, created_at: time(n), process_index: i }));

describe("conversation timeline", () => {
  it("interleaves multiple steering messages with live process segments", () => {
    const rows = buildConversationTimeline([user(1), user(3), user(5)], [{ runID: "run", text: "answer", process }]);
    expect(rows.map(r => r.type)).toEqual(["message", "process", "message", "process", "message", "stream"]);
    expect(rows[1]).toMatchObject({ process: [process[0]] });
    expect(rows[3]).toMatchObject({ process: [process[1]] });
    expect(rows[5]).toMatchObject({ item: { process: [process[2]], text: "answer" } });
  });

  it("reconstructs persisted segments without changing message identity or detail indices", () => {
    const message = { id: "bot", sender_type: "bot", sender_id: "agent", created_at: time(7), body: "answer", metadata: { process } } as Message;
    const rows = buildConversationTimeline([user(1), user(3), { type: "message", message }, user(9)], []);
    expect(rows.map(r => r.type)).toEqual(["message", "process", "message", "message", "message"]);
    expect(rows[1]).toMatchObject({ messageID: "bot", process: [process[0]] });
    expect(rows[3]).toMatchObject({ message, display: { process: process.slice(1), text: "answer" } });
    if (rows[3].type === "message") expect(rows[3].message).toBe(message);
  });

  it("rebases process markers and moves earlier text with its process", () => {
    const rows = buildConversationTimeline([user(1), user(5)], [{ runID: "run", process, text: "<!-- process-break:1 -->early<!-- process-break:3 -->final" }]);
    expect(rows[1]).toMatchObject({ text: "<!-- process-break:1 -->early", process: process.slice(0, 2) });
    expect(rows[3]).toMatchObject({ item: { text: "<!-- process-break:1 -->final", process: process.slice(2) } });
  });

  it("leaves legacy process without timestamps in its original reply", () => {
    const legacy: ProcessItem[] = [{ type: "thinking", text: "old" }];
    const rows = buildConversationTimeline([user(1), user(3)], [{ runID: "run", text: "", process: legacy }]);
    expect(rows.map(r => r.type)).toEqual(["message", "message", "stream"]);
    expect(rows[2]).toMatchObject({ item: { process: legacy } });
  });
});
