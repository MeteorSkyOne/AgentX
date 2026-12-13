import {
  DEFAULT_BRIDGE_MAX_CONTROL_MESSAGES,
  DEFAULT_BRIDGE_MAX_EVENT_BYTES,
  DEFAULT_BRIDGE_MAX_EVENT_MESSAGES,
  DEFAULT_BRIDGE_MAX_OUTBOUND_BYTES,
  DEFAULT_BRIDGE_MAX_OUTBOUND_MESSAGES,
  MAX_BRIDGE_LINE_BYTES,
} from "./protocol.ts";

export type OutboundMessageKind = "control" | "response" | "request" | "event";

export interface OutboundEntry {
  readonly kind: OutboundMessageKind;
  readonly requestId?: number;
  serialized: string;
  readonly byteLength: number;
  cancelled: boolean;
  inQueue: boolean;
  priority: boolean;
  prev: OutboundEntry | null;
  next: OutboundEntry | null;
}

export interface OutboundQueueLimits {
  maxBytes?: number;
  maxMessages?: number;
  maxEventBytes?: number;
  maxEventMessages?: number;
  maxControlMessages?: number;
}

interface DoublyLinkedList {
  head: OutboundEntry | null;
  tail: OutboundEntry | null;
}

/**
 * O(1) bounded FIFO outbound queue with priority control lane and physical memory release.
 * Supports O(1) arbitrary removal for cancelled/timed-out requests before they hit stdin,
 * strict byte/message budgets for events/requests/responses, and automatic event shedding
 * so event floods can never starve requests, cancellations, or shutdown.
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
    this.maxControlMessages = limits.maxControlMessages ?? DEFAULT_BRIDGE_MAX_CONTROL_MESSAGES;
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

  enqueueRequest(requestId: number, serialized: string): OutboundEntry | null {
    const byteLength = Buffer.byteLength(serialized, "utf8");
    if (byteLength > MAX_BRIDGE_LINE_BYTES) return null;
    if (!this.canFitNormal(byteLength)) {
      this.evictEventsToFit(byteLength);
    }
    if (!this.canFitNormal(byteLength)) {
      // Allow a single valid frame <= MAX_BRIDGE_LINE_BYTES when the queue is completely empty.
      if (this.totalCount > 0) return null;
    }
    return this.appendToList(this.normalList, {
      kind: "request",
      requestId,
      serialized,
      byteLength,
      priority: false,
    });
  }

  enqueueEvent(serialized: string): OutboundEntry | null {
    const byteLength = Buffer.byteLength(serialized, "utf8");
    if (
      byteLength > this.maxEventBytes ||
      this.eventBytes + byteLength > this.maxEventBytes ||
      this.eventCount >= this.maxEventMessages ||
      this.totalBytes + byteLength > this.maxBytes ||
      this.totalCount >= this.maxMessages
    ) {
      this.droppedEvents++;
      return null;
    }
    return this.appendToList(this.normalList, {
      kind: "event",
      serialized,
      byteLength,
      priority: false,
    });
  }

  enqueueResponse(serialized: string): OutboundEntry | null {
    const byteLength = Buffer.byteLength(serialized, "utf8");
    if (byteLength > MAX_BRIDGE_LINE_BYTES) return null;
    if (!this.canFitNormal(byteLength)) {
      this.evictEventsToFit(byteLength);
    }
    // Responses to child host/* RPCs are concurrency-bounded by maxConcurrentHostCalls;
    // allow up to 2x maxBytes hard ceiling (or single frame on empty queue) to avoid deadlock.
    if (
      this.totalCount > 0 &&
      (this.totalBytes + byteLength > this.maxBytes * 2 ||
        this.totalCount >= this.maxMessages + this.maxControlMessages)
    ) {
      return null;
    }
    return this.appendToList(this.normalList, {
      kind: "response",
      serialized,
      byteLength,
      priority: false,
    });
  }

  enqueueControl(serialized: string, force = false): OutboundEntry | null {
    const byteLength = Buffer.byteLength(serialized, "utf8");
    if (!force && this.controlCount >= this.maxControlMessages) {
      return null;
    }
    return this.appendToList(this.priorityList, {
      kind: "control",
      serialized,
      byteLength,
      priority: true,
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
        this.droppedEvents++;
        dropped++;
      }
      cursor = next;
    }
    return dropped;
  }

  clear(): void {
    for (const list of [this.priorityList, this.normalList]) {
      let cursor = list.head;
      while (cursor) {
        const next = cursor.next;
        cursor.prev = null;
        cursor.next = null;
        cursor.inQueue = false;
        cursor.cancelled = true;
        cursor.serialized = "";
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
  }

  private canFitNormal(byteLength: number): boolean {
    return this.totalBytes + byteLength <= this.maxBytes && this.totalCount + 1 <= this.maxMessages;
  }

  private evictEventsToFit(neededBytes: number): void {
    let cursor = this.normalList.head;
    while (cursor && !this.canFitNormal(neededBytes)) {
      const next = cursor.next;
      if (cursor.kind === "event") {
        this.unlink(cursor);
        cursor.cancelled = true;
        cursor.serialized = "";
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
    }
  }
}
