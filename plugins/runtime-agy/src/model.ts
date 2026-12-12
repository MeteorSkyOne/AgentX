import type { ContextUsage } from "@agentx/plugin-sdk";

export type AgyRecord = Record<string, unknown>;

export class AgyRpcError extends Error {
  readonly method: string;
  readonly code: number;
  readonly rpcMessage: string;
  readonly data?: unknown;

  constructor(method: string, code: number, message: string, data?: unknown) {
    super(method ? `acp ${method} (${code}): ${message}` : `acp error (${code}): ${message}`);
    this.name = "AgyRpcError";
    this.method = method;
    this.code = code;
    this.rpcMessage = message;
    this.data = data;
  }
}

const NON_MISSING_SESSION_ERR_RE =
  /\b(auth|authentication|unauthorized|unauthenticated|forbidden|permission denied|access denied|eacces|eperm|directory|workspace|additional director|timed?\s*out|timeout|eio|corrupt|invalid json|parse error|format|version|metadata|schema|unsupported|invalid|config|index|header|payload)\b/i;

const EXACT_MISSING_SESSION_RE =
  /^(?:session not found|no such session|unknown session|cannot find session|session does not exist)[.!]*$/i;

const EXACT_FAILED_READ_NO_ID_RE =
  /^failed to read session\s*:\s*(?:not found|no such file(?:\s+or\s+directory)?|enoent|does not exist)[.!]*$/i;

function escapeRegExp(raw: string): string {
  return raw.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const FAILED_READ_ID_RE =
  /^failed to read session\s+([^\s;,)]+)(?:[\s;,)]|$).*(?:not found|no such file|enoent|does not exist|load it with session\/load)/i;

function unquoteSessionToken(raw: string): string {
  const trimmed = raw.trim();
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith("'") && trimmed.endsWith("'")) ||
      (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("`") && trimmed.endsWith("`")))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

export function isMethodNotFoundAgyError(err: unknown): boolean {
  if (!(err instanceof AgyRpcError)) return false;
  return err.code === -32601 || err.rpcMessage.toLowerCase().includes("method not found");
}

export function isMissingAgySessionError(err: unknown, targetSessionId?: string): boolean {
  if (!(err instanceof AgyRpcError)) return false;
  const msg = err.rpcMessage.trim();
  if (!msg || NON_MISSING_SESSION_ERR_RE.test(msg)) return false;
  if (EXACT_MISSING_SESSION_RE.test(msg) || EXACT_FAILED_READ_NO_ID_RE.test(msg)) return true;

  const target = (targetSessionId ?? "").trim();
  if (!target) return false;
  const quotedTarget = `['"\`]?${escapeRegExp(target)}['"\`]?`;
  const prefixTargetRe = new RegExp(
    `^(?:session not found|no such session|unknown session|cannot find session)(?:\\s*[:(\\-]\\s*|\\s+)${quotedTarget}\\)?[.!]*$`,
    "i",
  );
  if (prefixTargetRe.test(msg)) return true;

  const sessionTargetRe = new RegExp(
    `^session\\s+${quotedTarget}\\s+(?:not found|does not exist)[.!]*$`,
    "i",
  );
  if (sessionTargetRe.test(msg)) return true;

  const failedReadMatch = FAILED_READ_ID_RE.exec(msg);
  if (!failedReadMatch?.[1]) return false;
  const rawToken = failedReadMatch[1].trim();
  const targetLower = target.toLowerCase();
  const candidates = [rawToken];
  if (rawToken.endsWith(":") || rawToken.endsWith(".")) {
    candidates.push(rawToken.slice(0, -1));
  }
  return candidates.some((c) => unquoteSessionToken(c).toLowerCase() === targetLower);
}

export function parseAgyContextUsage(update: AgyRecord | undefined): ContextUsage | undefined {
  if (!update) return undefined;
  const used = numVal(update, "used");
  const size = numVal(update, "size");
  if (used === undefined && size === undefined) return undefined;
  const out: ContextUsage = {
    totalTokens: used,
    contextWindowTokens: size,
    source: "usage_update",
  };
  if (used !== undefined && size !== undefined && size > 0) {
    out.usedPercent = (used * 100) / size;
  }
  return out;
}

export interface AgyConfigSelectOption {
  value: string;
  name: string;
}

export interface AgyConfigOption {
  id: string;
  name: string;
  category: string;
  currentValue: string;
  options: AgyConfigSelectOption[];
}

export function strVal(rec: AgyRecord | undefined | null, key: string): string {
  if (!rec) return "";
  const v = rec[key];
  return typeof v === "string" ? v : "";
}

export function mapVal(rec: AgyRecord | undefined | null, key: string): AgyRecord | undefined {
  if (!rec) return undefined;
  const v = rec[key];
  return v && typeof v === "object" && !Array.isArray(v) ? (v as AgyRecord) : undefined;
}

export function arrVal(rec: AgyRecord | undefined | null, key: string): unknown[] {
  if (!rec) return [];
  const v = rec[key];
  return Array.isArray(v) ? v : [];
}

export function numVal(rec: AgyRecord | undefined | null, key: string): number | undefined {
  if (!rec) return undefined;
  const v = rec[key];
  if (typeof v === "number" && Number.isFinite(v)) return v;
  return undefined;
}

export function firstNonEmpty(...values: string[]): string {
  for (const v of values) {
    if (v.trim()) return v;
  }
  return "";
}

