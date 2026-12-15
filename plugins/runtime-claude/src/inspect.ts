import { type Dirent, existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import type {
  Agent,
  AgentProviderLimits,
  AgentProviderLimitWindow,
  ConversationSkill,
  Workspace,
} from "@agentx/protocol";

function canonicalSkillKey(name: string): string {
  return name.trim().toLowerCase().replaceAll("_", "-");
}

function normalizeSkillCommandName(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^[-_]+|[-_]+$/g, "");
}

function parseSkillFile(filePath: string, source: string): ConversationSkill | null {
  let raw: string;
  try {
    raw = readFileSync(filePath, "utf8");
  } catch {
    return null;
  }
  const normalized = raw.replace(/^\ufeff/, "").replace(/\r\n/g, "\n");
  const fallbackName = basename(join(filePath, ".."));
  let displayName = fallbackName;
  let description = "";
  let prompt = normalized;
  const match = normalized.match(/^---\n([\s\S]*?)\n---(?:\n|$)/);
  if (match) {
    prompt = normalized.slice(match[0].length);
    for (const line of (match[1] ?? "").split("\n")) {
      const colon = line.indexOf(":");
      if (colon <= 0) continue;
      const key = line.slice(0, colon).trim().toLowerCase();
      const val = line
        .slice(colon + 1)
        .trim()
        .replace(/^["']|["']$/g, "");
      if (key === "user-invocable" && ["false", "no", "0", "off"].includes(val.toLowerCase())) {
        return null;
      }
      if (key === "name" && val) {
        displayName = val;
      } else if (key === "description") {
        description = val;
      }
    }
  }
  const name = normalizeSkillCommandName(displayName);
  if (!name) return null;
  return { name, displayName, description, prompt: prompt.trim(), filePath, source };
}

function scanSkillsDir(rootDir: string, source: string, out: Map<string, ConversationSkill>): void {
  if (!existsSync(rootDir)) return;
  const walk = (dir: string, depth: number) => {
    if (depth > 4) return;
    let entries: Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name === ".git") continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full, depth + 1);
      } else if (entry.isFile() && entry.name === "SKILL.md") {
        const parsed = parseSkillFile(full, source);
        const key = parsed ? canonicalSkillKey(parsed.name) : "";
        if (parsed && key && !out.has(key)) {
          out.set(key, parsed);
        }
      }
    }
  };
  walk(rootDir, 0);
}

function parsePercent(v: unknown): number | undefined {
  if (typeof v !== "number" || !Number.isFinite(v)) return undefined;
  return Math.min(100, Math.max(0, v));
}

function extractClaudeWindows(payload: Record<string, unknown>): AgentProviderLimitWindow[] {
  const rawLimits =
    (typeof payload.rateLimits === "object" && payload.rateLimits !== null
      ? (payload.rateLimits as Record<string, unknown>)
      : null) ??
    (typeof payload.rate_limits === "object" && payload.rate_limits !== null
      ? (payload.rate_limits as Record<string, unknown>)
      : null);
  if (!rawLimits) return [];

  const specs: Array<{ key: string; label: string }> = [
    { key: "five_hour", label: "5h" },
    { key: "fiveHour", label: "5h" },
    { key: "seven_day", label: "7d" },
    { key: "sevenDay", label: "7d" },
  ];
  const windows: AgentProviderLimitWindow[] = [];
  for (const spec of specs) {
    const entry = rawLimits[spec.key];
    if (typeof entry !== "object" || entry === null) continue;
    const rec = entry as Record<string, unknown>;
    const used =
      parsePercent(rec.used_percentage) ??
      parsePercent(rec.usedPercent) ??
      parsePercent(rec.utilization);
    const resetAt =
      typeof rec.resets_at === "number"
        ? rec.resets_at
        : typeof rec.resetsAt === "number"
          ? rec.resetsAt
          : undefined;
    windows.push({
      label: spec.label,
      ...(used !== undefined
        ? { usedPercent: used, remainingPercent: Math.max(0, 100 - used) }
        : {}),
      ...(resetAt !== undefined ? { resetAt } : {}),
    });
  }
  return windows;
}

export async function inspectClaudeSkills(
  agent: Agent,
  workspace: Workspace,
  configWorkspace?: Workspace,
): Promise<ConversationSkill[]> {
  const found = new Map<string, ConversationSkill>();
  if (configWorkspace && configWorkspace.path !== workspace.path) {
    scanSkillsDir(join(configWorkspace.path, ".claude", "skills"), "workspace", found);
    scanSkillsDir(join(configWorkspace.path, ".agents", "skills"), "workspace", found);
  }
  scanSkillsDir(join(workspace.path, ".claude", "skills"), "workspace", found);
  scanSkillsDir(join(workspace.path, ".agents", "skills"), "workspace", found);
  const claudeHome = agent.env.CLAUDE_CONFIG_DIR?.trim() || join(homedir(), ".claude");
  scanSkillsDir(join(claudeHome, "skills"), "user", found);
  return Array.from(found.values())
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((s) => ({
      ...s,
      agentId: agent.id,
      agentHandle: agent.handle,
      agentName: agent.name,
    }));
}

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
    const loggedIn = Boolean(payload.loggedIn ?? payload.logged_in ?? payload.authenticated);
    const plan =
      typeof payload.subscriptionType === "string"
        ? payload.subscriptionType
        : typeof payload.planType === "string"
          ? payload.planType
          : typeof payload.plan === "string"
            ? payload.plan
            : undefined;
    const method =
      typeof payload.authMethod === "string"
        ? payload.authMethod
        : typeof payload.method === "string"
          ? payload.method
          : undefined;
    const provider =
      typeof payload.apiProvider === "string"
        ? payload.apiProvider
        : typeof payload.provider === "string"
          ? payload.provider
          : undefined;
    const windows = extractClaudeWindows(payload);
    return {
      agentId: agent.id,
      kind: "claude",
      available: loggedIn,
      ...(plan ? { plan } : {}),
      auth: {
        loggedIn,
        ...(method ? { method } : {}),
        ...(provider ? { provider } : {}),
        ...(plan ? { plan } : {}),
      },
      windows,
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
