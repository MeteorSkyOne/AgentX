export interface QueuedOutputItem {
  serialized: string;
  byteLength: number;
  resolve: () => void;
}

export type StdioWriteLineFn = (
  line: string,
  signal?: AbortSignal,
  onProgress?: (bytesWritten: number) => void,
) => void | Promise<void>;

export {
  type ClassifiedStdioLine,
  ControlResponseBuffer,
  classifyIncomingStdioLine,
  type PendingControlResponse,
  typedRequestKey,
  waitWithStallTimers,
} from "./stdio-classify.ts";

import {
  type ClassifiedStdioLine,
  ControlResponseBuffer,
  typedRequestKey,
} from "./stdio-classify.ts";

export type DeferredStdioItem = Exclude<ClassifiedStdioLine, { kind: "cancel" | "notification" }>;

export function commitClassifiedStdioItem(params: {
  item: DeferredStdioItem;
  outbound: StdioOutboundStager;
  pendingOrdinary: IndexedInputQueue<string>;
  maxQueuedReqs: number;
  maxQueuedBytes: number;
  parseErrorCode: number;
  invalidRequestCode: number;
}): boolean {
  const { item, outbound, pendingOrdinary, maxQueuedReqs, maxQueuedBytes } = params;
  switch (item.kind) {
    case "parse_error":
      return outbound.tryEnqueueControlError(null, params.parseErrorCode, "Parse error", false);
    case "invalid_request":
      return outbound.tryEnqueueControlError(
        item.id,
        params.invalidRequestCode,
        "Invalid Request",
        false,
      );
    case "oversized_error":
      return outbound.tryEnqueueControlError(
        null,
        params.parseErrorCode,
        "Message exceeds max line size",
        false,
      );
    case "request":
      if (pendingOrdinary.canAccept(item.byteLength, maxQueuedReqs, maxQueuedBytes)) {
        pendingOrdinary.push(item.raw, item.byteLength, item.id);
        return true;
      }
      return outbound.tryEnqueueControlError(
        item.id,
        -32000,
        "Server overloaded: request queue full",
        false,
      );
  }
}

interface IndexedNode<T> {
  value: T;
  key: string | null;
  byteLength: number;
  prev: IndexedNode<T> | null;
  next: IndexedNode<T> | null;
}

/**
 * Worst-case O(1) FIFO queue with O(1) typed request-ID cancellation lookup, exact byte accounting,
 * and immediate physical release of dequeued or cancelled payloads (zero tombstone retention).
 * Used both for admitted-pending ordinary requests and parse-once deferred input frames so
 * incoming lines are never re-parsed, linearly scanned, or leaked under sustained backpressure.
 */
export class IndexedInputQueue<T> {
  private head: IndexedNode<T> | null = null;
  private tail: IndexedNode<T> | null = null;
  private activeCount = 0;
  private activeBytes = 0;
  private readonly byKey = new Map<string, Set<IndexedNode<T>>>();

  get length(): number {
    return this.activeCount;
  }

  get bytes(): number {
    return this.activeBytes;
  }

  canAccept(byteLength: number, maxCount: number, maxBytes: number): boolean {
    return (
      this.activeCount < maxCount &&
      (this.activeCount === 0 || this.activeBytes + byteLength <= maxBytes)
    );
  }

  isFull(maxCount: number, maxBytes: number): boolean {
    return this.activeCount >= maxCount || this.activeBytes >= maxBytes;
  }

  push(value: T, byteLength: number, requestId: string | number | null): void {
    const key = requestId === null ? null : typedRequestKey(requestId);
    const node: IndexedNode<T> = {
      value,
      key,
      byteLength,
      prev: this.tail,
      next: null,
    };
    if (this.tail) {
      this.tail.next = node;
    } else {
      this.head = node;
    }
    this.tail = node;
    this.activeCount++;
    this.activeBytes += byteLength;
    if (key !== null) {
      let bucket = this.byKey.get(key);
      if (!bucket) {
        bucket = new Set();
        this.byKey.set(key, bucket);
      }
      bucket.add(node);
    }
  }

  peek(): T | undefined {
    return this.head?.value;
  }

  shift(): T | undefined {
    const node = this.head;
    if (!node) return undefined;
    this.unlinkNode(node);
    if (node.key !== null) this.unlinkKey(node.key, node);
    return node.value;
  }

