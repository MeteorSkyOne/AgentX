import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { AgentProviderLimitWindow } from "@agentx/protocol";

const CLAUDE_CREDENTIALS_SERVICE = "Claude Code-credentials";
const DEFAULT_CLAUDE_USAGE_API_URL = "https://api.anthropic.com/api/oauth/usage";
const CLAUDE_USAGE_API_BETA = "oauth-2025-04-20";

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

function parsePercent(v: unknown): number | undefined {
  if (typeof v === "number" && Number.isFinite(v)) return Math.min(100, Math.max(0, v));
  if (typeof v === "string" && v.trim()) {
    const n = Number(v.trim());
    if (Number.isFinite(n)) return Math.min(100, Math.max(0, n));
  }
  return undefined;
}

function normalizeEpochMs(raw: number): number {
  return raw < 1e12 ? Math.round(raw * 1000) : Math.round(raw);
}

function parseResetTimestamp(rec: Record<string, unknown>): number | undefined {
  for (const key of ["resets_at", "resetsAt"]) {
    const raw = rec[key];
    if (typeof raw === "number" && Number.isFinite(raw)) return normalizeEpochMs(raw);
    if (typeof raw === "string" && raw.trim()) {
      const asNum = Number(raw.trim());
      if (Number.isFinite(asNum)) return normalizeEpochMs(asNum);
      const parsed = Date.parse(raw.trim());
      if (Number.isFinite(parsed)) return parsed;
    }
  }
  return undefined;
}

function parseWindowFromMap(
  label: string,
  rec: Record<string, unknown>,
  usedKeys: string[],
): AgentProviderLimitWindow | null {
  let used: number | undefined;
  for (const k of usedKeys) {
    used = parsePercent(rec[k]);
    if (used !== undefined) break;
  }
  const resetAt = parseResetTimestamp(rec);
  if (used === undefined && resetAt === undefined) return null;
  return {
    label,
    ...(used !== undefined ? { usedPercent: used, remainingPercent: Math.max(0, 100 - used) } : {}),
    ...(resetAt !== undefined ? { resetAt } : {}),
  };
}

function scopedWindowBaseLabel(entry: Record<string, unknown>): string {
  const group = (firstStr([entry], "group", "kind") ?? "").toLowerCase();
  if (group.startsWith("weekly") || group.startsWith("seven_day")) return "7d";
  if (group.startsWith("session") || group.startsWith("five_hour")) return "5h";
  return "";
}

function extractScopedWindows(
  containers: Array<Record<string, unknown> | undefined>,
): AgentProviderLimitWindow[] {
  for (const container of containers) {
    if (!container || !Array.isArray(container.limits)) continue;
    const out: AgentProviderLimitWindow[] = [];
    const seen = new Set<string>();
    for (const raw of container.limits) {
      const entry = asRecord(raw);
      if (!entry) continue;
      const scope = asRecord(entry.scope);
      const model = asRecord(scope?.model);
      const modelName = firstStr([model], "display_name", "displayName", "name", "id");
      if (!modelName) continue;
      const baseLabel = scopedWindowBaseLabel(entry);
      if (!baseLabel) continue;
      const label = `${baseLabel} · ${modelName}`;
      if (seen.has(label)) continue;
      const win = parseWindowFromMap(label, entry, [
        "percent",
        "utilization",
        "used_percentage",
        "usedPercent",
        "used_percent",
      ]);
      if (!win) continue;
      seen.add(label);
      out.push(win);
    }
    if (out.length > 0) return out;
  }
  return [];
}

export function extractClaudeWindowsFromContainer(
  container: Record<string, unknown>,
  rootPayload: Record<string, unknown>,
  usedKeys: string[],
): AgentProviderLimitWindow[] {
  const specs: Array<{ keys: string[]; label: string }> = [
    { keys: ["five_hour", "fiveHour"], label: "5h" },
    { keys: ["seven_day", "sevenDay"], label: "7d" },
  ];
  const windows: AgentProviderLimitWindow[] = [];
  for (const spec of specs) {
    for (const k of spec.keys) {
      const rec = asRecord(container[k]);
      if (!rec) continue;
      const win = parseWindowFromMap(spec.label, rec, usedKeys);
      if (win) {
        windows.push(win);
        break;
      }
    }
  }
  return [...windows, ...extractScopedWindows([container, rootPayload])];
}

export function extractClaudeStatusWindows(
  payload: Record<string, unknown>,
): AgentProviderLimitWindow[] {
  const rawLimits = asRecord(payload.rate_limits) ?? asRecord(payload.rateLimits);
  if (!rawLimits) return [];
  const windows = extractClaudeWindowsFromContainer(rawLimits, payload, [
    "used_percentage",
    "usedPercent",
    "used_percent",
    "utilization",
  ]);
  return windows;
}

export function extractClaudeUsageApiWindows(
  payload: Record<string, unknown>,
): AgentProviderLimitWindow[] {
  const container = asRecord(payload.usage) ?? payload;
  return extractClaudeWindowsFromContainer(container, payload, [
    "utilization",
    "used_percentage",
    "usedPercent",
    "used_percent",
  ]);
}

