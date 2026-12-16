import { describe, expect, test } from "bun:test";
import type { Message } from "@agentx/protocol";
import {
  computePrependScrollTop,
  flattenMessagePages,
  hasMessageInPages,
  isNearBottom,
  MESSAGE_PAGE_SIZE,
  type MessagePage,
  removeMessageFromPages,
  shouldAutoLoadEarlier,
  sliceFetchedMessagePage,
  upsertMessageInPages,
} from "../src/stores/messagePages.ts";

function mkMsg(n: number, overrides: Partial<Message> = {}): Message {
  return {
    id: `msg_${n}`,
    orgId: "org_1",
    conversationType: "thread",
    conversationId: "thr_1",
    senderType: "user",
    senderId: "usr_1",
    kind: "text",
    body: `Message #${n}`,
    metadata: {},
    replyToId: null,
    attachments: [],
    createdAt: 1_000 + n * 10,
    updatedAt: 1_000 + n * 10,
    ...overrides,
  };
}

describe("web-core tail-first message pagination & scroll helpers (TDD)", () => {
  test("MESSAGE_PAGE_SIZE loads a compact recent tail (30) and sliceFetchedMessagePage detects exact hasMore", () => {
    expect(MESSAGE_PAGE_SIZE).toBe(30);

    // Exact page size (30 rows returned for limit=31) -> hasMore is false (no wasted empty round-trip!)
    const exact30 = Array.from({ length: 30 }, (_, i) => mkMsg(i + 1));
    const pageExact = sliceFetchedMessagePage(exact30, 30);
    expect(pageExact.items).toHaveLength(30);
    expect(pageExact.items[0]?.id).toBe("msg_1");
    expect(pageExact.nextBefore).toBeUndefined();

    // 31 rows returned for limit=31 (messages 75..105) -> trims oldest sentinel (75), keeps 76..105, cursor = msg_76
    const withSentinel = Array.from({ length: 31 }, (_, i) => mkMsg(75 + i));
    const pageMore = sliceFetchedMessagePage(withSentinel, 30);
    expect(pageMore.items).toHaveLength(30);
    expect(pageMore.items[0]?.id).toBe("msg_76");
    expect(pageMore.items[29]?.id).toBe("msg_105");
    expect(pageMore.nextBefore).toBe("msg_76");
  });

  test("flattenMessagePages merges newest-first MessagePage[] and legacy Message[][] in chronological order", () => {
    const page0: MessagePage = {
      items: [mkMsg(76), mkMsg(77)],
      nextBefore: "msg_76",
    };
    const page1: MessagePage = {
      items: [mkMsg(46), mkMsg(75), mkMsg(76, { body: "stale-copy" })],
      nextBefore: "msg_46",
    };
    const flat = flattenMessagePages([page0, page1]);
    expect(flat.map((m) => m.id)).toEqual(["msg_46", "msg_75", "msg_76", "msg_77"]);
    // Newer page0 version wins over any overlapping copy in older pages
    expect(flat.find((m) => m.id === "msg_76")?.body).toBe("Message #76");

    // Legacy Message[][] input remains supported
    const flatLegacy = flattenMessagePages([
      [mkMsg(3), mkMsg(4)],
      [mkMsg(1), mkMsg(2), mkMsg(3)],
    ]);
    expect(flatLegacy.map((m) => m.id)).toEqual(["msg_1", "msg_2", "msg_3", "msg_4"]);
  });

  test("upsertMessageInPages appends to newest page without shifting earlier page cursors or causing duplicates", () => {
    const initial = {
      pages: [
        { items: [mkMsg(76), mkMsg(77)], nextBefore: "msg_76" },
        { items: [mkMsg(46), mkMsg(75)], nextBefore: "msg_46" },
      ],
      pageParams: [undefined, "msg_76"] as Array<string | undefined>,
    };

    // New message 78 arrives via WS -> appended to pages[0], pages[0].nextBefore untouched
    const afterAdd = upsertMessageInPages(initial, mkMsg(78));
    expect(afterAdd?.pages[0]?.items.map((m) => m.id)).toEqual(["msg_76", "msg_77", "msg_78"]);
    expect(afterAdd?.pages[0]?.nextBefore).toBe("msg_76");
    expect(afterAdd?.pages[1]?.items.map((m) => m.id)).toEqual(["msg_46", "msg_75"]);
    expect(hasMessageInPages(afterAdd, "msg_78")).toBe(true);

    // Duplicate delivery (e.g. POST response + WS echo) updates in place without duplicating
    const afterUpdate = upsertMessageInPages(afterAdd, mkMsg(78, { body: "Updated #78" }));
    expect(afterUpdate?.pages[0]?.items.map((m) => m.id)).toEqual(["msg_76", "msg_77", "msg_78"]);
    expect(afterUpdate?.pages[0]?.items[2]?.body).toBe("Updated #78");

    // Updating an older message in page 1 updates page 1 in place
    const afterOlderUpdate = upsertMessageInPages(afterUpdate, mkMsg(46, { body: "Edited #46" }));
    expect(afterOlderUpdate?.pages[1]?.items[0]?.body).toBe("Edited #46");

    // Deleting a message removes it from whichever page holds it
    const afterDelete = removeMessageFromPages(afterOlderUpdate, "msg_75");
    expect(afterDelete?.pages[1]?.items.map((m) => m.id)).toEqual(["msg_46"]);
    expect(hasMessageInPages(afterDelete, "msg_75")).toBe(false);

    // Uncached conversation remains undefined (does not fabricate partial cache before initial GET)
    expect(upsertMessageInPages(undefined, mkMsg(99))).toBeUndefined();
    expect(removeMessageFromPages(undefined, "msg_99")).toBeUndefined();
  });

  test("edits outside the tail refresh quoted text without inserting history, and deletion repairs the cursor", () => {
    const quoted = mkMsg(60, {
      replyToId: "msg_5",
      replyTo: { id: "msg_5", senderType: "user", senderId: "usr_1", body: "old" },
    });
    const old = {
      pages: [
        { items: [quoted], nextBefore: "msg_60" },
        { items: [mkMsg(30), mkMsg(31, { replyToId: "msg_30" })], nextBefore: "msg_30" },
      ],
      pageParams: [undefined, "msg_60"],
    };
    const edited = upsertMessageInPages(old, mkMsg(5, { body: "corrected" }), "update");
    expect(edited?.pages[0]?.items[0]?.replyTo?.body).toBe("corrected");
    expect(hasMessageInPages(edited, "msg_5")).toBe(false);
    expect(quoted.replyTo?.body).toBe("old");
    const deleted = removeMessageFromPages(removeMessageFromPages(edited, "msg_5"), "msg_30");
    expect(deleted?.pages[0]?.items[0]?.replyTo?.deleted).toBe(true);
    expect(deleted?.pages[1]?.items[0]?.replyTo?.deleted).toBe(true);
    expect(deleted?.pages[1]?.nextBefore).toBe("msg_31");
    expect(removeMessageFromPages(deleted, "msg_31")?.pages[1]?.nextBefore).toBe("msg_60");
  });

  test("scroll helpers detect top/bottom thresholds and preserve viewport anchor on prepend", () => {
    expect(shouldAutoLoadEarlier({ scrollTop: 0, scrollHeight: 500, clientHeight: 500 })).toBe(
      false,
    );
    expect(shouldAutoLoadEarlier({ scrollTop: 120, scrollHeight: 2000, clientHeight: 600 })).toBe(
      true,
    );
    expect(shouldAutoLoadEarlier({ scrollTop: 400, scrollHeight: 2000, clientHeight: 600 })).toBe(
      false,
    );

    expect(isNearBottom({ scrollTop: 1350, scrollHeight: 2000, clientHeight: 600 })).toBe(true);
    expect(isNearBottom({ scrollTop: 800, scrollHeight: 2000, clientHeight: 600 })).toBe(false);

    // Prepending 1200px of older messages while user was at scrollTop=80 keeps exact same message under viewport
    expect(computePrependScrollTop(80, 2000, 3200)).toBe(1280);
    expect(computePrependScrollTop(0, 2000, 1800)).toBe(0);
  });
});
