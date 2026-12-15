import type { Agent, AgentProviderLimits, AgentProviderLimitWindow } from "@agentx/protocol";

export { inspectCodexSkills } from "./skills.ts";

function formatWindowLabel(mins: unknown, fallback: string): string {
  if (typeof mins !== "number" || !Number.isFinite(mins) || mins <= 0) return fallback;
  if (mins >= 1440 && mins % 1440 === 0) return `${mins / 1440}d`;
  if (mins >= 60 && mins % 60 === 0) return `${mins / 60}h`;
  return `${mins}m`;
}

function parseCodexWindow(raw: unknown, fallback: string): AgentProviderLimitWindow | null {
  if (typeof raw !== "object" || raw === null) return null;
  const rec = raw as Record<string, unknown>;
  const used =
    typeof rec.usedPercent === "number" ? Math.min(100, Math.max(0, rec.usedPercent)) : undefined;
  const resetAt = typeof rec.resetsAt === "number" ? rec.resetsAt : undefined;
  return {
    label: formatWindowLabel(rec.windowDurationMins, fallback),
    ...(used !== undefined ? { usedPercent: used, remainingPercent: Math.max(0, 100 - used) } : {}),
    ...(resetAt !== undefined ? { resetAt } : {}),
  };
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

    const accObj =
      typeof accountRes?.account === "object" && accountRes.account !== null
        ? (accountRes.account as Record<string, unknown>)
        : accountRes;
    const plan =
      typeof accObj?.planType === "string"
        ? accObj.planType
        : typeof accObj?.plan === "string"
          ? accObj.plan
          : undefined;
    const method =
      typeof accObj?.type === "string"
        ? accObj.type
        : typeof accObj?.authMode === "string"
          ? accObj.authMode
          : undefined;

    const rl =
      typeof limitsRes.rateLimits === "object" && limitsRes.rateLimits !== null
        ? (limitsRes.rateLimits as Record<string, unknown>)
        : limitsRes;

    const windows: AgentProviderLimitWindow[] = [];
    const primary = parseCodexWindow(rl.primary, "primary");
    if (primary) windows.push(primary);
    const secondary = parseCodexWindow(rl.secondary, "secondary");
    if (secondary) windows.push(secondary);

    const loggedIn = Boolean(accObj || windows.length > 0);
    return {
      agentId: agent.id,
      kind: "codex",
      available: windows.length > 0,
      ...(plan ? { plan } : {}),
      auth: {
        loggedIn,
        ...(method ? { method } : {}),
        provider: "openai",
        ...(plan ? { plan } : {}),
      },
      windows,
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
