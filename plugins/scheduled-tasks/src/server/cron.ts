import { ScheduledTaskError } from "./errors.ts";
import {
  getWallClock,
  normalizeTimezone,
  renderPostTitle,
  resolveWallClockToFirstUtcMs,
} from "./timezone.ts";

export { normalizeTimezone, renderPostTitle, resolveWallClockToFirstUtcMs };

export interface ParsedCron {
  minutes: boolean[];
  hours: boolean[];
  daysOfMonth: boolean[];
  months: boolean[];
  daysOfWeek: boolean[];
  domWildcard: boolean;
  dowWildcard: boolean;
  everyMs?: number;
}

const DESCRIPTORS: Record<string, string> = {
  "@yearly": "0 0 1 1 *",
  "@annually": "0 0 1 1 *",
  "@monthly": "0 0 1 * *",
  "@weekly": "0 0 * * 0",
  "@daily": "0 0 * * *",
  "@midnight": "0 0 * * *",
  "@hourly": "0 * * * *",
};

const MONTH_NAMES: Record<string, number> = {
  JAN: 1,
  FEB: 2,
  MAR: 3,
  APR: 4,
  MAY: 5,
  JUN: 6,
  JUL: 7,
  AUG: 8,
  SEP: 9,
  OCT: 10,
  NOV: 11,
  DEC: 12,
};

const DOW_NAMES: Record<string, number> = {
  SUN: 0,
  MON: 1,
  TUE: 2,
  WED: 3,
  THU: 4,
  FRI: 5,
  SAT: 6,
};

const SEARCH_HORIZON_YEARS = 8;

function parseFieldAtom(
  token: string,
  min: number,
  max: number,
  names?: Record<string, number>,
): number {
  const upper = token.toUpperCase();
  if (names && upper in names) {
    return names[upper] ?? -1;
  }
  if (!/^\d+$/.test(token)) {
    throw new ScheduledTaskError(400, "invalid_schedule", `Invalid cron token "${token}"`);
  }
  const n = Number(token);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new ScheduledTaskError(
      400,
      "invalid_schedule",
      `Cron value ${token} out of range [${min}..${max}]`,
    );
  }
  return n;
}

function parseCronField(
  raw: string,
  min: number,
  max: number,
  names?: Record<string, number>,
  normalizeValue?: (v: number) => number,
): { table: boolean[]; isWildcard: boolean } {
  const field = raw.trim();
  if (!field) {
    throw new ScheduledTaskError(400, "invalid_schedule", "Empty cron field");
  }
  const size = max + 1;
  const table = new Array<boolean>(size).fill(false);
  let isWildcard = false;

  for (const segment of field.split(",")) {
    if (!segment) {
      throw new ScheduledTaskError(400, "invalid_schedule", `Invalid cron list "${raw}"`);
    }
    const parts = segment.split("/");
    if (parts.length > 2) {
      throw new ScheduledTaskError(400, "invalid_schedule", `Invalid cron step "${segment}"`);
    }
    const rangeExpr = parts[0] ?? "";
    const stepExpr = parts[1];
    let step = 1;
    if (stepExpr !== undefined) {
      if (!/^\d+$/.test(stepExpr)) {
        throw new ScheduledTaskError(400, "invalid_schedule", `Invalid cron step "${segment}"`);
      }
      step = Number(stepExpr);
      if (step <= 0) {
        throw new ScheduledTaskError(
          400,
          "invalid_schedule",
          `Cron step must be > 0 in "${segment}"`,
        );
      }
    }

    let start: number;
    let end: number;
    if (rangeExpr === "*") {
      start = min;
      end = max;
      if (step === 1) {
        isWildcard = true;
      }
    } else if (rangeExpr.includes("-")) {
      const bounds = rangeExpr.split("-");
      if (bounds.length !== 2 || !bounds[0] || !bounds[1]) {
        throw new ScheduledTaskError(400, "invalid_schedule", `Invalid cron range "${segment}"`);
      }
      start = parseFieldAtom(bounds[0], min, max, names);
      end = parseFieldAtom(bounds[1], min, max, names);
      if (start > end) {
        throw new ScheduledTaskError(
          400,
          "invalid_schedule",
          `Reversed cron range "${segment}" (${start} > ${end})`,
        );
      }
    } else {
      start = parseFieldAtom(rangeExpr, min, max, names);
      end = stepExpr !== undefined ? max : start;
    }

    for (let v = start; v <= end; v += step) {
      const normalized = normalizeValue ? normalizeValue(v) : v;
      table[normalized] = true;
    }
  }

  return { table, isWildcard };
}

function parseEveryDurationMs(raw: string): number {
  const expr = raw.trim().toLowerCase();
  if (!expr) {
    throw new ScheduledTaskError(400, "invalid_schedule", "Empty @every duration");
  }
  const tokenRe = /(\d+(?:\.\d+)?)(ms|s|m|h)/g;
  let totalMs = 0;
  let lastIndex = 0;
  for (const match of expr.matchAll(tokenRe)) {
    if (match.index !== lastIndex) {
      throw new ScheduledTaskError(400, "invalid_schedule", `Invalid @every duration "${raw}"`);
    }
    lastIndex = match.index + match[0].length;
    const num = Number(match[1]);
    const unit = match[2];
    if (!Number.isFinite(num) || num <= 0) {
      throw new ScheduledTaskError(400, "invalid_schedule", `Invalid @every duration "${raw}"`);
    }
    const mult = unit === "ms" ? 1 : unit === "s" ? 1_000 : unit === "m" ? 60_000 : 3_600_000;
    totalMs += num * mult;
  }
  if (lastIndex !== expr.length || totalMs <= 0) {
    throw new ScheduledTaskError(400, "invalid_schedule", `Invalid @every duration "${raw}"`);
  }
  const rounded = Math.round(totalMs);
  if (rounded < 1) {
    throw new ScheduledTaskError(400, "invalid_schedule", "@every duration must be >= 1ms");
  }
  return rounded;
}

