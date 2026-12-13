const MAX_BRIDGE_LOG_MESSAGE_BYTES = 4 * 1024;
const MAX_BRIDGE_LOG_META_BYTES = 16 * 1024;
const MAX_BRIDGE_LOG_META_STRING_BYTES = 2 * 1024;
const MAX_BRIDGE_LOG_META_DEPTH = 6;
const MAX_BRIDGE_LOG_META_ITEMS = 50;
const MAX_BRIDGE_LOG_META_NODES = 256;
const TRUNCATED_SUFFIX = "...[TRUNCATED]";
const TRUNCATED_SIZE_MARKER = "[TRUNCATED_SIZE]";
const SENSITIVE_LOG_KEY_RE =
  /^(?:authorization|proxy_?authorization|cookie|set_?cookie|x_?api_?key|x_?auth_?token|x_?agentx_?setup_?token|api_?key|access_?token|auth_?token|refresh_?token|id_?token|client_?secret|private_?key|secret|password|passwd|token)$/i;

export function redactBridgeSecrets(text: string, secrets: readonly string[]): string {
  let out = text;
  const sorted = [...secrets].filter((s) => s.length >= 4).sort((a, b) => b.length - a.length);
  for (const secret of sorted) {
    out = out.split(secret).join("[REDACTED]");
  }
  return out
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/-]+=*/gi, "$1[REDACTED]")
    .replace(/([a-z][a-z0-9+.-]*:\/\/)([^/\s:@]+:[^/\s@]+)@/gi, "$1[REDACTED]@")
    .replace(
      /(\b(?:api[_-]?key|access[_-]?token|auth[_-]?token|secret|password|token)\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi,
      "$1[REDACTED]",
    );
}

function jsonByteLength(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value) ?? "null", "utf8");
}

function sliceUtf8Boundary(text: string, maxBytes: number): string {
  const buf = Buffer.from(text, "utf8");
  if (buf.byteLength <= maxBytes) return text;
  let end = Math.max(0, maxBytes);
  while (end > 0 && ((buf[end] ?? 0) & 0xc0) === 0x80) {
    end--;
  }
  return buf.subarray(0, end).toString("utf8");
}

function truncateUtf8Exact(text: string, maxRawBytes: number, maxJsonBytes?: number): string {
  const fits = (candidate: string): boolean =>
    Buffer.byteLength(candidate, "utf8") <= maxRawBytes &&
    (maxJsonBytes === undefined || jsonByteLength(candidate) <= maxJsonBytes);

  if (fits(text)) return text;
  const suffixRaw = TRUNCATED_SUFFIX.length;
  if (maxRawBytes <= suffixRaw) {
    const tiny = TRUNCATED_SUFFIX.slice(0, Math.max(0, maxRawBytes));
    return fits(tiny) ? tiny : "";
  }
  const rawCapped = `${sliceUtf8Boundary(text, maxRawBytes - suffixRaw)}${TRUNCATED_SUFFIX}`;
  if (fits(rawCapped)) return rawCapped;
  if (maxJsonBytes === undefined || jsonByteLength(TRUNCATED_SUFFIX) > maxJsonBytes) {
    return "";
  }

  let lo = 0;
  let hi = text.length;
  let best = TRUNCATED_SUFFIX;
  while (lo <= hi) {
    const pivot = Math.floor((lo + hi) / 2);
    let mid = pivot;
    // Avoid splitting UTF-16 surrogate pairs without stalling the binary search interval.
    if (mid > 0 && mid < text.length) {
      const code = text.charCodeAt(mid - 1);
      if (code >= 0xd800 && code <= 0xdbff) mid--;
    }
    const candidate = `${text.slice(0, mid)}${TRUNCATED_SUFFIX}`;
    if (fits(candidate)) {
      best = candidate;
      lo = pivot + 1;
    } else {
      hi = Math.min(pivot - 1, mid - 1);
    }
  }
  return best;
}

export function sanitizeBridgeLogMessage(message: string, secrets: readonly string[]): string {
  return truncateUtf8Exact(redactBridgeSecrets(message, secrets), MAX_BRIDGE_LOG_MESSAGE_BYTES);
}

interface LogSanitizeBudget {
  remainingBytes: number;
  remainingNodes: number;
}

