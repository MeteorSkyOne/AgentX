import type { AgentProviderAuth, AgentProviderLimitWindow } from "@agentx/protocol";

function asRecord(v: unknown): Record<string, unknown> | undefined {
  return typeof v === "object" && v !== null && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : undefined;
}

function firstStr(
  maps: Array<Record<string, unknown> | undefined>,
  ...keys: string[]
): string | undefined {
  for (const m of maps) {
    if (!m) continue;
    for (const k of keys) {
      const v = m[k];
      if (typeof v === "string" && v.trim()) return v.trim();
    }
  }
  return undefined;
}

function firstNum(rec: Record<string, unknown>, ...keys: string[]): number | undefined {
  for (const k of keys) {
    const v = rec[k];
    if (typeof v === "number" && Number.isFinite(v)) return v;
    if (typeof v === "string" && v.trim()) {
      const parsed = Number(v.trim());
      if (Number.isFinite(parsed)) return parsed;
    }
  }
  return undefined;
}

function firstBool(
  maps: Array<Record<string, unknown> | undefined>,
  ...keys: string[]
): boolean | undefined {
  for (const m of maps) {
    if (!m) continue;
    for (const k of keys) {
      const v = m[k];
      if (typeof v === "boolean") return v;
      if (typeof v === "string") {
        const lower = v.trim().toLowerCase();
        if (lower === "true") return true;
        if (lower === "false") return false;
      }
    }
  }
  return undefined;
}

function roundAndClampPercent(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(100, Math.max(0, Math.round(value * 10) / 10));
}

function parseAgyDurationMinutesString(raw: string): number {
  const s = raw.trim().toLowerCase();
  if (!s) return 0;
  if (s === "5h" || s === "five_hour" || s === "five-hour" || s === "session") return 300;
  if (s === "weekly" || s === "week" || s === "7d" || s === "seven_day" || s === "seven-day") {
    return 10_080;
  }
  if (s === "daily" || s === "day" || s === "1d" || s === "24h") return 1440;

  if (s.endsWith("m")) {
    const n = Number.parseInt(s.slice(0, -1), 10);
    if (Number.isFinite(n) && n > 0) return n;
  } else if (s.endsWith("h")) {
    const n = Number.parseInt(s.slice(0, -1), 10);
    if (Number.isFinite(n) && n > 0) return n * 60;
  } else if (s.endsWith("d")) {
    const n = Number.parseInt(s.slice(0, -1), 10);
    if (Number.isFinite(n) && n > 0) return n * 24 * 60;
  }

  if (s.includes("5h") || s.includes("five hour") || s.includes("5-hour") || s.includes("5 hour")) {
    return 300;
  }
  if (s.includes("weekly") || s.includes("7d") || s.includes("seven day") || s.includes("7-day")) {
    return 10_080;
  }
  if (s.includes("daily") || s.includes("24h") || s.includes("24-hour")) return 1440;
  return 0;
}

function formatWindowMinutesLabel(mins: number, fallback: string): string {
  if (mins <= 0) return fallback;
  if (mins === 300) return "5h";
  if (mins === 10_080) return "7d";
  if (mins >= 1440 && mins % 1440 === 0) return `${mins / 1440}d`;
  if (mins >= 60 && mins % 60 === 0) return `${mins / 60}h`;
  return `${mins}m`;
}

function parseAgyTSVRemaining(response: string): Map<string, number> {
  const out = new Map<string, number>();
  if (!response.trim()) return out;
  for (const line of response.split("\n")) {
    const cols = line.trim().split("\t");
    if (cols.length < 3) continue;
    const group = (cols[0] ?? "").trim().toLowerCase();
    const name = (cols[1] ?? "").trim().toLowerCase();
    const pctText = (cols[2] ?? "").trim().replace(/%$/, "").trim();
    const pct = Number.parseFloat(pctText);
    if (!Number.isFinite(pct)) continue;
    out.set(`${group}\0${name}`, pct);
  }
  return out;
}

