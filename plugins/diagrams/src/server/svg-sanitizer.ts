import { MAX_DIAGRAM_SVG_BYTES } from "../schema.ts";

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
const NUMERIC_CHAR_REF_RE = /&#(?:x([0-9a-f]+)|([0-9]+));/gi;
const VALID_XML_ENTITY_RE = /^&(?:amp|lt|gt|quot|apos|#[0-9]+|#x[0-9a-fA-F]+);/;

function isLegalXml10CodePoint(cp: number): boolean {
  return (
    cp === 0x09 ||
    cp === 0x0a ||
    cp === 0x0d ||
    (cp >= 0x20 && cp <= 0xd7ff) ||
    (cp >= 0xe000 && cp <= 0xfffd) ||
    (cp >= 0x10000 && cp <= 0x10ffff)
  );
}

function assertLegalXmlCharacters(input: string): void {
  for (let i = 0; i < input.length; i++) {
    const code = input.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < input.length ? input.charCodeAt(i + 1) : 0;
      if (next < 0xdc00 || next > 0xdfff) {
        throw new DiagramRenderError(
          400,
          "invalid_svg_xml",
          "SVG contains unpaired UTF-16 surrogate",
        );
      }
      const cp = ((code - 0xd800) << 10) + (next - 0xdc00) + 0x10000;
      if (!isLegalXml10CodePoint(cp)) {
        throw new DiagramRenderError(
          400,
          "invalid_svg_xml",
          "SVG contains illegal XML 1.0 character",
        );
      }
      i += 1;
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) {
      throw new DiagramRenderError(
        400,
        "invalid_svg_xml",
        "SVG contains unpaired UTF-16 surrogate",
      );
    }
    if (!isLegalXml10CodePoint(code)) {
      throw new DiagramRenderError(
        400,
        "invalid_svg_xml",
        `SVG contains illegal XML 1.0 control character (0x${code.toString(16).padStart(2, "0")})`,
      );
    }
  }

  for (const match of input.matchAll(NUMERIC_CHAR_REF_RE)) {
    const cp =
      match[1] !== undefined ? Number.parseInt(match[1], 16) : Number.parseInt(match[2] ?? "", 10);
    if (!Number.isFinite(cp) || !isLegalXml10CodePoint(cp)) {
      throw new DiagramRenderError(
        400,
        "invalid_svg_xml",
        "SVG contains illegal XML numeric character reference",
      );
    }
  }
}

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
    .replace(/&rpar;/gi, ")");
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
  // Catch unclosed `url(` obfuscation too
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
  // Allow only internal url(#fragment) references in CSS; strip external or data URLs
  // (operate on entity-decoded text so `&#x75;rl(...)` cannot slip past the check).
  const sanitized = decoded.replace(/url\s*\(([^)]*)\)/gi, (full, inner: string) => {
    const trimmed = inner.trim().replace(/^['"]|['"]$/g, "");
    return isSafeInternalUri(trimmed) ? full : "none";
  });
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
  const nameMatch = /^\s*([A-Za-z][A-Za-z0-9_.:-]*)/.exec(inner);
  if (!nameMatch?.[1]) return "";
  const tagName = nameMatch[1];
  let rest = inner.slice(nameMatch[0].length);

  const safeAttrs: string[] = [];
  const attrRe =
    /\s+([A-Za-z_:][A-Za-z0-9_.:-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;

  for (const m of rest.matchAll(attrRe)) {
    const rawName = m[1];
    if (!rawName) continue;
    const lowerName = rawName.toLowerCase();
    const localName = lowerName.includes(":")
      ? (lowerName.split(":").pop() ?? lowerName)
      : lowerName;
    const value = m[2] ?? m[3] ?? m[4] ?? "";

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

    if (m[2] !== undefined || m[3] !== undefined || m[4] !== undefined) {
      const escapedVal = value
        .replaceAll('"', "&quot;")
        .replaceAll("<", "&lt;")
        .replaceAll(">", "&gt;");
      safeAttrs.push(`${rawName}="${escapedVal}"`);
    } else {
      safeAttrs.push(`${rawName}=""`);
    }
  }

  rest = safeAttrs.length > 0 ? ` ${safeAttrs.join(" ")}` : "";
  return `<${tagName}${rest}${selfClosing ? "/>" : ">"}`;
}

function ensureSvgNamespace(svg: string): string {
  return svg.replace(/^<svg\b([^>]*)>/i, (full, attrs: string) => {
    if (/\bxmlns\s*=/i.test(attrs)) return full;
    return `<svg xmlns="http://www.w3.org/2000/svg"${attrs}>`;
  });
}

function findTagCloseIndex(svg: string, openIdx: number): number {
  let quote: '"' | "'" | null = null;
  for (let j = openIdx + 1; j < svg.length; j++) {
    const ch = svg[j];
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === "<") {
      throw new DiagramRenderError(400, "invalid_svg_xml", "SVG contains malformed nested '<'");
    }
    if (ch === ">") return j;
  }
  return -1;
}

function assertWellFormedSvgXml(svg: string): void {
  const stack: string[] = [];
  let rootCount = 0;
  let i = 0;
  while (i < svg.length) {
    const ch = svg[i];
    if (ch === "<") {
      const closeIdx = findTagCloseIndex(svg, i);
      if (closeIdx === -1) {
        throw new DiagramRenderError(400, "invalid_svg_xml", "SVG contains unclosed XML tag");
      }
      const rawTag = svg.slice(i + 1, closeIdx);
      if (rawTag.startsWith("/")) {
        const closeName = rawTag.slice(1).trim();
        const expected = stack.pop();
        if (!closeName || expected !== closeName) {
          throw new DiagramRenderError(
            400,
            "invalid_svg_xml",
            `Mismatched closing XML tag </${closeName}>`,
          );
        }
      } else if (!rawTag.startsWith("!") && !rawTag.startsWith("?")) {
        const selfClosing = rawTag.endsWith("/");
        const nameMatch = /^([A-Za-z_][A-Za-z0-9_.:-]*)/.exec(rawTag);
        if (!nameMatch?.[1]) {
          throw new DiagramRenderError(400, "invalid_svg_xml", "SVG contains invalid XML tag name");
        }
        if (stack.length === 0) {
          rootCount += 1;
          if (rootCount > 1 || nameMatch[1].toLowerCase() !== "svg") {
            throw new DiagramRenderError(
              400,
              "invalid_svg_xml",
              "SVG must have a single <svg> root",
            );
          }
        }
        if (!selfClosing) stack.push(nameMatch[1]);
      }
      i = closeIdx + 1;
      continue;
    }
    if (ch === "&") {
      const slice = svg.slice(i, i + 16);
      if (!VALID_XML_ENTITY_RE.test(slice)) {
        throw new DiagramRenderError(400, "invalid_svg_xml", "SVG contains unescaped '&' entity");
      }
    }
    i += 1;
  }

  if (rootCount !== 1 || stack.length !== 0) {
    throw new DiagramRenderError(400, "invalid_svg_xml", "SVG has unbalanced XML tags");
  }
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
  current = current.replace(/<[^>]+>/g, (tag) => sanitizeTagAttributes(tag));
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