export function parseCronExpression(raw: string): ParsedCron {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new ScheduledTaskError(400, "invalid_schedule", "Cron schedule is required");
  }
  if (/^@every(?:\s+|$)/i.test(trimmed)) {
    const everyMs = parseEveryDurationMs(trimmed.slice(6));
    return {
      minutes: new Array<boolean>(60).fill(false),
      hours: new Array<boolean>(24).fill(false),
      daysOfMonth: new Array<boolean>(32).fill(false),
      months: new Array<boolean>(13).fill(false),
      daysOfWeek: new Array<boolean>(7).fill(false),
      domWildcard: false,
      dowWildcard: false,
      everyMs,
    };
  }
  const expanded = DESCRIPTORS[trimmed.toLowerCase()] ?? trimmed;
  const fields = expanded.split(/\s+/);
  if (fields.length !== 5) {
    throw new ScheduledTaskError(
      400,
      "invalid_schedule",
      `Cron schedule must have 5 fields (got ${fields.length}): "${raw}"`,
    );
  }
  const [minF, hourF, domF, monF, dowF] = fields as [string, string, string, string, string];
  const minutes = parseCronField(minF, 0, 59);
  const hours = parseCronField(hourF, 0, 23);
  const dom = parseCronField(domF, 1, 31);
  const months = parseCronField(monF, 1, 12, MONTH_NAMES);
  const dow = parseCronField(dowF, 0, 7, DOW_NAMES, (v) => (v === 7 ? 0 : v));

  return {
    minutes: minutes.table,
    hours: hours.table,
    daysOfMonth: dom.table,
    months: months.table,
    daysOfWeek: dow.table.slice(0, 7),
    domWildcard: dom.isWildcard,
    dowWildcard: dow.isWildcard,
  };
}

function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

function dayOfWeekForDate(year: number, month: number, day: number): number {
  return new Date(Date.UTC(year, month - 1, day)).getUTCDay();
}

function dayMatches(cron: ParsedCron, year: number, month: number, day: number): boolean {
  const domOk = cron.daysOfMonth[day] === true;
  const dowOk = cron.daysOfWeek[dayOfWeekForDate(year, month, day)] === true;
  if (!cron.domWildcard && !cron.dowWildcard) {
    return domOk || dowOk;
  }
  return domOk && dowOk;
}

function advanceWallMinute(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
): [number, number, number, number, number] {
  const d = new Date(Date.UTC(year, month - 1, day, hour, minute + 1, 0, 0));
  return [
    d.getUTCFullYear(),
    d.getUTCMonth() + 1,
    d.getUTCDate(),
    d.getUTCHours(),
    d.getUTCMinutes(),
  ];
}

export function nextCronRunMs(schedule: string, timezone: string, afterMs: number): number {
  const tz = normalizeTimezone(timezone);
  const cron = parseCronExpression(schedule);
  if (cron.everyMs !== undefined) {
    return afterMs + cron.everyMs;
  }
  const startWall = getWallClock(afterMs, tz);
  let [year, month, day, hour, minute] = advanceWallMinute(
    startWall.year,
    startWall.month,
    startWall.day,
    startWall.hour,
    startWall.minute,
  );
  const maxYear = startWall.year + SEARCH_HORIZON_YEARS;

  while (year <= maxYear) {
    if (!cron.months[month]) {
      month += 1;
      if (month > 12) {
        month = 1;
        year += 1;
      }
      day = 1;
      hour = 0;
      minute = 0;
      continue;
    }

    const maxDay = daysInMonth(year, month);
    if (day > maxDay || !dayMatches(cron, year, month, day)) {
      day += 1;
      if (day > maxDay) {
        day = 1;
        month += 1;
        if (month > 12) {
          month = 1;
          year += 1;
        }
      }
      hour = 0;
      minute = 0;
      continue;
    }

    if (!cron.hours[hour]) {
      hour += 1;
      if (hour >= 24) {
        hour = 0;
        day += 1;
      }
      minute = 0;
      continue;
    }

    if (!cron.minutes[minute]) {
      minute += 1;
      if (minute >= 60) {
        minute = 0;
        hour += 1;
        if (hour >= 24) {
          hour = 0;
          day += 1;
        }
      }
      continue;
    }

    const utcMs = resolveWallClockToFirstUtcMs(year, month, day, hour, minute, tz);
    if (utcMs !== null && utcMs > afterMs) {
      return utcMs;
    }

    [year, month, day, hour, minute] = advanceWallMinute(year, month, day, hour, minute);
  }

  throw new ScheduledTaskError(
    400,
    "invalid_schedule",
    `Cron schedule "${schedule}" has no upcoming run within ${SEARCH_HORIZON_YEARS} years`,
  );
}
