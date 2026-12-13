import {
  DEFAULT_BRIDGE_MAX_CONTROL_MESSAGES,
  DEFAULT_BRIDGE_MAX_EVENT_BYTES,
  DEFAULT_BRIDGE_MAX_EVENT_MESSAGES,
  DEFAULT_BRIDGE_MAX_OUTBOUND_BYTES,
  DEFAULT_BRIDGE_MAX_OUTBOUND_MESSAGES,
  MAX_BRIDGE_LINE_BYTES,
  type OutboundQueueLimits,
} from "./protocol.ts";

export type { OutboundQueueLimits };

export type OutboundMessageKind = "control" | "response" | "request" | "event";

export interface OutboundEntry {
  readonly kind: OutboundMessageKind;
  readonly requestId?: number;
  serialized: string;
  readonly byteLength: number;
  cancelled: boolean;
  inQueue: boolean;
  priority: boolean;
  forced: boolean;
  onSettled?: () => void;
  prev: OutboundEntry | null;
  next: OutboundEntry | null;
}

interface DoublyLinkedList {
  head: OutboundEntry | null;
  tail: OutboundEntry | null;
}

function settleEntry(entry: OutboundEntry): void {
  const cb = entry.onSettled;
  entry.onSettled = undefined;
  cb?.();
}

/**
 * O(1) bounded FIFO outbound queue with priority control lane and physical memory release.
 * Enforces one unified global `maxBytes` / `maxMessages` budget across all lanes
 * (request, response, control, event), plus stricter per-lane caps for events and controls,
 * and automatic event shedding so event floods never starve requests, responses, or cancels.
 */
export class BridgeOutboundQueue {
  private readonly maxBytes: number;
  private readonly maxMessages: number;
  private readonly maxEventBytes: number;
  private readonly maxEventMessages: number;
  private readonly maxControlMessages: number;

  private readonly priorityList: DoublyLinkedList = { head: null, tail: null };
  private readonly normalList: DoublyLinkedList = { head: null, tail: null };

  private totalBytes = 0;
  private totalCount = 0;
  private eventBytes = 0;
  private eventCount = 0;
  private controlCount = 0;
  private forcedControlQueued = false;
  private droppedEvents = 0;

  constructor(limits: OutboundQueueLimits = {}) {
    this.maxBytes = limits.maxBytes ?? DEFAULT_BRIDGE_MAX_OUTBOUND_BYTES;
    this.maxMessages = limits.maxMessages ?? DEFAULT_BRIDGE_MAX_OUTBOUND_MESSAGES;
    this.maxEventBytes = Math.min(
      limits.maxEventBytes ?? DEFAULT_BRIDGE_MAX_EVENT_BYTES,
      this.maxBytes,
    );
    this.maxEventMessages = Math.min(
      limits.maxEventMessages ?? DEFAULT_BRIDGE_MAX_EVENT_MESSAGES,
      this.maxMessages,
    );
    this.maxControlMessages = Math.min(
      limits.maxControlMessages ?? DEFAULT_BRIDGE_MAX_CONTROL_MESSAGES,
      this.maxMessages,
    );
  }

  get bytes(): number {
    return this.totalBytes;
  }

  get count(): number {
    return this.totalCount;
  }

  get droppedEventCount(): number {
    return this.droppedEvents;
  }

  hasResponseHeadroom(minBytes = 1024): boolean {
    const nonEventCount = this.totalCount - this.eventCount;
    const nonEventBytes = this.totalBytes - this.eventBytes;
    return nonEventCount < this.maxMessages && nonEventBytes + minBytes <= this.maxBytes;
  }

  enqueueRequest(requestId: number, serialized: string): OutboundEntry | null {
    const byteLength = Buffer.byteLength(serialized, "utf8");
    if (byteLength > MAX_BRIDGE_LINE_BYTES) return null;
    if (!this.canFitGlobal(byteLength)) this.evictEventsToFit(byteLength);
    if (!this.canFitGlobal(byteLength)) return null;
    return this.appendToList(this.normalList, {
      kind: "request",
      requestId,
      serialized,
      byteLength,
      priority: false,
      forced: false,
    });
  }

  enqueueEvent(serialized: string): OutboundEntry | null {
    const byteLength = Buffer.byteLength(serialized, "utf8");
    if (
      byteLength > this.maxEventBytes ||
      this.eventBytes + byteLength > this.maxEventBytes ||
      this.eventCount >= this.maxEventMessages ||
      !this.canFitGlobal(byteLength)
    ) {
      this.droppedEvents++;
      return null;
    }
    return this.appendToList(this.normalList, {
      kind: "event",
      serialized,
      byteLength,
      priority: false,
      forced: false,
    });
  }

  enqueueResponse(serialized: string, onSettled?: () => void): OutboundEntry | null {
    const byteLength = Buffer.byteLength(serialized, "utf8");
    if (byteLength > MAX_BRIDGE_LINE_BYTES) return null;
    if (!this.canFitGlobal(byteLength)) this.evictEventsToFit(byteLength);
    if (!this.canFitGlobal(byteLength)) return null;
    return this.appendToList(this.normalList, {
      kind: "response",
      serialized,
      byteLength,
      priority: false,
      forced: false,
      onSettled,
    });
  }

