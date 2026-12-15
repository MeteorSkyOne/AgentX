import type {
  Agent,
  AgentProviderLimits,
  AgentSessionHandle,
  ContextUsage,
  ConversationType,
} from "@agentx/protocol";
import type { ChatService } from "./chat.ts";
import type { ResolvedConversationMember } from "./chat-records.ts";
import { isClaudeAgentKind } from "./orchestrator-commands-parse.ts";
import { type ActiveRun, resolveRunWorkspaces, runKey } from "./orchestrator-helpers.ts";
import { buildStartSessionRequest } from "./orchestrator-metadata.ts";
import type { RuntimeRegistry } from "./registries.ts";

const STATUS_CONTEXT_PROBE_TIMEOUT_MS = 8_000;

const CONTEXT_RATIO_RE = /(\d[\d,]*(?:\.\d+)?)\s*([km])?\s*\/\s*(\d[\d,]*(?:\.\d+)?)\s*([km])?/i;
const CONTEXT_PAREN_PCT_RE = /\((\d+(?:\.\d+)?)\s*%\)/;
const CONTEXT_USED_PCT_RE =
  /(?:used|usage|context)[^\n]{0,40}?(\d+(?:\.\d+)?)\s*%|(\d+(?:\.\d+)?)\s*%\s*(?:used|usage|context)/i;
const CONTEXT_REMAINING_PCT_RE =
  /(?:remaining|left)[^\n]{0,40}?(\d+(?:\.\d+)?)\s*%|(\d+(?:\.\d+)?)\s*%\s*(?:remaining|left)/i;
