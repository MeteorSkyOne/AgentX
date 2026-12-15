import type { WorkspaceGitScope } from "../schema.ts";

export function qStr(v: string | string[] | undefined): string | undefined {
  return Array.isArray(v) ? v[0] : v;
}

export function parseBool(v: string | undefined): boolean {
  return v === "1" || v === "true";
}

export function parsePositiveInt(v: string | undefined, fallback: number): number {
  if (!v) return fallback;
  const n = Number.parseInt(v, 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

export function parseNonNegativeInt(v: string | undefined, fallback: number): number {
  if (!v) return fallback;
  const n = Number.parseInt(v, 10);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

export function parseGitScope(v: string | undefined): WorkspaceGitScope | undefined {
  if (v === "working_tree" || v === "branch" || v === "commit") return v;
  return undefined;
}

const FORCE_ATTACHMENT_MIME_RE =
  /^(text\/html|image\/svg\+xml|application\/javascript|text\/javascript|application\/pdf)\b/i;

export function buildContentResponseHeaders(
  contentType: string,
  size: number,
  name: string,
  forceDownload: boolean,
): Record<string, string> {
  const safeName = name.replace(/["\\\r\n]/g, "_");
  const mustDownload = forceDownload || FORCE_ATTACHMENT_MIME_RE.test(contentType);
  return {
    "content-type": contentType,
    "content-length": String(size),
    "x-content-type-options": "nosniff",
    "content-security-policy": "default-src 'none'; sandbox",
    "cache-control": "private, max-age=3600",
    "content-disposition": `${mustDownload ? "attachment" : "inline"}; filename="${safeName}"`,
  };
}