  cancelById(requestId: string | number): boolean {
    return this.cancelByIdWithBytes(requestId) > 0;
  }

  cancelByIdWithBytes(requestId: string | number): number {
    const key = typedRequestKey(requestId);
    const bucket = this.byKey.get(key);
    if (!bucket || bucket.size === 0) return 0;
    const node = bucket.values().next().value;
    if (!node) return 0;
    bucket.delete(node);
    if (bucket.size === 0) this.byKey.delete(key);
    this.unlinkNode(node);
    return node.byteLength;
  }

  clear(): void {
    let curr = this.head;
    while (curr) {
      const next = curr.next;
      curr.prev = null;
      curr.next = null;
      curr = next;
    }
    this.head = null;
    this.tail = null;
    this.activeCount = 0;
    this.activeBytes = 0;
    this.byKey.clear();
  }

  *[Symbol.iterator](): IterableIterator<T> {
    let curr = this.head;
    while (curr) {
      yield curr.value;
      curr = curr.next;
    }
  }

  private unlinkNode(node: IndexedNode<T>): void {
    if (node.prev) {
      node.prev.next = node.next;
    } else {
      this.head = node.next;
    }
    if (node.next) {
      node.next.prev = node.prev;
    } else {
      this.tail = node.prev;
    }
    node.prev = null;
    node.next = null;
    this.activeCount = Math.max(0, this.activeCount - 1);
    this.activeBytes = Math.max(0, this.activeBytes - node.byteLength);
  }

  private unlinkKey(key: string, target: IndexedNode<T>): void {
    const bucket = this.byKey.get(key);
    if (!bucket) return;
    bucket.delete(target);
    if (bucket.size === 0) this.byKey.delete(key);
  }
}

interface PendingOrdinaryResponse {
  serialized: string;
  byteLength: number;
  resolve: () => void;
}

/**
 * Coordinates bounded control responses and pending ordinary JSON-RPC responses in front of
 * `StdioOutputQueue`, prioritizing control frames while strictly gating `StdioOutputQueue`
 * within `(maxOutMsgs, maxOutBytes)`.
 */
export class StdioOutboundStager {
  private readonly control: ControlResponseBuffer;
  private readonly ordinary: PendingOrdinaryResponse[] = [];

  constructor(
    private readonly output: StdioOutputQueue,
    private readonly signal: AbortSignal,
    private readonly maxOutBytes: number,
    private readonly maxOutMsgs: number,
    maxCtrlMsgs: number,
    maxCtrlBytes: number,
  ) {
    this.control = new ControlResponseBuffer(maxCtrlMsgs, maxCtrlBytes);
  }

  get hasPending(): boolean {
    return this.control.length > 0 || this.ordinary.length > 0;
  }

  drainToOutput(): void {
    while (!this.signal.aborted) {
      const ctrl = this.control.peek();
      if (ctrl && this.output.canEnqueue(ctrl.byteLength, this.maxOutBytes, this.maxOutMsgs)) {
        this.control.shift();
        void this.output.enqueueSerialized(ctrl.serialized, ctrl.byteLength);
        continue;
      }
      if (this.control.length === 0) {
        const ord = this.ordinary[0];
        if (ord && this.output.canEnqueue(ord.byteLength, this.maxOutBytes, this.maxOutMsgs)) {
          this.ordinary.shift();
          void this.output.enqueueSerialized(ord.serialized, ord.byteLength).then(ord.resolve);
          continue;
        }
      }
      break;
    }
  }

  tryEnqueueControlError(
    id: string | number | null,
    code: number,
    message: string,
    droppable: boolean,
  ): boolean {
    if (this.signal.aborted) return true;
    const serialized = `${JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } })}\n`;
    const byteLength = Buffer.byteLength(serialized, "utf8");
    if (
      this.control.length === 0 &&
      this.output.canEnqueue(byteLength, this.maxOutBytes, this.maxOutMsgs)
    ) {
      void this.output.enqueueSerialized(serialized, byteLength);
      return true;
    }
    return this.control.push(serialized, byteLength, droppable);
  }

  enqueueOrdinaryResponse(payload: unknown): Promise<void> {
    if (this.signal.aborted) return Promise.resolve();
    const serialized = `${JSON.stringify(payload)}\n`;
    const byteLength = Buffer.byteLength(serialized, "utf8");
    if (
      this.control.length === 0 &&
      this.ordinary.length === 0 &&
      this.output.canEnqueue(byteLength, this.maxOutBytes, this.maxOutMsgs)
    ) {
      return this.output.enqueueSerialized(serialized, byteLength);
    }
    return new Promise<void>((resolve) => {
      this.ordinary.push({ serialized, byteLength, resolve });
      this.drainToOutput();
    });
  }

