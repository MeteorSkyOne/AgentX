import type { Message } from "@agentx/protocol";
import type { InfiniteData } from "@tanstack/react-query";

/** Compact initial tail loaded when entering a conversation; older history loads lazily on scroll-up. */
export const MESSAGE_PAGE_SIZE = 30;

export interface MessagePage {
  items: Message[];
  nextBefore?: string;
}

export interface ScrollMetrics {
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
}

function pageItems(page: Message[] | MessagePage): Message[] {
  return Array.isArray(page) ? page : page.items;
}

/**
 * Converts a `limit = pageSize + 1` ascending response into a fixed-size page with exact `nextBefore`
 * cursor (eliminating the extra empty round-trip when total messages is an exact multiple of `pageSize`).
 */
export function sliceFetchedMessagePage(
  rows: Message[],
  pageSize = MESSAGE_PAGE_SIZE,
): MessagePage {
  if (rows.length > pageSize) {
    const items = rows.slice(rows.length - pageSize);
    return {
      items,
      nextBefore: items[0]?.id,
    };
  }
  return {
    items: rows,
    nextBefore: undefined,
  };
}

/**
 * Flattens newest-first infinite query pages into ascending chronological order, deduplicating
 * overlapping IDs while preferring the freshest copy from newer pages.
 */
export function flattenMessagePages(
  pages: readonly (Message[] | MessagePage)[] | undefined,
): Message[] {
  if (!pages || pages.length === 0) return [];
  const latestById = new Map<string, Message>();
  // Iterate oldest -> newest so newer pages overwrite stale duplicates in latestById.
  const orderedIds: string[] = [];
  for (let i = pages.length - 1; i >= 0; i -= 1) {
    const page = pages[i];
    if (!page) continue;
    for (const msg of pageItems(page)) {
      if (!latestById.has(msg.id)) {
        orderedIds.push(msg.id);
      }
      latestById.set(msg.id, msg);
    }
  }
  const result: Message[] = [];
  for (const id of orderedIds) {
    const msg = latestById.get(id);
    if (msg) result.push(msg);
  }
  return result;
}

export function hasMessageInPages(
  data: InfiniteData<MessagePage> | undefined,
  messageId: string,
): boolean {
  if (!data || !messageId) return false;
  for (const page of data.pages) {
    if (page.items.some((m) => m.id === messageId)) return true;
  }
  return false;
}

/**
 * Upserts a live message directly into the cached infinite pages without re-fetching earlier pages.
 * Keeps `pages[0].nextBefore` untouched so loaded historical page boundaries never drift.
 */
export function upsertMessageInPages(
  data: InfiniteData<MessagePage> | undefined,
  msg: Message,
): InfiniteData<MessagePage> | undefined {
  if (!data || data.pages.length === 0) return data;

  for (let pIdx = 0; pIdx < data.pages.length; pIdx += 1) {
    const page = data.pages[pIdx];
    if (!page) continue;
    const mIdx = page.items.findIndex((m) => m.id === msg.id);
    if (mIdx >= 0) {
      const nextItems = [...page.items];
      nextItems[mIdx] = msg;
      const nextPages = [...data.pages];
      nextPages[pIdx] = { ...page, items: nextItems };
      return { ...data, pages: nextPages };
    }
  }

  const newestPage = data.pages[0];
  if (!newestPage) return data;
  const nextItems = [...newestPage.items, msg];
  const lastExisting = newestPage.items[newestPage.items.length - 1];
  if (lastExisting && msg.createdAt < lastExisting.createdAt) {
    nextItems.sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
  }
  const nextPages = [...data.pages];
  nextPages[0] = { ...newestPage, items: nextItems };
  return { ...data, pages: nextPages };
}

export function removeMessageFromPages(
  data: InfiniteData<MessagePage> | undefined,
  messageId: string,
): InfiniteData<MessagePage> | undefined {
  if (!data || data.pages.length === 0 || !messageId) return data;
  let changed = false;
  const nextPages = data.pages.map((page) => {
    const filtered = page.items.filter((m) => m.id !== messageId);
    if (filtered.length === page.items.length) return page;
    changed = true;
    return { ...page, items: filtered };
  });
  return changed ? { ...data, pages: nextPages } : data;
}

export function shouldAutoLoadEarlier(metrics: ScrollMetrics, thresholdPx = 160): boolean {
  if (metrics.scrollHeight <= metrics.clientHeight) return false;
  return metrics.scrollTop <= thresholdPx;
}

export function isNearBottom(metrics: ScrollMetrics, thresholdPx = 120): boolean {
  return metrics.scrollHeight - metrics.scrollTop - metrics.clientHeight <= thresholdPx;
}

export function computePrependScrollTop(
  prevScrollTop: number,
  prevScrollHeight: number,
  nextScrollHeight: number,
): number {
  return Math.max(0, prevScrollTop + (nextScrollHeight - prevScrollHeight));
}