function parseResetTimestamp(bucket: Record<string, unknown>, nowMs: number): number | undefined {
  for (const key of ["reset_time", "resetTime", "resets_at", "resetsAt"]) {
    const raw = bucket[key];
    if (typeof raw === "number" && Number.isFinite(raw)) {
      return raw < 1e12 ? Math.round(raw * 1000) : Math.round(raw);
    }
    if (typeof raw === "string" && raw.trim()) {
      const asNum = Number(raw.trim());
      if (Number.isFinite(asNum)) {
        return asNum < 1e12 ? Math.round(asNum * 1000) : Math.round(asNum);
      }
      const parsed = Date.parse(raw.trim());
      if (Number.isFinite(parsed)) return parsed;
    }
  }
  const sec = firstNum(bucket, "reset_in_seconds", "resetInSeconds");
  if (sec !== undefined && sec >= 0) {
    return Math.round(nowMs + sec * 1000);
  }
  return undefined;
}

function parseAgyBucket(
  bucket: Record<string, unknown>,
  groupName: string,
  tsvRemaining: Map<string, number>,
  nowMs: number,
): { window: AgentProviderLimitWindow; mins: number; idSlug: string } | null {
  if (firstBool([bucket], "disabled") === true) return null;

  const bucketId = firstStr([bucket], "id", "bucket_id", "bucketId") ?? "";
  const bucketName = firstStr([bucket], "name", "display_name", "displayName") ?? "";
  const idSlug = bucketId
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");

  let mins =
    firstNum(
      bucket,
      "windowDurationMins",
      "window_duration_mins",
      "windowMinutes",
      "window_minutes",
      "minutes_per_bucket",
    ) ?? 0;
  if (mins <= 0) {
    for (const candidate of [
      firstStr([bucket], "window", "refresh_window_label", "refreshWindowLabel") ?? "",
      bucketId,
      bucketName,
    ]) {
      const m = parseAgyDurationMinutesString(candidate);
      if (m > 0) {
        mins = m;
        break;
      }
    }
  }

  let used: number | undefined;
  const remFrac = firstNum(bucket, "remaining_fraction", "remainingFraction");
  if (remFrac !== undefined) {
    used = roundAndClampPercent((1 - remFrac) * 100);
  } else {
    const rawUsed = firstNum(
      bucket,
      "used_percentage",
      "usedPercent",
      "used_percent",
      "utilization",
      "percent",
    );
    if (rawUsed !== undefined) {
      used = roundAndClampPercent(rawUsed);
    } else {
      const remPct = firstNum(
        bucket,
        "remaining_percentage",
        "remainingPercent",
        "remaining_percent",
      );
      if (remPct !== undefined) {
        used = roundAndClampPercent(100 - remPct);
      } else {
        const tsvPct = tsvRemaining.get(`${groupName.toLowerCase()}\0${bucketName.toLowerCase()}`);
        if (tsvPct !== undefined) {
          used = roundAndClampPercent(100 - tsvPct);
        }
      }
    }
  }

  const resetAt = parseResetTimestamp(bucket, nowMs);
  if (used === undefined && resetAt === undefined) return null;

  const baseLabel =
    mins > 0
      ? formatWindowMinutesLabel(mins, bucketName || "quota")
      : bucketName || bucketId || "quota";
  const label = groupName ? `${baseLabel} · ${groupName}` : baseLabel;

  return {
    mins,
    idSlug,
    window: {
      label,
      ...(used !== undefined
        ? { usedPercent: used, remainingPercent: roundAndClampPercent(100 - used) }
        : {}),
      ...(resetAt !== undefined ? { resetAt } : {}),
    },
  };
}

export function isAgyAuthRequiredText(text: string): boolean {
  const lower = text.trim().toLowerCase();
  if (!lower) return false;
  return (
    lower.includes("authentication required") ||
    lower.includes("please visit the url to log in") ||
    lower.includes("you are not logged into antigravity") ||
    lower.includes("not logged in") ||
    lower.includes("authentication failed") ||
    lower.includes("authentication interrupted") ||
    lower.includes("unauthenticated")
  );
}

export function parseAgyAuth(
  payload: Record<string, unknown>,
  env: Record<string, string>,
): AgentProviderAuth {
  const authObj = asRecord(payload.auth);
  const cmdData = asRecord(asRecord(payload.command)?.data);
  const dataObj = asRecord(payload.data);
  const maps = [authObj, cmdData, dataObj, payload];

  let method = firstStr(
    maps,
    "method",
    "authMethod",
    "auth_method",
    "authMode",
    "auth_mode",
    "loginMethod",
    "login_method",
  );
  if (!method && env.AGY_ADC_AUTH?.trim().toLowerCase() === "true") {
    method = "adc";
  }
  const provider = firstStr(maps, "provider", "authProvider", "auth_provider");
  const plan = firstStr(
    maps,
    "tierDisplayName",
    "tier_display_name",
    "userTier",
    "user_tier",
    "planType",
    "plan_type",
    "plan",
    "subscriptionType",
    "subscription_type",
    "tier",
  );
  const explicitLoggedIn = firstBool(
    maps,
    "loggedIn",
    "logged_in",
    "authenticated",
    "isAuthenticated",
    "is_authenticated",
  );

  return {
    loggedIn: explicitLoggedIn ?? true,
    ...(method ? { method } : {}),
    ...(provider ? { provider } : {}),
    ...(plan ? { plan } : {}),
  };
}