function sanitizeLogNode(
  value: unknown,
  secrets: readonly string[],
  depth: number,
  budget: LogSanitizeBudget,
  seen: WeakSet<object>,
): unknown {
  budget.remainingNodes--;
  if (value === null || value === undefined) {
    budget.remainingBytes -= 4;
    return value;
  }
  if (typeof value === "boolean") {
    budget.remainingBytes -= value ? 4 : 5;
    return value;
  }
  if (typeof value === "number") {
    const normalized = Number.isFinite(value) ? value : String(value);
    budget.remainingBytes -= jsonByteLength(normalized);
    return normalized;
  }
  if (typeof value === "string") {
    const clean = truncateUtf8Exact(
      redactBridgeSecrets(value, secrets),
      MAX_BRIDGE_LOG_META_STRING_BYTES,
      Math.max(2, budget.remainingBytes),
    );
    budget.remainingBytes -= jsonByteLength(clean);
    return clean;
  }
  if (typeof value !== "object") {
    const clean = truncateUtf8Exact(
      redactBridgeSecrets(String(value), secrets),
      256,
      Math.max(2, budget.remainingBytes),
    );
    budget.remainingBytes -= jsonByteLength(clean);
    return clean;
  }
  if (seen.has(value)) {
    budget.remainingBytes -= jsonByteLength("[CIRCULAR]");
    return "[CIRCULAR]";
  }
  if (depth >= MAX_BRIDGE_LOG_META_DEPTH) {
    budget.remainingBytes -= jsonByteLength("[TRUNCATED_DEPTH]");
    return "[TRUNCATED_DEPTH]";
  }

  seen.add(value);
  try {
    if (Array.isArray(value)) {
      budget.remainingBytes -= 2; // []
      const out: unknown[] = [];
      const limit = Math.min(value.length, MAX_BRIDGE_LOG_META_ITEMS);
      const markerBytes = jsonByteLength(TRUNCATED_SIZE_MARKER);
      for (let i = 0; i < limit; i++) {
        const comma = out.length > 0 ? 1 : 0;
        if (budget.remainingNodes <= 0 || budget.remainingBytes - comma <= markerBytes + 1) {
          if (budget.remainingBytes >= comma + markerBytes) {
            out.push(TRUNCATED_SIZE_MARKER);
            budget.remainingBytes -= comma + markerBytes;
          }
          break;
        }
        budget.remainingBytes -= comma;
        out.push(sanitizeLogNode(value[i], secrets, depth + 1, budget, seen));
      }
      if (value.length > MAX_BRIDGE_LOG_META_ITEMS) {
        const comma = out.length > 0 ? 1 : 0;
        const itemMarkerBytes = jsonByteLength("[TRUNCATED_ITEMS]");
        if (budget.remainingBytes >= comma + itemMarkerBytes) {
          out.push("[TRUNCATED_ITEMS]");
          budget.remainingBytes -= comma + itemMarkerBytes;
        }
      }
      return out;
    }

    budget.remainingBytes -= 2; // {}
    const out: Record<string, unknown> = {};
    const entries = Object.entries(value as Record<string, unknown>);
    const truncPropBytes = Buffer.byteLength(',"_truncated":true', "utf8");
    let count = 0;
    for (const [rawKey, rawVal] of entries) {
      if (rawVal === undefined) continue;
      if (count >= MAX_BRIDGE_LOG_META_ITEMS) {
        const extra = entries.length - count;
        const propBytes = Buffer.byteLength(`,"_truncatedItems":${extra}`, "utf8");
        if (budget.remainingBytes >= propBytes) {
          out._truncatedItems = extra;
          budget.remainingBytes -= propBytes;
        }
        break;
      }
      const key = truncateUtf8Exact(redactBridgeSecrets(rawKey, secrets), 128, 130);
      const overhead = (count > 0 ? 1 : 0) + jsonByteLength(key) + 1;
      if (budget.remainingNodes <= 0 || budget.remainingBytes - overhead <= truncPropBytes + 2) {
        if (budget.remainingBytes >= truncPropBytes) {
          out._truncated = true;
          budget.remainingBytes -= truncPropBytes;
        }
        break;
      }
      budget.remainingBytes -= overhead;
      const normalizedKey = key.replace(/-/g, "_");
      if (SENSITIVE_LOG_KEY_RE.test(normalizedKey)) {
        out[key] = "[REDACTED]";
        budget.remainingBytes -= jsonByteLength("[REDACTED]");
        budget.remainingNodes--;
      } else {
        out[key] = sanitizeLogNode(rawVal, secrets, depth + 1, budget, seen);
      }
      count++;
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

/**
 * Recursively redacts declared env secrets, credential patterns, and sensitive keys from
 * structured `host/log` metadata while strictly bounding depth, node count, per-string UTF-8
 * length (2 KiB), and final serialized JSON UTF-8 size (16 KiB).
 */
export function sanitizeBridgeLogMeta(
  meta: Record<string, unknown> | undefined,
  secrets: readonly string[],
): Record<string, unknown> | undefined {
  if (!meta) return undefined;
  const budget: LogSanitizeBudget = {
    remainingBytes: MAX_BRIDGE_LOG_META_BYTES,
    remainingNodes: MAX_BRIDGE_LOG_META_NODES,
  };
  const sanitized = sanitizeLogNode(meta, secrets, 0, budget, new WeakSet()) as Record<
    string,
    unknown
  >;
  // Defensive invariant check against final JSON UTF-8 byte ceiling.
  if (jsonByteLength(sanitized) > MAX_BRIDGE_LOG_META_BYTES) {
    const keys = Object.keys(sanitized);
    while (keys.length > 0 && jsonByteLength(sanitized) > MAX_BRIDGE_LOG_META_BYTES - 20) {
      const k = keys.pop();
      if (k !== undefined) delete sanitized[k];
    }
    sanitized._truncated = true;
  }
  return sanitized;
}