  clear(): void {
    this.control.clear();
    while (this.ordinary.length > 0) {
      this.ordinary.shift()?.resolve();
    }
  }
}

/**
 * Explicit FIFO serialized output queue with exact byte/count accounting, capacity gating,
 * progress notifications, immediate memory release on abort, and synchronous truncation detection.
 */
export class StdioOutputQueue {
  private readonly queue: QueuedOutputItem[] = [];
  private activeItem: QueuedOutputItem | null = null;
  private activeBytesWritten = 0;
  private queuedBytes = 0;
  private pumping = false;
  private truncated = false;

  constructor(
    private readonly writeLine: StdioWriteLineFn,
    private readonly signal: AbortSignal,
    private readonly hooks: {
      onProgress: () => void;
      onCapacityChange: () => void;
      onDrainCheck: () => void;
      onFatalWriteError: (reason: string) => void;
    },
  ) {}

  get pendingBytes(): number {
    return this.queuedBytes;
  }

  get pendingCount(): number {
    return this.queue.length + (this.activeItem ? 1 : 0);
  }

  get hasPending(): boolean {
    return this.queue.length > 0 || this.activeItem !== null;
  }

  get truncatedFrame(): boolean {
    return this.truncated;
  }

  canEnqueue(extraBytes: number, maxBytes: number, maxMessages: number): boolean {
    if (this.pendingCount === 0) return true;
    if (this.pendingCount >= maxMessages) return false;
    if (this.queuedBytes + extraBytes > maxBytes) return false;
    return true;
  }

  enqueue(payload: unknown): Promise<void> {
    if (this.signal.aborted) return Promise.resolve();
    const serialized = `${JSON.stringify(payload)}\n`;
    const byteLength = Buffer.byteLength(serialized, "utf8");
    return this.enqueueSerialized(serialized, byteLength);
  }

  enqueueSerialized(serialized: string, byteLength: number): Promise<void> {
    if (this.signal.aborted) return Promise.resolve();
    return new Promise<void>((resolve) => {
      this.queue.push({ serialized, byteLength, resolve });
      this.queuedBytes += byteLength;
      void this.pump();
    });
  }

  /**
   * Synchronously records whether an in-progress frame was truncated and releases all unstarted
   * serialized frames immediately so large buffered payloads are freed on abort/shutdown.
   */
  abortAndClear(): void {
    if (
      this.activeItem &&
      this.activeBytesWritten > 0 &&
      this.activeBytesWritten < this.activeItem.byteLength
    ) {
      this.truncated = true;
    }
    while (this.queue.length > 0) {
      const dropped = this.queue.shift();
      if (dropped) {
        this.queuedBytes = Math.max(0, this.queuedBytes - dropped.byteLength);
        dropped.resolve();
      }
    }
  }

  private async pump(): Promise<void> {
    if (this.pumping) return;
    this.pumping = true;
    try {
      while (this.queue.length > 0 && !this.signal.aborted) {
        const item = this.queue.shift();
        if (!item) break;
        this.activeItem = item;
        this.activeBytesWritten = 0;
        try {
          await this.writeLine(item.serialized, this.signal, (n) => {
            if (n > 0) {
              this.activeBytesWritten += n;
              this.hooks.onProgress();
            }
          });
          if (this.signal.aborted) {
            if (this.activeBytesWritten > 0 && this.activeBytesWritten < item.byteLength) {
              this.truncated = true;
            }
          } else {
            this.hooks.onProgress();
          }
        } catch (err) {
          if (this.activeBytesWritten > 0 && this.activeBytesWritten < item.byteLength) {
            this.truncated = true;
          }
          const msg = err instanceof Error ? err.message : "Stdio write failed";
          this.hooks.onFatalWriteError(msg);
        } finally {
          this.activeItem = null;
          this.activeBytesWritten = 0;
          this.queuedBytes = Math.max(0, this.queuedBytes - item.byteLength);
          item.resolve();
          this.hooks.onCapacityChange();
          this.hooks.onDrainCheck();
        }
      }
    } finally {
      this.pumping = false;
      this.hooks.onDrainCheck();
    }
  }
}