// biome-ignore lint/suspicious/noControlCharactersInRegex: strip ANSI escape codes from CLI /context output
const ANSI_ESCAPE_RE = /\x1b\[[0-?]*[ -/]*[@-~]/g;

export interface ProviderAuthInfo {
  loggedIn: boolean;
  method?: string;
  provider?: string;
  plan?: string;
}

export type LimitsWithAuth = AgentProviderLimits & {
  auth?: ProviderAuthInfo;
};

type ContextUsageSession = AgentSessionHandle & {
  getContextUsage?: (signal?: AbortSignal) => Promise<ContextUsage | null>;
};

export function supportsContextProbe(kind: string): boolean {
  return isClaudeAgentKind(kind) || kind === "pi" || kind === "agy";
}

function parseTokenNumber(raw: string, suffix?: string): number | undefined {
  const num = Number.parseFloat(raw.replaceAll(",", ""));
  if (!Number.isFinite(num)) return undefined;
  let scaled = num;
  const s = suffix?.toLowerCase();
  if (s === "k") scaled *= 1_000;
  else if (s === "m") scaled *= 1_000_000;
  return Math.max(0, Math.round(scaled));
}

function firstPercent(pattern: RegExp, text: string): number | undefined {
  const match = pattern.exec(text);
  if (!match) return undefined;
  for (const group of match.slice(1)) {
    if (!group) continue;
    const pct = Number.parseFloat(group);
    if (Number.isFinite(pct)) return pct;
  }
  return undefined;
}

export function parseClaudeContextOutput(raw: string): ContextUsage | null {
  const text = raw.replace(ANSI_ESCAPE_RE, "").trim();
  if (!text) return null;

  const usage: ContextUsage = { source: "claude_context" };
  const ratio = CONTEXT_RATIO_RE.exec(text);
  if (ratio?.[1] && ratio[3]) {
    const total = parseTokenNumber(ratio[1], ratio[2]);
    const windowTokens = parseTokenNumber(ratio[3], ratio[4]);
    if (total !== undefined) usage.totalTokens = total;
    if (windowTokens !== undefined) usage.contextWindowTokens = windowTokens;
    const paren = CONTEXT_PAREN_PCT_RE.exec(text);
    if (paren?.[1]) {
      const pct = Number.parseFloat(paren[1]);
      if (Number.isFinite(pct)) usage.usedPercent = Math.min(100, Math.max(0, pct));
    }
  }

  if (usage.usedPercent === undefined) {
    const remaining = firstPercent(CONTEXT_REMAINING_PCT_RE, text);
    if (remaining !== undefined) {
      usage.usedPercent = Math.min(100, Math.max(0, 100 - remaining));
    } else {
      const used = firstPercent(CONTEXT_USED_PCT_RE, text);
      if (used !== undefined) {
        usage.usedPercent = Math.min(100, Math.max(0, used));
      }
    }
  }

  if (
    usage.totalTokens === undefined &&
    usage.contextWindowTokens === undefined &&
    usage.usedPercent === undefined
  ) {
    return null;
  }
  return usage;
}

export async function probeStatusContextUsage(params: {
  chat: ChatService;
  runtimes: RuntimeRegistry;
  conversationType: ConversationType;
  conversationId: string;
  target: ResolvedConversationMember;
  signal?: AbortSignal;
}): Promise<ContextUsage | null> {
  const { chat, runtimes, conversationType, conversationId, target, signal } = params;
  if (!supportsContextProbe(target.agent.kind)) return null;
  const runtime = runtimes.get(target.agent.kind);
  if (!runtime) return null;

  const saved = chat.getAgentSession(target.agent.id, conversationType, conversationId);
  const previousSessionId = saved?.providerSessionId || undefined;
  const { workspacePath, instructionWorkspacePath } = resolveRunWorkspaces(
    chat,
    conversationType,
    conversationId,
    target,
  );
  const key = runKey(conversationType, conversationId, target.agent.id);

  const probeAbort = new AbortController();
  const onCallerAbort = () => probeAbort.abort(signal?.reason ?? new Error("Status probe aborted"));
  if (signal) {
    if (signal.aborted) return null;
    signal.addEventListener("abort", onCallerAbort, { once: true });
  }
  const timer = setTimeout(() => {
    probeAbort.abort(new Error("Status context probe timed out"));
  }, STATUS_CONTEXT_PROBE_TIMEOUT_MS);

  let session: ContextUsageSession | undefined;
  try {
    session = (await runtime.startSession(
      buildStartSessionRequest({
        agent: target.agent,
        key,
        workspacePath,
        instructionWorkspacePath,
        systemPrompt: target.agent.systemPrompt,
        previousSessionId,
        freshContext: false,
      }),
      probeAbort.signal,
    )) as ContextUsageSession;

    if (typeof session.getContextUsage === "function") {
      const liveUsage = await session.getContextUsage(probeAbort.signal);
      if (liveUsage) return liveUsage;
    }

    if (!isClaudeAgentKind(target.agent.kind)) {
      return null;
    }

    await session.send({ prompt: "/context", attachments: [] }, probeAbort.signal);
    const chunks: string[] = [];
    for await (const ev of session.events()) {
      if (probeAbort.signal.aborted) break;
      if (ev.type === "delta" && ev.text) {
        chunks.push(ev.text);
      } else if (ev.type === "completed") {
        if (ev.usage?.context) return ev.usage.context;
        if (ev.text) {
          const fromEvent = parseClaudeContextOutput(ev.text);
          if (fromEvent) return fromEvent;
          chunks.push(ev.text);
        }
        return parseClaudeContextOutput(chunks.join("\n"));
      } else if (ev.type === "failed" || ev.type === "canceled") {
        return null;
      }
    }
    return parseClaudeContextOutput(chunks.join("\n"));
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onCallerAbort);
    if (session) {
      await session.close().catch(() => {});
    }
  }
}

export async function fetchAgentLimitsForStatus(params: {
  chat: ChatService;
  runtimes: RuntimeRegistry;
  conversationType: ConversationType;
  conversationId: string;
  target: ResolvedConversationMember;
  signal?: AbortSignal;
}): Promise<LimitsWithAuth> {
  const { chat, runtimes, conversationType, conversationId, target, signal } = params;
  const runtime = runtimes.get(target.agent.kind);
  const project = chat.resolveConversationProject(conversationType, conversationId);
  const wsId =
    target.runWorkspaceId ??
    project?.workspaceId ??
    target.agent.defaultWorkspaceId ??
    target.agent.configWorkspaceId;
  const workspace = chat.getWorkspace(wsId);
  if (!runtime?.getLimits || !workspace) {
    return {
      agentId: target.agent.id,
      kind: target.agent.kind,
      available: false,
      windows: [],
      error: "Provider limits unavailable",
      fetchedAt: Date.now(),
    };
  }
  try {
    return (await runtime.getLimits({
      agent: target.agent,
      workspace,
      signal,
    })) as LimitsWithAuth;
  } catch (err) {
    return {
      agentId: target.agent.id,
      kind: target.agent.kind,
      available: false,
      windows: [],
      error: err instanceof Error ? err.message : String(err),
      fetchedAt: Date.now(),
    };
  }
}

