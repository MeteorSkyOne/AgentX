import { SystemOpsValidationError } from "./settings.ts";

const MAX_TIMER_DELAY_MS = 2_147_483_647;

function resolveWallClockUtcMs(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  timezone: string,
): number | null {
  if (timezone === "UTC") {
    return Date.UTC(year, month - 1, day, hour, minute, 0, 0);
  }
  const effectiveTz =
    timezone === "Local" ? Intl.DateTimeFormat().resolvedOptions().timeZone : timezone;
  const guess = Date.UTC(year, month - 1, day, hour, minute, 0, 0);
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone: effectiveTz,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
  const getParts = (ms: number) => {
    const parts = fmt.formatToParts(new Date(ms));
    const map: Record<string, number> = {};
    for (const p of parts) {
      if (p.type !== "literal") map[p.type] = Number(p.value);
    }
    const h = map.hour === 24 ? 0 : (map.hour ?? 0);
    return {
      year: map.year ?? 0,
      month: map.month ?? 0,
      day: map.day ?? 0,
      hour: h,
      minute: map.minute ?? 0,
    };
  };

  let candidate = guess;
  for (let i = 0; i < 4; i++) {
    const p = getParts(candidate);
    const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, 0, 0);
    const diff = guess - asUtc;
    if (diff === 0) break;
    candidate += diff;
  }
  const check = getParts(candidate);
  if (
    check.year !== year ||
    check.month !== month ||
    check.day !== day ||
    check.hour !== hour ||
    check.minute !== minute
  ) {
    return null;
  }
  return candidate;
}

export function nextDailyRunMs(timeOfDay: string, timezone: string, afterMs: number): number {
  const parts = timeOfDay.split(":");
  const hour = Number(parts[0]);
  const minute = Number(parts[1]);
  if (
    !Number.isInteger(hour) ||
    !Number.isInteger(minute) ||
    hour < 0 ||
    hour > 23 ||
    minute < 0 ||
    minute > 59
  ) {
    throw new SystemOpsValidationError(`Invalid timeOfDay "${timeOfDay}"`);
  }
  const effectiveTz =
    timezone === "Local" ? Intl.DateTimeFormat().resolvedOptions().timeZone : timezone;
  const dateFmt = new Intl.DateTimeFormat("en-CA", {
    timeZone: effectiveTz,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  const [yStr, mStr, dStr] = dateFmt.format(new Date(afterMs)).split("-");
  const baseDate = Date.UTC(Number(yStr), Number(mStr) - 1, Number(dStr));

  for (let offsetDays = 0; offsetDays <= 7; offsetDays++) {
    const d = new Date(baseDate + offsetDays * 86_400_000);
    const candidate = resolveWallClockUtcMs(
      d.getUTCFullYear(),
      d.getUTCMonth() + 1,
      d.getUTCDate(),
      hour,
      minute,
      effectiveTz,
    );
    if (candidate !== null && candidate > afterMs) {
      return candidate;
    }
  }
  return afterMs + 86_400_000;
}

export class DailyCronScheduler {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private disposed = false;
  private generation = 0;

  constructor(private readonly now: () => number) {}

  configure(options: {
    enabled: boolean;
    timeOfDay: string;
    timezone: string;
    onTick: () => unknown | Promise<unknown>;
  }): void {
    this.clearTimer();
    this.generation += 1;
    if (this.disposed || !options.enabled) return;

    const gen = this.generation;
    const arm = (afterMs: number) => {
      if (this.disposed || this.generation !== gen) return;
      const targetMs = nextDailyRunMs(options.timeOfDay, options.timezone, afterMs);
      const waitMs = Math.min(Math.max(1, targetMs - this.now()), MAX_TIMER_DELAY_MS);
      this.timer = setTimeout(() => {
        this.timer = null;
        if (this.disposed || this.generation !== gen) return;
        const currentNow = this.now();
        if (currentNow < targetMs) {
          arm(currentNow);
          return;
        }
        void Promise.resolve(options.onTick()).catch(() => {});
        arm(Math.max(currentNow, targetMs));
      }, waitMs);
      this.timer.unref?.();
    };

    arm(this.now());
  }

  dispose(): void {
    this.disposed = true;
    this.generation += 1;
    this.clearTimer();
  }

  private clearTimer(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }
}