export function parseAgyUsageWindows(
  payload: Record<string, unknown>,
  nowMs = Date.now(),
): AgentProviderLimitWindow[] {
  const cmdData = asRecord(asRecord(payload.command)?.data);
  const container =
    cmdData ??
    asRecord(payload.data) ??
    asRecord(payload.quota_summary) ??
    asRecord(payload.quotaSummary) ??
    payload;

  const tsvRemaining = parseAgyTSVRemaining(
    typeof payload.response === "string" ? payload.response : "",
  );

  if (Array.isArray(container.groups) && container.groups.length > 0) {
    const out: AgentProviderLimitWindow[] = [];
    const seenLabels = new Set<string>();
    for (const rawGroup of container.groups) {
      const group = asRecord(rawGroup);
      if (!group) continue;
      const groupName = firstStr([group], "name", "display_name", "displayName") ?? "";
      const rawBuckets = Array.isArray(group.buckets) ? group.buckets : [];
      const parsed: Array<{ window: AgentProviderLimitWindow; mins: number; idSlug: string }> = [];
      for (const rawBucket of rawBuckets) {
        const b = asRecord(rawBucket);
        if (!b) continue;
        const item = parseAgyBucket(b, groupName, tsvRemaining, nowMs);
        if (item) parsed.push(item);
      }
      parsed.sort((a, b) => {
        if (a.mins > 0 && b.mins > 0 && a.mins !== b.mins) return a.mins - b.mins;
        if (a.mins > 0 && b.mins <= 0) return -1;
        if (b.mins > 0 && a.mins <= 0) return 1;
        return 0;
      });
      for (const item of parsed) {
        const w = { ...item.window };
        if (seenLabels.has(w.label) && item.idSlug) {
          w.label = `${w.label} (${item.idSlug})`;
        }
        if (seenLabels.has(w.label)) continue;
        seenLabels.add(w.label);
        out.push(w);
      }
    }
    if (out.length > 0) return out;
  }

  if (Array.isArray(container.buckets) && container.buckets.length > 0) {
    const parsed: Array<{ window: AgentProviderLimitWindow; mins: number; idSlug: string }> = [];
    for (const rawBucket of container.buckets) {
      const b = asRecord(rawBucket);
      if (!b) continue;
      const item = parseAgyBucket(b, "", tsvRemaining, nowMs);
      if (item) parsed.push(item);
    }
    parsed.sort((a, b) => {
      if (a.mins > 0 && b.mins > 0 && a.mins !== b.mins) return a.mins - b.mins;
      if (a.mins > 0 && b.mins <= 0) return -1;
      if (b.mins > 0 && a.mins <= 0) return 1;
      return 0;
    });
    if (parsed.length > 0) return parsed.map((p) => p.window);
  }

  if (Array.isArray(payload.windows)) {
    const windows: AgentProviderLimitWindow[] = [];
    for (const item of payload.windows) {
      const rec = asRecord(item);
      if (!rec) continue;
      const label = typeof rec.label === "string" ? rec.label : "quota";
      const used =
        typeof rec.usedPercent === "number"
          ? Math.min(100, Math.max(0, rec.usedPercent))
          : undefined;
      const remaining =
        typeof rec.remainingPercent === "number"
          ? Math.min(100, Math.max(0, rec.remainingPercent))
          : used !== undefined
            ? Math.max(0, 100 - used)
            : undefined;
      windows.push({
        label,
        ...(used !== undefined ? { usedPercent: used } : {}),
        ...(remaining !== undefined ? { remainingPercent: remaining } : {}),
        ...(typeof rec.resetAt === "number" ? { resetAt: rec.resetAt } : {}),
        ...(typeof rec.detail === "string" ? { detail: rec.detail } : {}),
      });
    }
    return windows;
  }

  return [];
}
