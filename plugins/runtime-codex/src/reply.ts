import type { ProcessItem, RuntimeEvent } from "@agentx/plugin-sdk";

interface MessagePart {
  text: string;
  before: number;
  complete: boolean;
}

// Each Codex message has its own id. A tool may finish between two tokens
// of one message, or the authoritative completion may arrive out of order.
export class CodexReply {
  private readonly parts: MessagePart[];
  private readonly current: Map<string, MessagePart>;
  private processCount: number;
  private sent: string;

  constructor() {
    this.parts = [];
    this.current = new Map();
    this.processCount = 0;
    this.sent = "";
  }

  get text(): string {
    return this.sent;
  }

  write(id: string, text: string, complete: boolean, events: RuntimeEvent[]): void {
    let part = this.current.get(id);
    if (!part) {
      if (!text) return;
      part = { text: "", before: this.processCount, complete: false };
      this.current.set(id, part);
      this.parts.push(part);
    }
    if (complete) {
      part.text = text || part.text;
      part.complete = true;
      if (id === "") this.current.delete(id);
    } else {
      part.text += text;
      // Keep token streaming incremental even on long tool-heavy turns.
      if (part === this.parts.at(-1) && part.text.length > text.length) {
        this.sent += text;
        events.push({ type: "delta", text });
        return;
      }
    }
    this.sync(events);
  }

  process(items: ProcessItem[], events: RuntimeEvent[]): void {
    const firstWork = this.processCount === 0;
    this.processCount += items.length;
    // Anchor any finished paragraphs as soon as the first subsequent work arrives.
    if (firstWork || this.parts.length === 1) this.sync(events);
    events.push({ type: "delta", text: "", process: items });
  }

  retry(events: RuntimeEvent[]): void {
    for (const [id, part] of this.current) {
      if (!part.complete) {
        this.parts.splice(this.parts.indexOf(part), 1);
        this.current.delete(id);
      }
    }
    this.sync(events);
  }

  // Goal turns may reuse item ids, but all offsets belong to one transcript.
  endTurn(): void {
    for (const part of this.current.values()) part.complete = true;
    this.current.clear();
  }

  private sync(events: RuntimeEvent[]): void {
    let next = "";
    const single = this.parts.length === 1;
    for (const part of this.parts) {
      const anchored = !single || (part.complete && part.before < this.processCount);
      if (anchored && (part.before || this.processCount)) {
        next += `\n\n<!-- process-break:${part.before} -->\n\n`;
      } else if (next && !/^\s/.test(part.text)) {
        next += "\n\n";
      }
      next += part.text;
    }
    if (next === this.sent) return;
    events.push(
      next.startsWith(this.sent)
        ? { type: "delta", text: next.slice(this.sent.length) }
        : { type: "delta", text: next, clearText: true },
    );
    this.sent = next;
  }
}
