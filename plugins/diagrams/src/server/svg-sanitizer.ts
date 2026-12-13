import { MAX_DIAGRAM_SVG_BYTES } from "../schema.ts";
import {
  assertLegalXmlCharacters,
  assertWellFormedSvgXml,
  findTagCloseIndex,
  isXmlWhitespace,
  parseXmlTagAttributes,
  transformSvgTags,
} from "./svg-xml.ts";

export class DiagramRenderError extends Error {
  readonly status: 400 | 413 | 503 | 504;
  readonly code: string;

  constructor(status: 400 | 413 | 503 | 504, code: string, message: string) {
    super(message);
    this.name = "DiagramRenderError";
    this.status = status;
    this.code = code;
  }
}

const FORBIDDEN_ELEMENTS = [
  "script",
  "foreignobject",
  "iframe",
  "object",
  "embed",
  "applet",
  "link",
  "meta",
  "base",
  "form",
  "input",
  "button",
  "textarea",
  "select",
  "option",
  "audio",
  "video",
  "source",
  "track",
  "canvas",
  "frame",
  "frameset",
  "animate",
  "animatetransform",
  "animatemotion",
  "animatecolor",
  "set",
  "handler",
  "listener",
  "discard",
  "feimage",
  "image",
] as const;

const FORBIDDEN_TAG_ALT = FORBIDDEN_ELEMENTS.join("|");
const PAIRED_FORBIDDEN_RE = new RegExp(
  `<\\s*(?:[a-z0-9_-]+:)?(?:${FORBIDDEN_TAG_ALT})(?:\\s[^>]*)?>[\\s\\S]*?<\\/\\s*(?:[a-z0-9_-]+:)?(?:${FORBIDDEN_TAG_ALT})\\s*>`,
  "gi",
);
const SELF_OR_OPEN_FORBIDDEN_RE = new RegExp(
  `<\\s*\\/?\\s*(?:[a-z0-9_-]+:)?(?:${FORBIDDEN_TAG_ALT})(?:\\s[^>]*)?\\/?\\s*>`,
  "gi",
);

const XML_PROLOG_RE = /^\s*<\?xml[\s\S]*?\?>\s*/i;
const DOCTYPE_INTERNAL_RE = /<!DOCTYPE\b[^>]*\[[\s\S]*?\]\s*>/gi;
const DOCTYPE_SIMPLE_RE = /<!DOCTYPE\b[^>]*>/gi;
const ENTITY_DECL_RE = /<!ENTITY\b[^>]*>/gi;
const COMMENT_RE = /<!--[\s\S]*?-->/g;
const CDATA_RE = /<!\[CDATA\[([\s\S]*?)\]\]>/gi;

const FORBIDDEN_ATTR_NAMES = new Set([
  "srcdoc",
  "formaction",
  "action",
  "background",
  "ping",
  "dynsrc",
  "lowsrc",
]);

const URI_ATTR_NAMES = new Set(["href", "xlink:href", "src"]);
const SAFE_FRAGMENT_RE = /^#[A-Za-z0-9_.:-]+$/;

function decodeEntitiesForCheck(input: string): string {
  return input
    .replace(/&#x([0-9a-f]+);?/gi, (_, hex: string) => {
      const cp = Number.parseInt(hex, 16);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : "";
    })
    .replace(/&#([0-9]+);?/g, (_, dec: string) => {
      const cp = Number.parseInt(dec, 10);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : "";
    })
    .replace(/&colon;/gi, ":")
    .replace(/&tab;/gi, "\t")
    .replace(/&newline;/gi, "\n")
    .replace(/&lpar;/gi, "(")
    .replace(/&rpar;/gi, ")")
    .replace(/&quot;/gi, '"')
    .replace(/&apos;/gi, "'");
}

function stripControlAndWhitespace(input: string): string {
  let out = "";
  for (let i = 0; i < input.length; i++) {
    const code = input.charCodeAt(i);
    if (code <= 32 || code === 127) continue;
    out += input[i] ?? "";
  }
  return out;
}

function isSafeInternalUri(rawValue: string): boolean {
  const decoded = decodeEntitiesForCheck(rawValue);
  const compact = stripControlAndWhitespace(decoded);
  if (!compact) return false;
  return SAFE_FRAGMENT_RE.test(compact);
}