  enqueueControl(serialized: string, force = false): OutboundEntry | null {
    const byteLength = Buffer.byteLength(serialized, "utf8");
    if (byteLength > MAX_BRIDGE_LINE_BYTES) return null;
    if (force) {
      if (this.forcedControlQueued) return null;
    } else if (this.controlCount >= this.maxControlMessages) {
      return null;
    }
    if (!this.canFitGlobal(byteLength)) this.evictEventsToFit(byteLength);
    if (!this.canFitGlobal(byteLength)) return null;
    if (force) this.forcedControlQueued = true;
    return this.appendToList(this.priorityList, {
      kind: "control",
      serialized,
      byteLength,
      priority: true,
      forced: force,
    });
  }

  shift(): OutboundEntry | null {
    const entry = this.priorityList.head ?? this.normalList.head;
    if (!entry) return null;
    this.unlink(entry);
    return entry;
  }

  remove(entry: OutboundEntry): boolean {
    if (!entry.inQueue) return false;
    this.unlink(entry);
    entry.cancelled = true;
    entry.serialized = "";
    settleEntry(entry);
    return true;
  }

  dropAllEvents(): number {
    let dropped = 0;
    let cursor = this.normalList.head;
    while (cursor) {
      const next = cursor.next;
      if (cursor.kind === "event") {
        this.unlink(cursor);
        cursor.cancelled = true;
        cursor.serialized = "";
        settleEntry(cursor);
        this.droppedEvents++;
        dropped++;
      }
      cursor = next;
    }
    return dropped;
  }

  clear(): void {
    const toSettle: OutboundEntry[] = [];
    for (const list of [this.priorityList, this.normalList]) {
      let cursor = list.head;
      while (cursor) {
        const next = cursor.next;
        cursor.prev = null;
        cursor.next = null;
        cursor.inQueue = false;
        cursor.cancelled = true;
        cursor.serialized = "";
        toSettle.push(cursor);
        cursor = next;
      }
      list.head = null;
      list.tail = null;
    }
    this.totalBytes = 0;
    this.totalCount = 0;
    this.eventBytes = 0;
    this.eventCount = 0;
    this.controlCount = 0;
    this.forcedControlQueued = false;
    for (const entry of toSettle) settleEntry(entry);
  }

  private canFitGlobal(byteLength: number): boolean {
    if (this.totalCount === 0) return byteLength <= MAX_BRIDGE_LINE_BYTES;
    return this.totalBytes + byteLength <= this.maxBytes && this.totalCount + 1 <= this.maxMessages;
  }

  private evictEventsToFit(neededBytes: number): void {
    let cursor = this.normalList.head;
    while (cursor && !this.canFitGlobal(neededBytes)) {
      const next = cursor.next;
      if (cursor.kind === "event") {
        this.unlink(cursor);
        cursor.cancelled = true;
        cursor.serialized = "";
        settleEntry(cursor);
        this.droppedEvents++;
      }
      cursor = next;
    }
  }

  private appendToList(
    list: DoublyLinkedList,
    init: {
      kind: OutboundMessageKind;
      requestId?: number;
      serialized: string;
      byteLength: number;
      priority: boolean;
      forced: boolean;
      onSettled?: () => void;
    },
  ): OutboundEntry {
    const entry: OutboundEntry = {
      kind: init.kind,
      requestId: init.requestId,
      serialized: init.serialized,
      byteLength: init.byteLength,
      cancelled: false,
      inQueue: true,
      priority: init.priority,
      forced: init.forced,
      onSettled: init.onSettled,
      prev: list.tail,
      next: null,
    };
    if (list.tail) {
      list.tail.next = entry;
    } else {
      list.head = entry;
    }
    list.tail = entry;
    this.totalBytes += entry.byteLength;
    this.totalCount++;
    if (entry.kind === "event") {
      this.eventBytes += entry.byteLength;
      this.eventCount++;
    } else if (entry.kind === "control") {
      this.controlCount++;
    }
    return entry;
  }

  private unlink(entry: OutboundEntry): void {
    const list = entry.priority ? this.priorityList : this.normalList;
    if (entry.prev) {
      entry.prev.next = entry.next;
    } else {
      list.head = entry.next;
    }
    if (entry.next) {
      entry.next.prev = entry.prev;
    } else {
      list.tail = entry.prev;
    }
    entry.prev = null;
    entry.next = null;
    entry.inQueue = false;
    this.totalBytes = Math.max(0, this.totalBytes - entry.byteLength);
    this.totalCount = Math.max(0, this.totalCount - 1);
    if (entry.kind === "event") {
      this.eventBytes = Math.max(0, this.eventBytes - entry.byteLength);
      this.eventCount = Math.max(0, this.eventCount - 1);
    } else if (entry.kind === "control") {
      this.controlCount = Math.max(0, this.controlCount - 1);
      if (entry.forced) this.forcedControlQueued = false;
    }
  }
}