function claudeConfigDir(env: Record<string, string>): string {
  const explicit = env.CLAUDE_CONFIG_DIR?.trim() || process.env.CLAUDE_CONFIG_DIR?.trim();
  if (explicit) return resolve(explicit);
  const home = env.HOME?.trim() || process.env.HOME?.trim() || homedir();
  return join(home, ".claude");
}

function parseClaudeAccessToken(raw: string): string {
  try {
    const parsed = JSON.parse(raw) as {
      claudeAiOauth?: { accessToken?: string; access_token?: string };
    };
    const tok = parsed.claudeAiOauth?.accessToken ?? parsed.claudeAiOauth?.access_token ?? "";
    return typeof tok === "string" ? tok.trim() : "";
  } catch {
    return "";
  }
}

async function runSecurityCommand(
  args: string[],
  env: Record<string, string>,
  signal: AbortSignal,
): Promise<string> {
  if (signal.aborted) return "";
  let proc: ReturnType<typeof Bun.spawn> | null = null;
  const onAbort = () => {
    try {
      proc?.kill("SIGKILL");
    } catch {
      // ignore
    }
  };
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    proc = Bun.spawn(["security", ...args], {
      env: { ...process.env, ...env },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
    });
    const stdout = proc.stdout;
    if (!stdout || typeof stdout === "number") return "";
    const [text, code] = await Promise.all([new Response(stdout).text(), proc.exited]);
    return code === 0 ? text : "";
  } catch {
    return "";
  } finally {
    signal.removeEventListener("abort", onAbort);
    onAbort();
  }
}

async function readClaudeUsageAccessTokens(
  env: Record<string, string>,
  signal: AbortSignal,
): Promise<string[]> {
  const tokens: string[] = [];
  const seen = new Set<string>();
  const addToken = (tok: string) => {
    const trimmed = tok.trim();
    if (!trimmed || seen.has(trimmed)) return;
    seen.add(trimmed);
    tokens.push(trimmed);
  };

  if (process.platform === "darwin") {
    const primary = await runSecurityCommand(
      ["find-generic-password", "-s", CLAUDE_CREDENTIALS_SERVICE, "-w"],
      env,
      signal,
    );
    addToken(parseClaudeAccessToken(primary));

    const dump = await runSecurityCommand(["dump-keychain"], env, signal);
    const marker = '"svce"<blob>="';
    const extraServices = new Set<string>();
    for (const line of dump.split("\n")) {
      const idx = line.indexOf(marker);
      if (idx < 0) continue;
      let svc = line.slice(idx + marker.length);
      const quoteIdx = svc.indexOf('"');
      if (quoteIdx >= 0) svc = svc.slice(0, quoteIdx);
      if (svc !== CLAUDE_CREDENTIALS_SERVICE && svc.startsWith(CLAUDE_CREDENTIALS_SERVICE)) {
        extraServices.add(svc);
      }
    }
    for (const svc of extraServices) {
      const raw = await runSecurityCommand(["find-generic-password", "-s", svc, "-w"], env, signal);
      addToken(parseClaudeAccessToken(raw));
    }
  }

  const credPath = join(claudeConfigDir(env), ".credentials.json");
  if (existsSync(credPath)) {
    try {
      addToken(parseClaudeAccessToken(readFileSync(credPath, "utf8")));
    } catch {
      // ignore unreadable credentials file
    }
  }

  return tokens;
}

export type ClaudeOAuthFetchResult =
  | { ok: true; windows: AgentProviderLimitWindow[] }
  | { ok: false; error: string };

export async function fetchClaudeLimitsViaOAuth(
  env: Record<string, string>,
  signal: AbortSignal,
): Promise<ClaudeOAuthFetchResult> {
  const tokens = await readClaudeUsageAccessTokens(env, signal);
  if (tokens.length === 0) {
    return {
      ok: false,
      error: "Claude Code OAuth credentials were not found; numeric usage limits are unavailable.",
    };
  }

  const usageUrl =
    env.CLAUDE_USAGE_API_URL?.trim() ||
    process.env.CLAUDE_USAGE_API_URL?.trim() ||
    DEFAULT_CLAUDE_USAGE_API_URL;

  let unauthorized = false;
  for (const token of tokens) {
    try {
      const resp = await fetch(usageUrl, {
        method: "GET",
        headers: {
          Authorization: `Bearer ${token}`,
          "anthropic-beta": CLAUDE_USAGE_API_BETA,
        },
        signal,
      });
      if (resp.status === 429) {
        return {
          ok: false,
          error:
            "Claude usage API is rate-limited; numeric usage limits are temporarily unavailable.",
        };
      }
      if (resp.status === 401 || resp.status === 403) {
        unauthorized = true;
        continue;
      }
      if (!resp.ok) {
        return { ok: false, error: `Claude usage API returned HTTP ${resp.status}` };
      }
      const payload = (await resp.json()) as Record<string, unknown>;
      const windows = extractClaudeUsageApiWindows(payload);
      if (windows.length === 0) {
        return {
          ok: false,
          error: "Claude usage API did not return numeric usage limit windows.",
        };
      }
      return { ok: true, windows };
    } catch (err) {
      if (signal.aborted) {
        return { ok: false, error: "Claude limits probe timed out" };
      }
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  return {
    ok: false,
    error: unauthorized
      ? "Claude usage API rejected the local OAuth token; numeric usage limits are unavailable."
      : "Claude Code OAuth credentials were not found; numeric usage limits are unavailable.",
  };
}
