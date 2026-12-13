import { DiagramRenderError } from "./svg-sanitizer.ts";

const NUMERIC_CHAR_REF_RE = /&#(?:x([0-9a-f]+)|([0-9]+));/gi;
const VALID_XML_ENTITY_RE = /^&(?:amp|lt|gt|quot|apos|#[0-9]+|#x[0-9a-fA-F]+);/;
const XML_NAME_START_RE = /^[A-Za-z_:][A-Za-z0-9_.:-]*/;

export interface XmlTagAttribute {
  name: string;
  value: string;
  quote: '"' | "'";
}

export function isXmlWhitespace(ch: string | undefined): boolean {
  return ch === " " || ch === "\t" || ch === "\r" || ch === "\n";
}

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

export function assertLegalXmlCharacters(input: string): void {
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

export function parseXmlTagAttributes(attrSection: string): XmlTagAttribute[] {
  const attrs: XmlTagAttribute[] = [];
  const seenAttrs = new Set<string>();
  let pos = 0;
  let needsWhitespace = false;

  while (pos < attrSection.length) {
    const wsStart = pos;
    while (pos < attrSection.length && isXmlWhitespace(attrSection[pos])) {
      pos += 1;
    }
    if (pos >= attrSection.length) break;
    if (needsWhitespace && pos === wsStart) {
      throw new DiagramRenderError(
        400,
        "invalid_svg_xml",
        "SVG tag is missing whitespace between attributes",
      );
    }

    const nameMatch = XML_NAME_START_RE.exec(attrSection.slice(pos));
    if (!nameMatch?.[0]) {
      throw new DiagramRenderError(400, "invalid_svg_xml", "SVG tag contains invalid attribute");
    }
    const attrName = nameMatch[0];
    if (seenAttrs.has(attrName)) {
      throw new DiagramRenderError(
        400,
        "invalid_svg_xml",
        `SVG tag contains duplicate attribute "${attrName}"`,
      );
    }
    seenAttrs.add(attrName);
    pos += attrName.length;

    while (pos < attrSection.length && isXmlWhitespace(attrSection[pos])) pos += 1;
    if (attrSection[pos] !== "=") {
      throw new DiagramRenderError(
        400,
        "invalid_svg_xml",
        `SVG attribute "${attrName}" is missing '='`,
      );
    }
    pos += 1;

    while (pos < attrSection.length && isXmlWhitespace(attrSection[pos])) pos += 1;
    const quote = attrSection[pos];
    if (quote !== '"' && quote !== "'") {
      throw new DiagramRenderError(
        400,
        "invalid_svg_xml",
        `SVG attribute "${attrName}" value must be quoted`,
      );
    }
    pos += 1;

    const valueStart = pos;
    let closed = false;
    while (pos < attrSection.length) {
      const ch = attrSection[pos];
      if (ch === quote) {
        attrs.push({ name: attrName, value: attrSection.slice(valueStart, pos), quote });
        pos += 1;
        closed = true;
        break;
      }
      if (ch === "<") {
        throw new DiagramRenderError(
          400,
          "invalid_svg_xml",
          `SVG attribute "${attrName}" contains unescaped '<'`,
        );
      }
      if (ch === "&") {
        const entitySlice = attrSection.slice(pos, pos + 16);
        if (!VALID_XML_ENTITY_RE.test(entitySlice)) {
          throw new DiagramRenderError(
            400,
            "invalid_svg_xml",
            `SVG attribute "${attrName}" contains unescaped '&'`,
          );
        }
      }
      pos += 1;
    }

    if (!closed) {
      throw new DiagramRenderError(
        400,
        "invalid_svg_xml",
        `SVG attribute "${attrName}" has unclosed quote`,
      );
    }
    needsWhitespace = true;
  }

  return attrs;
}

export function findTagCloseIndex(svg: string, openIdx: number): number {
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

export function transformSvgTags(svg: string, transformTag: (rawTag: string) => string): string {
  const parts: string[] = [];
  let cursor = 0;
  let i = 0;
  while (i < svg.length) {
    if (svg[i] !== "<") {
      i += 1;
      continue;
    }
    if (i > cursor) parts.push(svg.slice(cursor, i));
    const closeIdx = findTagCloseIndex(svg, i);
    if (closeIdx === -1) {
      throw new DiagramRenderError(400, "invalid_svg_xml", "SVG contains unclosed XML tag");
    }
    parts.push(transformTag(svg.slice(i, closeIdx + 1)));
    i = closeIdx + 1;
    cursor = i;
  }
  if (cursor < svg.length) parts.push(svg.slice(cursor));
  return parts.join("");
}

export function assertWellFormedSvgXml(svg: string): void {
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
        const closeMatch = /^([A-Za-z_:][A-Za-z0-9_.:-]*)\s*$/.exec(rawTag.slice(1));
        const closeName = closeMatch?.[1] ?? "";
        const expected = stack.pop();
        if (!closeName || expected !== closeName) {
          throw new DiagramRenderError(
            400,
            "invalid_svg_xml",
            `Mismatched closing XML tag </${rawTag.slice(1).trim()}>`,
          );
        }
      } else if (!rawTag.startsWith("!") && !rawTag.startsWith("?")) {
        const selfClosing = rawTag.endsWith("/");
        const body = selfClosing ? rawTag.slice(0, -1) : rawTag;
        const nameMatch = XML_NAME_START_RE.exec(body);
        if (!nameMatch?.[0]) {
          throw new DiagramRenderError(400, "invalid_svg_xml", "SVG contains invalid XML tag name");
        }
        const tagName = nameMatch[0];
        const attrSection = body.slice(tagName.length);
        if (attrSection.length > 0) {
          if (!isXmlWhitespace(attrSection[0])) {
            throw new DiagramRenderError(
              400,
              "invalid_svg_xml",
              `SVG tag <${tagName}> has invalid attribute boundary`,
            );
          }
          parseXmlTagAttributes(attrSection);
        }
        if (stack.length === 0) {
          rootCount += 1;
          if (rootCount > 1 || tagName.toLowerCase() !== "svg") {
            throw new DiagramRenderError(
              400,
              "invalid_svg_xml",
              "SVG must have a single <svg> root",
            );
          }
        }
        if (!selfClosing) stack.push(tagName);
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