export function resolveStatusContextUsage(params: {
  activeRuns: Map<string, ActiveRun>;
  chat: ChatService;
  agentId: string;
  conversationType: ConversationType;
  conversationId: string;
}): ContextUsage | null {
  const key = runKey(params.conversationType, params.conversationId, params.agentId);
  const active = params.activeRuns.get(key);
  if (active?.latestContextUsage) {
    return active.latestContextUsage;
  }
  return (
    params.chat.getAgentSession(params.agentId, params.conversationType, params.conversationId)
      ?.contextUsage ?? null
  );
}

function formatInt(value: number): string {
  return Math.round(value).toLocaleString("en-US");
}

function formatPercent(value: number): string {
  const clamped = Math.max(0, value);
  return Number.isInteger(clamped) ? `${clamped}%` : `${clamped.toFixed(1)}%`;
}

function formatRelativeDurationMs(diffMs: number): string {
  if (diffMs <= 0) return "now";
  const totalMinutes = Math.max(1, Math.round(diffMs / 60_000));
  const days = Math.floor(totalMinutes / (24 * 60));
  const hours = Math.floor((totalMinutes % (24 * 60)) / 60);
  const minutes = totalMinutes % 60;
  if (days > 0 && hours > 0) return `${days}d ${hours}h`;
  if (days > 0) return `${days}d`;
  if (hours > 0 && minutes > 0) return `${hours}h ${minutes}m`;
  if (hours > 0) return `${hours}h`;
  return `${minutes}m`;
}

function formatContextUsageLine(usage: ContextUsage | null): string {
  if (
    !usage ||
    (usage.totalTokens === undefined &&
      usage.contextWindowTokens === undefined &&
      usage.usedPercent === undefined)
  ) {
    return "unavailable";
  }
  if (
    usage.totalTokens !== undefined &&
    usage.contextWindowTokens !== undefined &&
    usage.contextWindowTokens > 0
  ) {
    const pct = usage.usedPercent ?? (usage.totalTokens / usage.contextWindowTokens) * 100;
    return `${formatInt(usage.totalTokens)} / ${formatInt(usage.contextWindowTokens)} tokens (${formatPercent(pct)})`;
  }
  if (usage.totalTokens !== undefined) {
    return `${formatInt(usage.totalTokens)} tokens`;
  }
  if (usage.usedPercent !== undefined) {
    return formatPercent(usage.usedPercent);
  }
  return "unavailable";
}

function formatProviderAuthLine(limits: LimitsWithAuth): string {
  const auth = limits.auth;
  if (auth) {
    if (auth.loggedIn) {
      const details = [auth.method, auth.provider, auth.plan].filter((s): s is string =>
        Boolean(s?.trim()),
      );
      return details.length > 0 ? `logged in (${details.join(", ")})` : "logged in";
    }
    if (auth.method || auth.provider || auth.plan) {
      return "not logged in";
    }
    return "unavailable";
  }
  if (limits.available) {
    return limits.plan?.trim() ? `logged in (${limits.plan.trim()})` : "logged in";
  }
  return "unavailable";
}

function formatProviderLimitsLine(limits: LimitsWithAuth, nowMs: number): string {
  if (limits.windows.length === 0) {
    if (limits.error?.trim()) {
      return `unavailable: ${limits.error.trim()}`;
    }
    return limits.available ? "available" : "unavailable";
  }
  const parts: string[] = [];
  for (const w of limits.windows) {
    const label = w.label.trim() || "Window";
    let part =
      w.usedPercent !== undefined
        ? `${label} ${formatPercent(w.usedPercent)} used`
        : `${label} usage unavailable`;
    if (typeof w.resetAt === "number" && Number.isFinite(w.resetAt)) {
      const resetMs = w.resetAt < 1_000_000_000_000 ? w.resetAt * 1_000 : w.resetAt;
      part += `, resets in ${formatRelativeDurationMs(resetMs - nowMs)}`;
    }
    parts.push(part);
  }
  return parts.join("; ");
}

export function formatStatusCommandBody(
  agent: Agent,
  usage: ContextUsage | null,
  limits: LimitsWithAuth,
  nowMs = Date.now(),
): string {
  return [
    `Status for @${agent.handle} (${agent.kind})`,
    `Context: ${formatContextUsageLine(usage)}`,
    `Auth: ${formatProviderAuthLine(limits)}`,
    `Limits: ${formatProviderLimitsLine(limits, nowMs)}`,
  ].join("\n");
}