function hasDisallowedUrlReference(decodedValue: string): boolean {
  const lowerCompact = stripControlAndWhitespace(decodedValue).toLowerCase();
  if (lowerCompact.includes("image-set(") || lowerCompact.includes("-webkit-image-set(")) {
    return true;
  }
  for (const match of decodedValue.matchAll(/url\s*\(([^)]*)\)/gi)) {
    const inner = (match[1] ?? "").trim().replace(/^['"]|['"]$/g, "");
    if (!isSafeInternalUri(inner)) return true;
  }
  if (/url\s*\([^)]*$/i.test(decodedValue)) return true;
  return false;
}

function sanitizeStyleText(rawCss: string): string {
  const noComments = rawCss.replace(/\/\*[\s\S]*?\*\//g, "");
  const decoded = decodeEntitiesForCheck(noComments);
  const lowerCompact = stripControlAndWhitespace(decoded).toLowerCase();
  if (
    lowerCompact.includes("@import") ||
    lowerCompact.includes("expression(") ||
    lowerCompact.includes("javascript:") ||
    lowerCompact.includes("vbscript:") ||
    lowerCompact.includes("-moz-binding") ||
    lowerCompact.includes("behavior:") ||
    lowerCompact.includes("image-set(") ||
    lowerCompact.includes("-webkit-image-set(")
  ) {
    return "";
  }
  // Allow only internal url(#fragment) references in CSS; strip external or data URLs.
  const sanitized = noComments.replace(/url\s*\(([^)]*)\)/gi, (full, inner: string) => {
    const trimmed = decodeEntitiesForCheck(inner)
      .trim()
      .replace(/^['"]|['"]$/g, "");
    return isSafeInternalUri(trimmed) ? full : "none";
  });
  // Defense-in-depth: catch entity-obfuscated `&#x75;rl(...)` that escaped the raw regex
  if (hasDisallowedUrlReference(decodeEntitiesForCheck(sanitized))) {
    return "";
  }
  return sanitized;
}

function sanitizeStyleBlocks(svg: string): string {
  return svg.replace(
    /<(\s*(?:[a-z0-9_-]+:)?style(?:\s[^>]*)?)>([\s\S]*?)<\/\s*(?:[a-z0-9_-]+:)?style\s*>/gi,
    (_full, openTag: string, cssBody: string) => {
      const safeCss = sanitizeStyleText(cssBody);
      if (!safeCss.trim()) return "";
      return `<${openTag}>${safeCss}</style>`;
    },
  );
}

function sanitizeTagAttributes(rawTag: string): string {
  if (rawTag.startsWith("</") || rawTag.startsWith("<!") || rawTag.startsWith("<?")) {
    return rawTag;
  }
  const selfClosing = rawTag.endsWith("/>");
  const inner = rawTag.slice(1, selfClosing ? -2 : -1);
  const nameMatch = /^([A-Za-z_:][A-Za-z0-9_.:-]*)/.exec(inner);
  if (!nameMatch?.[1]) {
    throw new DiagramRenderError(400, "invalid_svg_xml", "SVG contains invalid XML tag name");
  }
  const tagName = nameMatch[1];
  const attrSection = inner.slice(tagName.length);
  if (attrSection.length > 0 && !isXmlWhitespace(attrSection[0])) {
    throw new DiagramRenderError(
      400,
      "invalid_svg_xml",
      `SVG tag <${tagName}> has invalid attribute boundary`,
    );
  }

  // Validate raw XML 1.0 attribute syntax BEFORE stripping or rewriting any attribute
  const parsedAttrs = attrSection.length > 0 ? parseXmlTagAttributes(attrSection) : [];
  const safeAttrs: string[] = [];

  for (const attr of parsedAttrs) {
    const rawName = attr.name;
    const value = attr.value;
    const lowerName = rawName.toLowerCase();
    const localName = lowerName.includes(":")
      ? (lowerName.split(":").pop() ?? lowerName)
      : lowerName;

    // Strip all event handlers (onload, onerror, onclick, svg:onload, etc.)
    if (localName.startsWith("on")) continue;
    if (FORBIDDEN_ATTR_NAMES.has(localName)) continue;

    if (URI_ATTR_NAMES.has(lowerName) || URI_ATTR_NAMES.has(localName)) {
      if (!isSafeInternalUri(value)) continue;
      const escapedVal = value.replaceAll('"', "&quot;");
      safeAttrs.push(`${rawName}="${escapedVal}"`);
      continue;
    }

    if (localName === "style") {
      const safeStyle = sanitizeStyleText(value).trim();
      if (!safeStyle) continue;
      const escapedStyle = safeStyle.replaceAll('"', "&quot;");
      safeAttrs.push(`style="${escapedStyle}"`);
      continue;
    }

    // Unified URI & script-scheme guard across ALL presentation & general attributes
    // (fill, stroke, filter, clip-path, mask, marker-start/mid/end, cursor, etc.)
    const decodedVal = decodeEntitiesForCheck(value);
    const compactVal = stripControlAndWhitespace(decodedVal).toLowerCase();
    if (
      compactVal.includes("javascript:") ||
      compactVal.includes("vbscript:") ||
      compactVal.includes("data:text/html") ||
      compactVal.includes("data:image/svg+xml") ||
      compactVal.includes("expression(") ||
      hasDisallowedUrlReference(decodedVal)
    ) {
      continue;
    }

    const escapedVal = value.replaceAll('"', "&quot;").replaceAll(">", "&gt;");
    safeAttrs.push(`${rawName}="${escapedVal}"`);
  }

  const rest = safeAttrs.length > 0 ? ` ${safeAttrs.join(" ")}` : "";
  return `<${tagName}${rest}${selfClosing ? "/>" : ">"}`;
}

function ensureSvgNamespace(svg: string): string {
  if (!/^<svg(?:\s|\/|>)/i.test(svg)) return svg;
  const closeIdx = findTagCloseIndex(svg, 0);
  if (closeIdx === -1) return svg;
  const openTag = svg.slice(0, closeIdx + 1);
  const selfClosing = openTag.endsWith("/>");
  const inner = openTag.slice(1, selfClosing ? -2 : -1);
  const nameMatch = /^([A-Za-z_:][A-Za-z0-9_.:-]*)/.exec(inner);
  if (!nameMatch?.[1]) return svg;
  const tagName = nameMatch[1];
  const attrSection = inner.slice(tagName.length);
  const attrs = attrSection.length > 0 ? parseXmlTagAttributes(attrSection) : [];
  if (attrs.some((a) => a.name.toLowerCase() === "xmlns")) return svg;
  return (
    `<${tagName} xmlns="http://www.w3.org/2000/svg"${attrSection}${selfClosing ? "/>" : ">"}` +
    svg.slice(closeIdx + 1)
  );
}

export function sanitizeSvg(rawSvg: string, maxSvgBytes = MAX_DIAGRAM_SVG_BYTES): string {
  const inputBytes = Buffer.byteLength(rawSvg, "utf8");
  if (inputBytes === 0) {
    throw new DiagramRenderError(400, "empty_svg_output", "Renderer returned empty SVG output");
  }
  if (inputBytes > maxSvgBytes) {
    throw new DiagramRenderError(
      400,
      "svg_output_too_large",
      `Rendered SVG output exceeds ${maxSvgBytes} bytes`,
    );
  }

  assertLegalXmlCharacters(rawSvg);

  let current = rawSvg.replace(/^\uFEFF/, "");
  current = current.replace(XML_PROLOG_RE, "");
  current = current.replace(DOCTYPE_INTERNAL_RE, "");
  current = current.replace(DOCTYPE_SIMPLE_RE, "");
  current = current.replace(ENTITY_DECL_RE, "");
  current = current.replace(COMMENT_RE, "");
  current = current.replace(CDATA_RE, (_m, text: string) =>
    text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;"),
  );
  current = current.trim();

  if (!/^<svg\b/i.test(current) || !/<\/svg>\s*$/i.test(current)) {
    throw new DiagramRenderError(400, "invalid_svg_output", "Renderer did not return valid SVG");
  }

  // Fixed-point strip of dangerous elements so nested obfuscation (e.g. <scr<script>ipt>) cannot survive
  for (let pass = 0; pass < 8; pass++) {
    const next = current.replace(PAIRED_FORBIDDEN_RE, "").replace(SELF_OR_OPEN_FORBIDDEN_RE, "");
    if (next === current) break;
    current = next;
  }

  current = sanitizeStyleBlocks(current);
  current = transformSvgTags(current, sanitizeTagAttributes);
  current = ensureSvgNamespace(current.trim());

  if (!/^<svg\b/i.test(current) || !/<\/svg>\s*$/i.test(current)) {
    throw new DiagramRenderError(400, "invalid_svg_output", "Sanitized SVG root is invalid");
  }
  if (/<!(?:DOCTYPE|ENTITY)\b/i.test(current)) {
    throw new DiagramRenderError(400, "unsafe_svg_output", "SVG contains disallowed declarations");
  }
  assertLegalXmlCharacters(current);
  assertWellFormedSvgXml(current);

  if (Buffer.byteLength(current, "utf8") > maxSvgBytes) {
    throw new DiagramRenderError(
      400,
      "svg_output_too_large",
      `Sanitized SVG output exceeds ${maxSvgBytes} bytes`,
    );
  }

  return current;
}
