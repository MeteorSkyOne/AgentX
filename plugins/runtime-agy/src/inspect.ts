import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import type { Agent, AgentProviderLimits, ConversationSkill, Workspace } from "@agentx/protocol";
import { isAgyAuthRequiredText, parseAgyAuth, parseAgyUsageWindows } from "./inspect-limits.ts";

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
  const visitedDirs = new Set<string>();
  const walk = (dir: string) => {
    let realDir: string;
    try {
      realDir = realpathSync(dir);
    } catch {
      return;
    }
    if (visitedDirs.has(realDir)) return;
    visitedDirs.add(realDir);

    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      return;
    }
    for (const name of names) {
      if (name === ".git") continue;
      const full = join(dir, name);
      let st: ReturnType<typeof statSync>;
      try {
        st = statSync(full);
      } catch {
        continue;
      }
      if (st.isDirectory()) {
        walk(full);
      } else if (st.isFile() && name === "SKILL.md") {
        const parsed = parseSkillFile(full, source);
        const key = parsed ? canonicalSkillKey(parsed.name) : "";
        if (parsed && key && !out.has(key)) {
          out.set(key, parsed);
        }
      }
    }
  };
  walk(rootDir);
}

export async function inspectAgySkills(
  agent: Agent,
  workspace: Workspace,
  configWorkspace?: Workspace,
): Promise<ConversationSkill[]> {
  const found = new Map<string, ConversationSkill>();
  if (configWorkspace && configWorkspace.path !== workspace.path) {
    scanSkillsDir(join(configWorkspace.path, ".agents", "skills"), "workspace", found);
    scanSkillsDir(join(configWorkspace.path, ".agent", "skills"), "workspace", found);
    scanSkillsDir(join(configWorkspace.path, ".gemini", "skills"), "workspace", found);
  }
  scanSkillsDir(join(workspace.path, ".agents", "skills"), "workspace", found);
  scanSkillsDir(join(workspace.path, ".agent", "skills"), "workspace", found);
  scanSkillsDir(join(workspace.path, ".gemini", "skills"), "workspace", found);
  scanSkillsDir(join(homedir(), ".gemini", "config", "skills"), "user", found);
  scanSkillsDir(join(homedir(), ".gemini", "antigravity", "skills"), "user", found);
  scanSkillsDir(join(homedir(), ".agents", "skills"), "user", found);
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

export async function inspectAgyLimits(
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
      kind: "agy",
      available: false,
      windows: [],
      error: "Agy limits probe timed out",
      fetchedAt,
    };
  }

  let proc: ReturnType<typeof Bun.spawn> | null = null;
  let onAbort: (() => void) | undefined;

  try {
    proc = Bun.spawn(
      [
        command,
        "--print",
        "/usage",
        "--output-format",
        "json",
        "--settings",
        '{"disableSlashCommands":false}',
      ],
      {
        env: { ...process.env, ...agent.env },
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      },
    );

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

    const [stdout, stderr, exitCode] = await Promise.race([
      Promise.all([
        readBoundedStdout(proc.stdout, combined),
        readBoundedStdout(proc.stderr, combined),
        proc.exited,
      ]),
      abortPromise.then((code) => ["", "", code] as const),
    ]);

    if (combined.aborted) {
      return {
        agentId: agent.id,
        kind: "agy",
        available: false,
        windows: [],
        error: "Agy limits probe timed out",
        fetchedAt,
      };
    }

    if (isAgyAuthRequiredText(stderr)) {
      return {
        agentId: agent.id,
        kind: "agy",
        available: false,
        auth: { loggedIn: false, provider: "google" },
        windows: [],
        error: "Antigravity is not logged in; numeric usage limits are unavailable.",
        fetchedAt,
      };
    }

    if (exitCode !== 0 && !stdout.trim()) {
      return {
        agentId: agent.id,
        kind: "agy",
        available: false,
        windows: [],
        error: `agy usage exited with code ${exitCode}`,
        fetchedAt,
      };
    }

    if (isAgyAuthRequiredText(stdout) && !stdout.trim().startsWith("{")) {
      return {
        agentId: agent.id,
        kind: "agy",
        available: false,
        auth: { loggedIn: false, provider: "google" },
        windows: [],
        error: "Antigravity is not logged in; numeric usage limits are unavailable.",
        fetchedAt,
      };
    }

    const payload = JSON.parse(stdout) as Record<string, unknown>;
    const payloadErrText =
      typeof payload.error === "string"
        ? payload.error
        : typeof payload.error === "object" && payload.error !== null
          ? String((payload.error as Record<string, unknown>).message ?? "")
          : "";
    if (
      (typeof payload.status === "string" && payload.status.toUpperCase() === "ERROR") ||
      payloadErrText
    ) {
      if (isAgyAuthRequiredText(payloadErrText) || isAgyAuthRequiredText(stderr)) {
        return {
          agentId: agent.id,
          kind: "agy",
          available: false,
          auth: { loggedIn: false, provider: "google" },
          windows: [],
          error: "Antigravity is not logged in; numeric usage limits are unavailable.",
          fetchedAt,
        };
      }
      return {
        agentId: agent.id,
        kind: "agy",
        available: false,
        windows: [],
        error: payloadErrText || "Antigravity usage probe failed",
        fetchedAt,
      };
    }

    const auth = parseAgyAuth(payload, agent.env);
    const windows = parseAgyUsageWindows(payload, fetchedAt);
    return {
      agentId: agent.id,
      kind: "agy",
      available: auth.loggedIn && windows.length > 0,
      ...(auth.plan ? { plan: auth.plan } : {}),
      auth,
      windows,
      ...(!auth.loggedIn
        ? { error: "Antigravity is not logged in; numeric usage limits are unavailable." }
        : windows.length === 0
          ? { error: "Antigravity did not return numeric usage limit windows." }
          : {}),
      fetchedAt,
    };
  } catch (err) {
    return {
      agentId: agent.id,
      kind: "agy",
      available: false,
      windows: [],
      error: combined.aborted
        ? "Agy limits probe timed out"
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
