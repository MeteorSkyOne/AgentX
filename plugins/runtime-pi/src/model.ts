export type PiRecord = Record<string, unknown>;

export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

export function strVal(rec: PiRecord | undefined, key: string): string {
  const v = rec?.[key];
  return typeof v === "string" ? v : "";
}

export function mapVal(rec: PiRecord | undefined, key: string): PiRecord | undefined {
  const v = rec?.[key];
  return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as PiRecord) : undefined;
}

export function boolVal(rec: PiRecord | undefined, key: string): boolean {
  return rec?.[key] === true;
}

export function arrVal(rec: PiRecord | undefined, key: string): unknown[] {
  const v = rec?.[key];
  return Array.isArray(v) ? v : [];
}

export function numVal(rec: PiRecord | undefined, key: string): number | undefined {
  const v = rec?.[key];
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

export function isThinkingLevel(value: string): boolean {
  const norm = value.trim().toLowerCase();
  return (THINKING_LEVELS as readonly string[]).includes(norm);
}

/**
 * Separates a pi model pattern from its optional `:<thinking>` suffix
 * (e.g. `sonnet:high` -> `["sonnet", "high"]`).
 */
export function splitModelThinking(model: string): { model: string; thinking: string } {
  const trimmed = model.trim();
  const idx = trimmed.lastIndexOf(":");
  if (idx > 0) {
    const suffix = trimmed.slice(idx + 1).trim();
    if (isThinkingLevel(suffix)) {
      return { model: trimmed.slice(0, idx).trim(), thinking: suffix.toLowerCase() };
    }
  }
  return { model: trimmed, thinking: "" };
}

/**
 * Maps an AgentX effort setting onto a pi thinking level, falling back to
 * any `:<thinking>` suffix parsed from the model string.
 */
export function thinkingLevelForEffort(effort: string, modelThinking: string): string {
  const norm = effort.trim().toLowerCase();
  if (isThinkingLevel(norm)) return norm;
  switch (norm) {
    case "none":
      return "off";
    case "min":
      return "minimal";
    case "mid":
      return "medium";
    case "extra_high":
    case "extra-high":
    case "very_high":
    case "very-high":
      return "xhigh";
    default:
      return modelThinking;
  }
}

/**
 * Clamps a desired thinking level to the closest level reported as available
 * by pi for the active model (preferring the nearest lower level on ties).
 */
export function clampThinkingLevel(level: string, available: string[]): string {
  if (!level || available.length === 0) return level;
  const rank = (v: string) => (THINKING_LEVELS as readonly string[]).indexOf(v);
  const want = rank(level);
  if (want < 0) return level;

  let best = "";
  let bestDistance = THINKING_LEVELS.length + 1;
  for (const candidate of available) {
    if (candidate === level) return level;
    const r = rank(candidate);
    if (r < 0) continue;
    const dist = Math.abs(want - r);
    if (dist < bestDistance || (dist === bestDistance && r < rank(best))) {
      best = candidate;
      bestDistance = dist;
    }
  }
  return best || level;
}

export interface PiModelRef {
  provider: string;
  id: string;
  name: string;
}

export function modelRefFromRecord(rec: PiRecord | undefined): PiModelRef {
  return {
    provider: strVal(rec, "provider"),
    id: strVal(rec, "id"),
    name: strVal(rec, "name"),
  };
}

export function matchesModel(current: PiModelRef, want: string): boolean {
  const trimmed = want.trim();
  if (!trimmed || !current.id) return true;
  const slash = trimmed.indexOf("/");
  if (slash > 0) {
    const provider = trimmed.slice(0, slash);
    const id = trimmed.slice(slash + 1);
    return (
      provider.toLowerCase() === current.provider.toLowerCase() &&
      id.toLowerCase() === current.id.toLowerCase()
    );
  }
  const lower = trimmed.toLowerCase();
  return lower === current.id.toLowerCase() || lower === current.name.toLowerCase();
}

/**
 * Resolves `want` against models reported by `get_available_models`:
 * exact `provider/id`, exact `id`, exact `name`, then case-insensitive substring.
 */
export function findModel(models: PiModelRef[], want: string): PiModelRef | null {
  const trimmed = want.trim();
  if (!trimmed) return null;
  const slash = trimmed.indexOf("/");
  if (slash > 0) {
    const provider = trimmed.slice(0, slash).toLowerCase();
    const id = trimmed.slice(slash + 1).toLowerCase();
    const exact = models.find(
      (m) => m.provider.toLowerCase() === provider && m.id.toLowerCase() === id,
    );
    if (exact) return exact;
  }
  const lower = trimmed.toLowerCase();
  return (
    models.find((m) => m.id.toLowerCase() === lower) ??
    models.find((m) => m.name.toLowerCase() === lower) ??
    models.find(
      (m) => m.id.toLowerCase().includes(lower) || m.name.toLowerCase().includes(lower),
    ) ??
    null
  );
}

export function modelRefsFromData(data: PiRecord | undefined): PiModelRef[] {
  const refs: PiModelRef[] = [];
  for (const raw of arrVal(data, "models")) {
    if (typeof raw === "object" && raw !== null && !Array.isArray(raw)) {
      refs.push(modelRefFromRecord(raw as PiRecord));
    }
  }
  return refs;
}

export function stringsFromData(data: PiRecord | undefined, key: string): string[] {
  const out: string[] = [];
  for (const raw of arrVal(data, key)) {
    if (typeof raw === "string") out.push(raw);
  }
  return out;
}
