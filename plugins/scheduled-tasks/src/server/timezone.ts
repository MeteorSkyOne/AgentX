import {
  DEFAULT_POST_TITLE_TEMPLATE,
  DEFAULT_SCHEDULE_TIMEZONE,
  MAX_POST_TITLE_LENGTH,
} from "../schema.ts";
import { ScheduledTaskError } from "./errors.ts";

export interface WallClock {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

const FORMATTER_CACHE = new Map<string, Intl.DateTimeFormat>();
const MAX_FORMATTER_CACHE = 64;

function getDateTimeFormatter(timeZone: string): Intl.DateTimeFormat {
  const cached = FORMATTER_CACHE.get(timeZone);
  if (cached) return cached;
  let fmt: Intl.DateTimeFormat;
  try {
    fmt = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
  } catch {
    throw new ScheduledTaskError(400, "invalid_timezone", `Invalid IANA timezone: "${timeZone}"`);
  }
  if (FORMATTER_CACHE.size >= MAX_FORMATTER_CACHE) {
    const oldest = FORMATTER_CACHE.keys().next().value;
    if (oldest) FORMATTER_CACHE.delete(oldest);
  }
  FORMATTER_CACHE.set(timeZone, fmt);
  return fmt;
}

export function normalizeTimezone(raw?: string | null): string {
  const tz = (raw ?? "").trim() || DEFAULT_SCHEDULE_TIMEZONE;
  getDateTimeFormatter(tz);
  return tz;
}

export function getWallClock(utcMs: number, timeZone: string): WallClock {
  const fmt = getDateTimeFormatter(timeZone);
  const parts = fmt.formatToParts(new Date(utcMs));
  let year = 0;
  let month = 0;
  let day = 0;
  let hour = 0;
  let minute = 0;
  let second = 0;
  for (const part of parts) {
    if (part.type === "year") year = Number(part.value);
    else if (part.type === "month") month = Number(part.value);
    else if (part.type === "day") day = Number(part.value);
    else if (part.type === "hour") hour = Number(part.value) % 24;
    else if (part.type === "minute") minute = Number(part.value);
    else if (part.type === "second") second = Number(part.value);
  }
  return { year, month, day, hour, minute, second };
}

function getTimezoneOffsetMs(utcMs: number, timeZone: string): number {
  const w = getWallClock(utcMs, timeZone);
  const localAsUtc = Date.UTC(w.year, w.month - 1, w.day, w.hour, w.minute, w.second, 0);
  const alignedUtc = Math.floor(utcMs / 1000) * 1000;
  return localAsUtc - alignedUtc;
}

function matchesWallClock(
  utcMs: number,
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  timeZone: string,
): boolean {
  const w = getWallClock(utcMs, timeZone);
  return (
    w.year === year &&
    w.month === month &&
    w.day === day &&
    w.hour === hour &&
    w.minute === minute &&
    w.second === 0
  );
}

/**
 * Resolves a local wall-clock timestamp `(Y, M, D, h, m)` in `timeZone` to its earliest
 * corresponding UTC epoch ms.
 * - Spring-forward nonexistent local time (DST gap): returns `null`.
 * - Fall-back ambiguous repeated local time (DST overlap): returns the FIRST (earliest) UTC instant.
 */
export function resolveWallClockToFirstUtcMs(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  timeZone: string,
): number | null {
  const guess = Date.UTC(year, month - 1, day, hour, minute, 0, 0);
  const offsetCandidates = new Set<number>();
  for (const h of [-15, -12, -6, 0, 6, 12, 15]) {
    offsetCandidates.add(getTimezoneOffsetMs(guess + h * 3_600_000, timeZone));
  }

  const utcCandidates = new Set<number>();
  for (const off of offsetCandidates) {
    const c = guess - off;
    utcCandidates.add(c);
    for (const deltaH of [-2, 0, 2]) {
      const refinedOff = getTimezoneOffsetMs(c + deltaH * 3_600_000, timeZone);
      utcCandidates.add(guess - refinedOff);
    }
  }

  let earliest: number | null = null;
  for (const c of utcCandidates) {
    if (matchesWallClock(c, year, month, day, hour, minute, timeZone)) {
      if (earliest === null || c < earliest) {
        earliest = c;
      }
    }
  }
  return earliest;
}

export function renderPostTitle(
  template: string,
  taskName: string,
  timezone: string,
  nowMs: number,
): string {
  const tz = normalizeTimezone(timezone);
  const w = getWallClock(nowMs, tz);
  const pad = (n: number) => String(n).padStart(2, "0");
  const dateStr = `${w.year}-${pad(w.month)}-${pad(w.day)}`;
  const timeStr = `${pad(w.hour)}:${pad(w.minute)}`;
  const datetimeStr = `${dateStr} ${timeStr}`;

  const rawTemplate = template.trim() || DEFAULT_POST_TITLE_TEMPLATE;
  const replacements: Record<string, string> = {
    task: taskName,
    date: dateStr,
    time: timeStr,
    datetime: datetimeStr,
  };
  const rendered = rawTemplate
    .replace(/\$\{(task|date|time|datetime)\}/g, (_, key: string) => replacements[key] ?? "")
    .trim();

  if (!rendered) {
    throw new ScheduledTaskError(400, "invalid_post_title", "Post title renders to an empty value");
  }
  const chars = Array.from(rendered);
  if (chars.length > MAX_POST_TITLE_LENGTH) {
    return chars.slice(0, MAX_POST_TITLE_LENGTH).join("").trim();
  }
  return rendered;
}
