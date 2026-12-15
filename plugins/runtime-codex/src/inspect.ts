import type { Agent, AgentProviderLimits, AgentProviderLimitWindow } from "@agentx/protocol";

export { inspectCodexSkills } from "./skills.ts";

function formatWindowLabel(mins: unknown, fallback: string): string {
  if (typeof mins !== "number" || !Number.isFinite(mins) || mins <= 0) return fallback;
  if (mins >= 1440 && mins % 1440 === 0) return `${mins / 1440}d`;
  if (mins >= 60 && mins % 60 === 0) return `${mins / 60}h`;
  return `${mins}m`;
}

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

function firstBool(
  maps: Array<Record<string, unknown> | undefined>,
  ...keys: string[]
): boolean | undefined {
  for (const m of maps) {
    if (!m) continue;
    for (const k of keys) {
      const v = m[k];
      if (typeof v === "boolean") return v;
    }
  }
  return undefined;
}

function firstNum(rec: Record<string, unknown>, ...keys: string[]): number | undefined {
  for (const k of keys) {
    const v = rec[k];
    if (typeof v === "number" && Number.isFinite(v)) return v;
  }
  return undefined;
}

function parseCodexWindow(raw: unknown, fallback: string): AgentProviderLimitWindow | null {
  const rec = asRecord(raw);
  if (!rec) return null;
  const rawUsed = firstNum(rec, "usedPercent", "used_percent");
  const used = rawUsed !== undefined ? Math.min(100, Math.max(0, rawUsed)) : undefined;
  const rawReset = firstNum(rec, "resetsAt", "resets_at");
  const resetAt =
    rawReset !== undefined
      ? rawReset < 1e12
        ? Math.round(rawReset * 1000)
        : Math.round(rawReset)
      : undefined;
  const mins = firstNum(
    rec,
    "windowDurationMins",
    "window_duration_mins",
    "windowMinutes",
    "window_minutes",
  );
  return {
    label: formatWindowLabel(mins, fallback),
    ...(used !== undefined ? { usedPercent: used, remainingPercent: Math.max(0, 100 - used) } : {}),
    ...(resetAt !== undefined ? { resetAt } : {}),
  };
}

function codexRateLimitMap(limitsRes: Record<string, unknown>): Record<string, unknown> {
  for (const key of ["rateLimitsByLimitId", "rate_limits_by_limit_id"]) {
    const byId = asRecord(limitsRes[key]);
    const codex = asRecord(byId?.codex);
    if (codex) return codex;
  }
  return asRecord(limitsRes.rateLimits) ?? asRecord(limitsRes.rate_limits) ?? limitsRes;
}

const MAX_CODEX_STDOUT_BYTES = 256 * 1024;

function combineInspectSignal(signal: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

async function readCodexRpcResponses(
  stream: ReadableStream<Uint8Array> | number | null | undefined,
  signal: AbortSignal,
  onDoneEarly: () => void,
): Promise<{
  accountRes?: Record<string, unknown>;
  limitsRes?: Record<string, unknown>;
}> {
  if (!stream || typeof stream === "number") return {};
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  let totalBytes = 0;
  let accountRes: Record<string, unknown> | undefined;
  let limitsRes: Record<string, unknown> | undefined;

  const onAbort = () => {
    void reader.cancel().catch(() => {});
  };
  if (signal.aborted) {
    onAbort();
    reader.releaseLock();
    return {};
  }
  signal.addEventListener("abort", onAbort, { once: true });

  const processLine = (rawLine: string) => {
    const trimmed = rawLine.trim();
    if (!trimmed) return;
    try {
      const parsed = JSON.parse(trimmed) as { id?: number; result?: Record<string, unknown> };
      if (parsed.id === 2 && parsed.result) accountRes = parsed.result;
      if (parsed.id === 3 && parsed.result) limitsRes = parsed.result;
    } catch {
      // ignore non-json lines
    }
  };

  try {
    while (!signal.aborted && totalBytes < MAX_CODEX_STDOUT_BYTES) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value) continue;
      totalBytes += value.byteLength;
      buf += decoder.decode(value, { stream: true });
      while (true) {
        const nl = buf.indexOf("\n");
        if (nl < 0) break;
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        processLine(line);
        if (accountRes && limitsRes) {
          onDoneEarly();
          void reader.cancel().catch(() => {});
          return { accountRes, limitsRes };
        }
      }
    }
    buf += decoder.decode();
    if (buf.trim()) processLine(buf);
  } catch {
    // ignore read errors on aborted subprocesses
  } finally {
    signal.removeEventListener("abort", onAbort);
    reader.releaseLock();
  }
  return { accountRes, limitsRes };
}

