import type { Agent, AgentProviderLimits } from "@agentx/protocol";
import { extractClaudeStatusWindows, fetchClaudeLimitsViaOAuth } from "./inspect-oauth.ts";

export { inspectClaudeSkills } from "./inspect-skills.ts";

const MAX_PROBE_STDOUT_BYTES = 256 * 1024;

function combineInspectSignal(signal: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

async function readBoundedStdout(
  stream: ReadableStream<Uint8Array> | number | null | undefined,
  signal: AbortSignal,
): Promise<string> {
  if (!stream || typeof stream === "number") return "";
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let out = "";
  const onAbort = () => {
    void reader.cancel().catch(() => {});
  };
  if (signal.aborted) {
    onAbort();
    reader.releaseLock();
    return "";
  }
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    while (out.length < MAX_PROBE_STDOUT_BYTES && !signal.aborted) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value) out += decoder.decode(value, { stream: true });
    }
    out += decoder.decode();
  } catch {
    // ignore read errors on aborted subprocesses
  } finally {
    signal.removeEventListener("abort", onAbort);
    reader.releaseLock();
  }
  return out.slice(0, MAX_PROBE_STDOUT_BYTES);
}

function parseAuthStatusPayload(payload: Record<string, unknown>): {
  loggedIn: boolean;
  plan?: string;
  method?: string;
  provider?: string;
} {
  const plan =
    typeof payload.subscriptionType === "string"
      ? payload.subscriptionType
      : typeof payload.subscription_type === "string"
        ? payload.subscription_type
        : typeof payload.planType === "string"
          ? payload.planType
          : typeof payload.plan_type === "string"
            ? payload.plan_type
            : typeof payload.plan === "string"
              ? payload.plan
              : undefined;
  const method =
    typeof payload.authMethod === "string"
      ? payload.authMethod
      : typeof payload.auth_method === "string"
        ? payload.auth_method
        : typeof payload.method === "string"
          ? payload.method
          : undefined;
  const provider =
    typeof payload.apiProvider === "string"
      ? payload.apiProvider
      : typeof payload.provider === "string"
        ? payload.provider
        : undefined;

  const explicitLoggedIn =
    typeof payload.loggedIn === "boolean"
      ? payload.loggedIn
      : typeof payload.logged_in === "boolean"
        ? payload.logged_in
        : typeof payload.authenticated === "boolean"
          ? payload.authenticated
          : typeof payload.isAuthenticated === "boolean"
            ? payload.isAuthenticated
            : undefined;
  if (explicitLoggedIn !== undefined) {
    return { loggedIn: explicitLoggedIn, plan, method, provider };
  }
  const status = String(payload.status ?? payload.state ?? "")
    .trim()
    .toLowerCase();
  if (["logged_in", "authenticated", "valid", "ok", "active"].includes(status)) {
    return { loggedIn: true, plan, method, provider };
  }
  if (["logged_out", "unauthenticated", "invalid", "missing"].includes(status)) {
    return { loggedIn: false, plan, method, provider };
  }
  return { loggedIn: Boolean(method || provider || plan), plan, method, provider };
}

export async function inspectClaudeLimits(
  command: string,
  agent: Agent,
  signal?: AbortSignal,
  timeoutMs = 3_000,
): Promise<AgentProviderLimits> {
  const fetchedAt = Date.now();
  const combined = combineInspectSignal(signal, timeoutMs);
  if (combined.aborted) {
    return {
      agentId: agent.id,
      kind: "claude",
      available: false,
      windows: [],
      error: "Claude limits probe timed out",
      fetchedAt,
    };
  }

  let proc: ReturnType<typeof Bun.spawn> | null = null;
  let onAbort: (() => void) | undefined;

  try {
    proc = Bun.spawn([command, "auth", "status", "--json"], {
      env: { ...process.env, ...agent.env },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
    });

    const abortPromise = new Promise<number>((resolve) => {
      onAbort = () => {
        try {
          proc?.kill("SIGKILL");
        } catch {
          // ignore
        }
        resolve(-1);
      };
    });
    if (onAbort) combined.addEventListener("abort", onAbort, { once: true });

    const [stdout, exitCode] = await Promise.race([
      Promise.all([readBoundedStdout(proc.stdout, combined), proc.exited]),
      abortPromise.then((code) => ["", code] as const),
    ]);

    if (combined.aborted) {
      return {
        agentId: agent.id,
        kind: "claude",
        available: false,
        windows: [],
        error: "Claude limits probe timed out",
        fetchedAt,
      };
    }

    if (exitCode !== 0 && !stdout.trim()) {
      return {
        agentId: agent.id,
        kind: "claude",
        available: false,
        windows: [],
        error: `claude auth status exited with code ${exitCode}`,
        fetchedAt,
      };
    }

    const payload = JSON.parse(stdout) as Record<string, unknown>;
    const { loggedIn, plan, method, provider } = parseAuthStatusPayload(payload);
    const auth = {
      loggedIn,
      ...(method ? { method } : {}),
      ...(provider ? { provider } : {}),
      ...(plan ? { plan } : {}),
    };

    const statusWindows = extractClaudeStatusWindows(payload);
    if (statusWindows.length > 0) {
      return {
        agentId: agent.id,
        kind: "claude",
        available: loggedIn,
        ...(plan ? { plan } : {}),
        auth,
        windows: statusWindows,
        fetchedAt,
      };
    }

    if (!loggedIn) {
      return {
        agentId: agent.id,
        kind: "claude",
        available: false,
        ...(plan ? { plan } : {}),
        auth,
        windows: [],
        error: "Claude Code is not logged in; numeric usage limits are unavailable.",
        fetchedAt,
      };
    }

    const oauthResult = await fetchClaudeLimitsViaOAuth(agent.env, combined);
    if (!oauthResult.ok) {
      return {
        agentId: agent.id,
        kind: "claude",
        available: false,
        ...(plan ? { plan } : {}),
        auth,
        windows: [],
        error: oauthResult.error,
        fetchedAt,
      };
    }

    return {
      agentId: agent.id,
      kind: "claude",
      available: true,
      ...(plan ? { plan } : {}),
      auth,
      windows: oauthResult.windows,
      fetchedAt,
    };
  } catch (err) {
    return {
      agentId: agent.id,
      kind: "claude",
      available: false,
      windows: [],
      error: combined.aborted
        ? "Claude limits probe timed out"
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
      // ignore
    }
  }
}