export function parseAgyConfigOptions(raw: unknown[]): AgyConfigOption[] {
  const out: AgyConfigOption[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const rec = entry as AgyRecord;
    const id = strVal(rec, "id");
    if (!id) continue;
    const options: AgyConfigSelectOption[] = [];
    for (const rawChoice of arrVal(rec, "options")) {
      if (!rawChoice || typeof rawChoice !== "object" || Array.isArray(rawChoice)) continue;
      const choice = rawChoice as AgyRecord;
      const value = strVal(choice, "value");
      if (!value) continue;
      options.push({ value, name: strVal(choice, "name") });
    }
    out.push({
      id,
      name: strVal(rec, "name"),
      category: strVal(rec, "category"),
      currentValue: strVal(rec, "currentValue"),
      options,
    });
  }
  return out;
}

export function optionById(opts: AgyConfigOption[], id: string): AgyConfigOption | undefined {
  return opts.find((o) => o.id === id);
}

export function optionValues(opt: AgyConfigOption): string[] {
  return opt.options.map((c) => c.value);
}

export function matchOptionValue(opt: AgyConfigOption, target: string): string | undefined {
  const trimmed = target.trim();
  if (!trimmed) return undefined;
  for (const c of opt.options) {
    if (c.value === trimmed) return c.value;
  }
  const lower = trimmed.toLowerCase();
  for (const c of opt.options) {
    if (c.value.toLowerCase() === lower) return c.value;
  }
  return undefined;
}

const THOUGHT_LEVEL_ORDER = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

export function normalizeThoughtLevel(raw: string): string {
  const v = raw.trim().toLowerCase();
  if (v === "none") return "off";
  if (v === "min") return "minimal";
  if (v === "med") return "medium";
  return (THOUGHT_LEVEL_ORDER as readonly string[]).includes(v) ? v : "";
}

function thoughtLevelRank(level: string): number {
  return (THOUGHT_LEVEL_ORDER as readonly string[]).indexOf(level);
}

/**
 * Clamps a target thought level to the nearest available option, preferring the lower tier on ties.
 */
export function clampThoughtLevel(target: string, available: string[]): string {
  const normTarget = normalizeThoughtLevel(target);
  if (!normTarget) return "";
  if (available.length === 0) return normTarget;
  const targetRank = thoughtLevelRank(normTarget);
  if (targetRank < 0) return "";

  let best = "";
  let bestDist = THOUGHT_LEVEL_ORDER.length + 1;
  let bestRank = THOUGHT_LEVEL_ORDER.length + 1;
  for (const cand of available) {
    const norm = normalizeThoughtLevel(cand);
    const rank = thoughtLevelRank(norm);
    if (rank < 0) continue;
    if (norm === normTarget) return cand;
    const dist = Math.abs(rank - targetRank);
    if (dist < bestDist || (dist === bestDist && rank < bestRank)) {
      best = cand;
      bestDist = dist;
      bestRank = rank;
    }
  }
  return best;
}

function matchAvailable(candidate: string, available: string[]): string | undefined {
  for (const item of available) {
    if (item === candidate) return item;
  }
  const lower = candidate.toLowerCase();
  for (const item of available) {
    if (item.toLowerCase() === lower) return item;
  }
  return undefined;
}

/**
 * Splits a tier-suffixed model ID (e.g. `gemini-3.8-flash-low`) into base model and effort,
 * preserving canonical IDs whose own name ends in a tier word (e.g. `gpt-oss-120b-medium`).
 */
export function splitAgyModelEffort(
  raw: string,
  availableModels: string[],
): { modelId: string; effort: string } {
  let trimmed = raw.trim();
  if (!trimmed) return { modelId: "", effort: "" };
  for (const prefix of ["agy/", "antigravity/"]) {
    if (trimmed.toLowerCase().startsWith(prefix)) {
      trimmed = trimmed.slice(prefix.length).trim();
      break;
    }
  }
  if (!trimmed) return { modelId: "", effort: "" };

  const direct = matchAvailable(trimmed, availableModels);
  if (direct) return { modelId: direct, effort: "" };
  if (availableModels.length === 0 && trimmed.toLowerCase() === "gpt-oss-120b-medium") {
    return { modelId: trimmed, effort: "" };
  }

  const suffixes = ["-xhigh", "-medium", "-minimal", "-high", "-low", "-max", "-off"];
  const lower = trimmed.toLowerCase();
  for (const suffix of suffixes) {
    if (!lower.endsWith(suffix)) continue;
    const base = trimmed.slice(0, -suffix.length).trim();
    if (!base) break;
    const level = normalizeThoughtLevel(suffix.slice(1));
    if (availableModels.length > 0) {
      const matchedBase = matchAvailable(base, availableModels);
      if (matchedBase) return { modelId: matchedBase, effort: level };
      return { modelId: trimmed, effort: "" };
    }
    return { modelId: base, effort: level };
  }
  return { modelId: trimmed, effort: "" };
}

export function resolveAgyThoughtLevel(
  effort: string,
  modelEffort: string,
  availableLevels: string[],
): string {
  const chosen = normalizeThoughtLevel(effort) || normalizeThoughtLevel(modelEffort);
  if (!chosen) return "";
  return clampThoughtLevel(chosen, availableLevels);
}

export function normalizeAgyPermissionMode(mode: string): string {
  switch (mode.trim().toLowerCase()) {
    case "":
    case "accept-edits":
    case "acceptedits":
      return "accept-edits";
    case "auto":
    case "bypasspermissions":
    case "bypass-permissions":
    case "yolo":
      return "auto";
    case "plan":
      return "plan";
    case "default":
    case "ask":
      return "default";
    default:
      return mode.trim();
  }
}
