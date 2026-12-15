import { describe, expect, test } from "bun:test";
import {
  nextCronRunMs,
  normalizeTimezone,
  parseCronExpression,
  renderPostTitle,
  resolveWallClockToFirstUtcMs,
} from "../src/server/cron.ts";

describe("@agentx/plugin-scheduled-tasks Cron + Timezone + DST (TDD)", () => {
  test("parses standard 5-field expressions, descriptors, names, steps, and rejects malformed schedules", () => {
    const daily = parseCronExpression("@daily");
    expect(daily.minutes[0]).toBe(true);
    expect(daily.minutes[1]).toBe(false);
    expect(daily.hours[0]).toBe(true);
    expect(daily.domWildcard).toBe(true);
    expect(daily.dowWildcard).toBe(true);

    const sun7 = parseCronExpression("15 9 * JAN-MAR 7");
    expect(sun7.minutes[15]).toBe(true);
    expect(sun7.hours[9]).toBe(true);
    expect(sun7.months[1]).toBe(true);
    expect(sun7.months[3]).toBe(true);
    expect(sun7.months[4]).toBe(false);
    expect(sun7.daysOfWeek[0]).toBe(true);

    // Invalid cron schedules
    expect(() => parseCronExpression("")).toThrow();
    expect(() => parseCronExpression("* * * *")).toThrow();
    expect(() => parseCronExpression("* * * * * *")).toThrow();
    expect(() => parseCronExpression("60 * * * *")).toThrow();
    expect(() => parseCronExpression("*/0 * * * *")).toThrow();
    expect(() => parseCronExpression("10-5 * * * *")).toThrow();
    expect(() => parseCronExpression("0 0 31 2 *")).not.toThrow(); // syntactically valid, rejected by nextCronRunMs
    expect(() => nextCronRunMs("0 0 31 2 *", "UTC", Date.UTC(2026, 0, 1))).toThrow(
      /no upcoming run/i,
    );

    // Invalid timezone
    expect(() => normalizeTimezone("Mars/Olympus")).toThrow(/Invalid IANA timezone/);
    expect(normalizeTimezone("")).toBe("UTC");
  });

  test("handles DOM + DOW OR semantics and leap-year Feb 29", () => {
    // 2026-06-15 is Monday (DOW=1). Schedule: 1st of month OR Monday -> matches June 15!
    const nextOr = nextCronRunMs("0 10 1 * MON", "UTC", Date.UTC(2026, 5, 14, 12, 0, 0));
    expect(new Date(nextOr).toISOString()).toBe("2026-06-15T10:00:00.000Z");

    // Leap year Feb 29: from 2026-01-01 -> 2028-02-29T00:00:00Z
    const nextLeap = nextCronRunMs("0 0 29 2 *", "UTC", Date.UTC(2026, 0, 1, 0, 0, 0));
    expect(new Date(nextLeap).toISOString()).toBe("2028-02-29T00:00:00.000Z");
  });

  test("matches v1 robfig/cron/v3 wildcard semantics for */1 without falsely enabling DOM/DOW OR", () => {
    // 2026-05-04 00:00 UTC is Monday.
    const base = Date.UTC(2026, 4, 4, 0, 0, 0);

    // `*` and `*/1` MUST both treat DOM as wildcard (AND with MON -> next Monday 2026-05-11)
    expect(new Date(nextCronRunMs("0 0 * * MON", "UTC", base)).toISOString()).toBe(
      "2026-05-11T00:00:00.000Z",
    );
    expect(new Date(nextCronRunMs("0 0 */1 * MON", "UTC", base)).toISOString()).toBe(
      "2026-05-11T00:00:00.000Z",
    );
    expect(parseCronExpression("0 0 */1 * MON").domWildcard).toBe(true);

    // `*/1` on DOW with impossible DOM (Feb 31) MUST reject just like `*`
    expect(() => nextCronRunMs("0 0 31 2 *", "UTC", base)).toThrow(/no upcoming run/i);
    expect(() => nextCronRunMs("0 0 31 2 */1", "UTC", base)).toThrow(/no upcoming run/i);
    expect(parseCronExpression("0 0 31 2 */1").dowWildcard).toBe(true);

    // Non-1 step like `*/2` is restricted (NOT wildcard), so DOM || DOW OR applies (next odd day May 5)
    expect(parseCronExpression("0 0 */2 * MON").domWildcard).toBe(false);
    expect(new Date(nextCronRunMs("0 0 */2 * MON", "UTC", base)).toISOString()).toBe(
      "2026-05-05T00:00:00.000Z",
    );

    // Explicit numeric range `1-31` is restricted (NOT wildcard)
    expect(parseCronExpression("0 0 1-31 * MON").domWildcard).toBe(false);
  });

  test("handles America/New_York DST spring-forward gap without firing nonexistent local times", () => {
    // 2026-03-08 in America/New_York: 01:59 EST (06:59Z) -> 03:00 EDT (07:00Z). 02:30 does not exist!
    expect(resolveWallClockToFirstUtcMs(2026, 3, 8, 2, 30, "America/New_York")).toBeNull();

    // Daily 02:30 NY starting at 01:00 EST (06:00Z) on spring-forward day MUST skip 2026-03-08 and hit 2026-03-09 02:30 EDT (06:30Z)
    const nextGap = nextCronRunMs("30 2 * * *", "America/New_York", Date.UTC(2026, 2, 8, 6, 0, 0));
    expect(new Date(nextGap).toISOString()).toBe("2026-03-09T06:30:00.000Z");

    // Daily 03:00 NY starting at 01:30 EST (06:30Z) fires 30 real minutes later at 07:00Z (03:00 EDT)
    const nextAfterGap = nextCronRunMs(
      "0 3 * * *",
      "America/New_York",
      Date.UTC(2026, 2, 8, 6, 30, 0),
    );
    expect(new Date(nextAfterGap).toISOString()).toBe("2026-03-08T07:00:00.000Z");
  });

  test("handles America/New_York DST fall-back overlap without double-firing repeated local hours", () => {
    // 2026-11-01 in America/New_York: 01:30 happens at BOTH 05:30Z (EDT) and 06:30Z (EST).
    // First occurrence MUST resolve to 05:30Z.
    const firstUtc = resolveWallClockToFirstUtcMs(2026, 11, 1, 1, 30, "America/New_York");
    expect(firstUtc).toBe(Date.UTC(2026, 10, 1, 5, 30, 0));

    // From 00:00 EDT (04:00Z): fires at first occurrence 05:30Z (01:30 EDT)
    const run1 = nextCronRunMs("30 1 * * *", "America/New_York", Date.UTC(2026, 10, 1, 4, 0, 0));
    expect(new Date(run1).toISOString()).toBe("2026-11-01T05:30:00.000Z");

    // Immediately after run1 (05:30Z): MUST NOT double-fire at 06:30Z (01:30 EST); next is 2026-11-02 01:30 EST (06:30Z)!
    const run2 = nextCronRunMs("30 1 * * *", "America/New_York", run1);
    expect(new Date(run2).toISOString()).toBe("2026-11-02T06:30:00.000Z");

    // Even if queried mid-overlap at 06:15Z (01:15 EST), 01:30 already ran at 05:30Z -> next is 2026-11-02T06:30:00Z!
    const runMidOverlap = nextCronRunMs(
      "30 1 * * *",
      "America/New_York",
      Date.UTC(2026, 10, 1, 6, 15, 0),
    );
    expect(new Date(runMidOverlap).toISOString()).toBe("2026-11-02T06:30:00.000Z");

    // Meanwhile 02:00 NY queried at 06:15Z (01:15 EST) fires 45 minutes later at 07:00Z (02:00 EST)
    const run2am = nextCronRunMs("0 2 * * *", "America/New_York", Date.UTC(2026, 10, 1, 6, 15, 0));
    expect(new Date(run2am).toISOString()).toBe("2026-11-01T07:00:00.000Z");
  });

  test("handles non-integer UTC offsets (Asia/Kolkata +5:30, Australia/Lord_Howe 30m DST) and post title templates", () => {
    // 09:15 IST (UTC+5:30) = 03:45Z
    const istNext = nextCronRunMs("15 9 * * *", "Asia/Kolkata", Date.UTC(2026, 5, 15, 3, 0, 0));
    expect(new Date(istNext).toISOString()).toBe("2026-06-15T03:45:00.000Z");

    // Australia/Lord_Howe springs forward 30 min on 2026-10-04 (02:00 +10:30 -> 02:30 +11:00)
    expect(resolveWallClockToFirstUtcMs(2026, 10, 4, 2, 15, "Australia/Lord_Howe")).toBeNull();
    const lhNext = nextCronRunMs(
      "15 2 * * *",
      "Australia/Lord_Howe",
      Date.UTC(2026, 9, 3, 15, 0, 0), // 2026-10-04 01:30 +10:30
    );
    // Skips 2026-10-04 02:15 (gap) -> 2026-10-05 02:15 +11:00 = 2026-10-04T15:15:00Z
    expect(new Date(lhNext).toISOString()).toBe("2026-10-04T15:15:00.000Z");

    const title = renderPostTitle(
      // biome-ignore lint/suspicious/noTemplateCurlyInString: literal placeholder template under test
      "${task} [${date} ${time}]",
      "Daily Digest",
      "Asia/Shanghai",
      Date.UTC(2026, 5, 15, 1, 5, 0), // 09:05 CST
    );
    expect(title).toBe("Daily Digest [2026-06-15 09:05]");
  });

  test("D-38: supports @every <duration> (ms/s/m/h and compound) and rejects invalid intervals", () => {
    const base = 1_700_000_000_000;
    expect(parseCronExpression("@every 5m").everyMs).toBe(300_000);
    expect(parseCronExpression("@every 1h30m").everyMs).toBe(5_400_000);
    expect(parseCronExpression("@every 250ms").everyMs).toBe(250);
    expect(nextCronRunMs("@every 30s", "UTC", base)).toBe(base + 30_000);
    expect(nextCronRunMs("@every 2h", "America/New_York", base)).toBe(base + 7_200_000);

    for (const bad of ["@every", "@every 0s", "@every -5m", "@every 5d", "@every abc"]) {
      expect(() => parseCronExpression(bad)).toThrow();
    }
  });
});