export async function inspectCodexLimits(
  command: string,
  agent: Agent,
  signal?: AbortSignal,
  timeoutMs = 3_500,
): Promise<AgentProviderLimits> {
  const fetchedAt = Date.now();
  const combined = combineInspectSignal(signal, timeoutMs);
  if (combined.aborted) {
    return {
      agentId: agent.id,
      kind: "codex",
      available: false,
      windows: [],
      error: "Codex limits probe timed out",
      fetchedAt,
    };
  }

  let proc: ReturnType<typeof Bun.spawn> | null = null;
  let onAbort: (() => void) | undefined;

  try {
    proc = Bun.spawn([command, "app-server", "--listen", "stdio://"], {
      env: { ...process.env, ...agent.env },
      stdin: "pipe",
      stdout: "pipe",
      stderr: "ignore",
    });

    const abortPromise = new Promise<void>((resolve) => {
      onAbort = () => {
        try {
          proc?.kill("SIGKILL");
        } catch {
          // ignore
        }
        resolve();
      };
    });
    if (onAbort) combined.addEventListener("abort", onAbort, { once: true });

    const stdin = proc.stdin;
    if (stdin && typeof stdin !== "number") {
      const msgs = [
        {
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: { clientInfo: { name: "agentx", title: "AgentX", version: "2.0.0" } },
        },
        { jsonrpc: "2.0", method: "initialized", params: {} },
        { jsonrpc: "2.0", id: 2, method: "account/read", params: {} },
        { jsonrpc: "2.0", id: 3, method: "account/rateLimits/read", params: {} },
      ];
      for (const m of msgs) {
        stdin.write(`${JSON.stringify(m)}\n`);
      }
      await stdin.flush();
      stdin.end();
    }

    const killImmediate = () => {
      try {
        proc?.kill("SIGKILL");
      } catch {
        // ignore
      }
    };

    const res = await Promise.race([
      readCodexRpcResponses(proc.stdout, combined, killImmediate),
      abortPromise.then(() => ({
        accountRes: undefined as Record<string, unknown> | undefined,
        limitsRes: undefined as Record<string, unknown> | undefined,
      })),
    ]);

    if (combined.aborted) {
      return {
        agentId: agent.id,
        kind: "codex",
        available: false,
        windows: [],
        error: "Codex limits probe timed out",
        fetchedAt,
      };
    }

    const { accountRes, limitsRes } = res;
    if (!limitsRes) {
      return {
        agentId: agent.id,
        kind: "codex",
        available: false,
        windows: [],
        error: "Codex did not return rateLimits",
        fetchedAt,
      };
    }

    const accObj = asRecord(accountRes?.account);
    const accMaps = [accObj, accountRes];
    const plan = firstStr(
      accMaps,
      "planType",
      "plan_type",
      "plan",
      "subscriptionType",
      "subscription_type",
    );
    const method = firstStr(
      accMaps,
      "authMode",
      "auth_mode",
      "method",
      "authMethod",
      "loginMethod",
      "type",
    );
    const rawProvider = firstStr(accMaps, "provider", "accountProvider", "authProvider");
    const provider = rawProvider ?? (method === "amazonBedrock" ? "amazon" : "openai");

    const rl = codexRateLimitMap(limitsRes);
    const windows: AgentProviderLimitWindow[] = [];
    const primary = parseCodexWindow(rl.primary, "primary");
    if (primary) windows.push(primary);
    const secondary = parseCodexWindow(rl.secondary, "secondary");
    if (secondary) windows.push(secondary);

    const explicitLoggedIn = firstBool(
      accMaps,
      "loggedIn",
      "logged_in",
      "authenticated",
      "isAuthenticated",
    );
    const requiresOpenaiAuth = firstBool(
      [accountRes],
      "requiresOpenaiAuth",
      "requires_openai_auth",
    );
    const loggedIn =
      explicitLoggedIn !== undefined
        ? explicitLoggedIn
        : accObj !== undefined
          ? true
          : requiresOpenaiAuth !== undefined
            ? !requiresOpenaiAuth
            : Boolean(method || plan || windows.length > 0);

    const reachedType = firstStr([rl], "rateLimitReachedType", "rate_limit_reached_type");
    const errorMsg = reachedType
      ? `Codex reports a rate limit is currently reached: ${reachedType}`
      : windows.length === 0
        ? "Codex did not return numeric rate limit windows."
        : undefined;

    return {
      agentId: agent.id,
      kind: "codex",
      available: windows.length > 0,
      ...(plan ? { plan } : {}),
      auth: {
        loggedIn,
        ...(method ? { method } : {}),
        provider,
        ...(plan ? { plan } : {}),
      },
      windows,
      ...(errorMsg ? { error: errorMsg } : {}),
      fetchedAt,
    };
  } catch (err) {
    return {
      agentId: agent.id,
      kind: "codex",
      available: false,
      windows: [],
      error: combined.aborted
        ? "Codex limits probe timed out"
        : err instanceof Error
          ? err.message
          : String(err),
      fetchedAt,
    };
  } finally {
    if (onAbort) combined.removeEventListener("abort", onAbort);
    try {
      proc?.kill("SIGKILL");
    } catch {
      // ignore kill error
    }
  }
}
