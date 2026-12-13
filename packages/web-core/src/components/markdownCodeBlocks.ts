export interface MessageBodySegmentText {
  kind: "text";
  text: string;
}

export interface MessageBodySegmentCode {
  kind: "code";
  language: string;
  source: string;
  raw: string;
}

export type MessageBodySegment = MessageBodySegmentText | MessageBodySegmentCode;

type Container = { kind: "blockquote" } | { kind: "list_item"; indent: number };

interface ActiveFence {
  containerDepth: number;
  topLevel: boolean;
  fenceChar: "`" | "~";
  fenceLen: number;
  openIndent: number;
  language: string;
  rawLines: string[];
  sourceLines: string[];
}

interface LineCursor {
  line: string;
  pos: number;
  col: number;
  partialSpaces: number;
}

const OPEN_FENCE_RE = /^(`{3,}|~{3,})([^\n]*)$/;
const LIST_MARKER_RE = /^(?:([-+*])|(\d{1,9})([.)]))(?:([ \t]+)|$)/;
const THEMATIC_BREAK_RE = /^(?:(\*[ \t]*){3,}|(-[ \t]*){3,}|(_[ \t]*){3,})$/;

function makeCursor(line: string): LineCursor {
  return { line, pos: 0, col: 0, partialSpaces: 0 };
}

function cloneCursor(c: LineCursor): LineCursor {
  return { line: c.line, pos: c.pos, col: c.col, partialSpaces: c.partialSpaces };
}

function peekIndentSpaces(c: LineCursor): number {
  let spaces = c.partialSpaces;
  let col = c.col + spaces;
  let pos = c.pos;
  while (pos < c.line.length) {
    const ch = c.line[pos];
    if (ch === " ") {
      spaces += 1;
      col += 1;
      pos += 1;
    } else if (ch === "\t") {
      const step = 4 - (col % 4);
      spaces += step;
      col += step;
      pos += 1;
    } else {
      break;
    }
  }
  return spaces;
}

function isBlankFrom(c: LineCursor): boolean {
  for (let i = c.pos; i < c.line.length; i++) {
    const ch = c.line[i];
    if (ch !== " " && ch !== "\t") return false;
  }
  return true;
}

function advanceSpaces(c: LineCursor, maxCols: number): number {
  let consumed = 0;
  while (consumed < maxCols) {
    if (c.partialSpaces > 0) {
      const take = Math.min(c.partialSpaces, maxCols - consumed);
      c.partialSpaces -= take;
      c.col += take;
      consumed += take;
      continue;
    }
    if (c.pos >= c.line.length) break;
    const ch = c.line[c.pos];
    if (ch === " ") {
      c.pos += 1;
      c.col += 1;
      consumed += 1;
    } else if (ch === "\t") {
      const step = 4 - (c.col % 4);
      c.pos += 1;
      const take = Math.min(step, maxCols - consumed);
      c.col += take;
      consumed += take;
      c.partialSpaces = step - take;
    } else {
      break;
    }
  }
  return consumed;
}

function remainingText(c: LineCursor): string {
  const prefix = c.partialSpaces > 0 ? " ".repeat(c.partialSpaces) : "";
  return prefix + c.line.slice(c.pos);
}

function matchExistingContainers(
  containers: Container[],
  cursor: LineCursor,
): { matchedDepth: number; isBlank: boolean } {
  let matched = 0;
  for (let i = 0; i < containers.length; i++) {
    const cont = containers[i];
    if (!cont) break;
    if (cont.kind === "blockquote") {
      const probe = cloneCursor(cursor);
      const spaces = peekIndentSpaces(probe);
      if (spaces > 3) break;
      advanceSpaces(probe, spaces);
      if (probe.line[probe.pos] !== ">") break;
      probe.pos += 1;
      probe.col += 1;
      // Optional single space (or 1 column from a tab) after '>' per CommonMark §5.1
      advanceSpaces(probe, 1);
      cursor.pos = probe.pos;
      cursor.col = probe.col;
      cursor.partialSpaces = probe.partialSpaces;
      matched += 1;
    } else {
      if (isBlankFrom(cursor)) {
        matched += 1;
        continue;
      }
      const spaces = peekIndentSpaces(cursor);
      if (spaces < cont.indent) break;
      advanceSpaces(cursor, cont.indent);
      matched += 1;
    }
  }
  return { matchedDepth: matched, isBlank: isBlankFrom(cursor) };
}

function tryOpenContainer(containers: Container[], cursor: LineCursor): boolean {
  const spaces = peekIndentSpaces(cursor);
  if (spaces > 3 || isBlankFrom(cursor)) return false;

  const probe = cloneCursor(cursor);
  advanceSpaces(probe, spaces);
  const rest = remainingText(probe);

  if (rest.startsWith(">")) {
    probe.pos += 1;
    probe.col += 1;
    advanceSpaces(probe, 1);
    cursor.pos = probe.pos;
    cursor.col = probe.col;
    cursor.partialSpaces = probe.partialSpaces;
    containers.push({ kind: "blockquote" });
    return true;
  }

  if (THEMATIC_BREAK_RE.test(rest)) return false;

  const listMatch = LIST_MARKER_RE.exec(rest);
  if (!listMatch) return false;

  const markerLen = (listMatch[1] ?? `${listMatch[2] ?? ""}${listMatch[3] ?? ""}`).length;
  // Advance past leading spaces + marker
  advanceSpaces(cursor, spaces);
  cursor.pos += markerLen;
  cursor.col += markerLen;

  const spacesAfterMarker = peekIndentSpaces(cursor);
  const afterIsBlank = isBlankFrom(cursor);
  let paddingCols: number;
  if (afterIsBlank) {
    paddingCols = 1;
  } else if (spacesAfterMarker >= 5) {
    // CommonMark §5.2: indented code block inside list item uses 1 space padding
    paddingCols = 1;
  } else {
    paddingCols = Math.max(1, spacesAfterMarker);
  }
  advanceSpaces(cursor, paddingCols);
  containers.push({ kind: "list_item", indent: spaces + markerLen + paddingCols });
  return true;
}

function tryMatchFenceOpen(
  cursor: LineCursor,
): { fenceChar: "`" | "~"; fenceLen: number; openIndent: number; language: string } | null {
  const spaces = peekIndentSpaces(cursor);
  if (spaces > 3) return null;
  const probe = cloneCursor(cursor);
  advanceSpaces(probe, spaces);
  const rest = remainingText(probe);
  const match = OPEN_FENCE_RE.exec(rest);
  if (!match?.[1]) return null;
  const fence = match[1];
  const fenceChar = (fence[0] ?? "`") as "`" | "~";
  const info = (match[2] ?? "").trim();
  if (fenceChar === "`" && info.includes("`")) return null;
  const language = (info.split(/\s+/)[0] ?? "").toLowerCase();
  return { fenceChar, fenceLen: fence.length, openIndent: spaces, language };
}

function isFenceClose(cursor: LineCursor, fence: ActiveFence): boolean {
  const spaces = peekIndentSpaces(cursor);
  if (spaces > 3) return false;
  const probe = cloneCursor(cursor);
  advanceSpaces(probe, spaces);
  const rest = remainingText(probe);
  let count = 0;
  while (count < rest.length && rest[count] === fence.fenceChar) {
    count += 1;
  }
  if (count < fence.fenceLen) return false;
  for (let i = count; i < rest.length; i++) {
    const ch = rest[i];
    if (ch !== " " && ch !== "\t") return false;
  }
  return true;
}

export function parseMessageCodeBlocks(body: string): MessageBodySegment[] {
  const normalized = body.replace(/\r\n?/g, "\n");
  if (!normalized.includes("```") && !normalized.includes("~~~")) {
    return [{ kind: "text", text: body }];
  }

  const lines = normalized.split("\n");
  const segments: MessageBodySegment[] = [];
  let textLines: string[] = [];
  const containers: Container[] = [];
  let activeFence: ActiveFence | null = null;

  const flushText = () => {
    if (textLines.length === 0) return;
    segments.push({ kind: "text", text: textLines.join("\n") });
    textLines = [];
  };

  const closeActiveFence = (closedCleanly: boolean) => {
    if (!activeFence) return;
    const fence = activeFence;
    activeFence = null;
    if (closedCleanly && fence.topLevel) {
      flushText();
      segments.push({
        kind: "code",
        language: fence.language,
        source: fence.sourceLines.join("\n"),
        raw: fence.rawLines.join("\n"),
      });
    } else {
      for (const rawLine of fence.rawLines) {
        textLines.push(rawLine);
      }
    }
  };

  for (const line of lines) {
    const cursor = makeCursor(line);
    const { matchedDepth, isBlank } = matchExistingContainers(containers, cursor);

    // If any container wrapping an active fence ended on this line, close that fence before continuing.
    if (activeFence && matchedDepth < activeFence.containerDepth) {
      closeActiveFence(false);
    }
    containers.length = matchedDepth;

    if (activeFence) {
      if (isFenceClose(cursor, activeFence)) {
        activeFence.rawLines.push(line);
        closeActiveFence(true);
      } else {
        activeFence.rawLines.push(line);
        if (activeFence.topLevel) {
          const contentCursor = cloneCursor(cursor);
          advanceSpaces(contentCursor, activeFence.openIndent);
          activeFence.sourceLines.push(remainingText(contentCursor));
        }
      }
      continue;
    }

    if (isBlank) {
      textLines.push(line);
      continue;
    }

    // Open any nested blockquotes or list items on the current line.
    while (tryOpenContainer(containers, cursor)) {
      if (isBlankFrom(cursor)) break;
    }

    const opened = tryMatchFenceOpen(cursor);
    if (opened) {
      activeFence = {
        containerDepth: containers.length,
        topLevel: containers.length === 0,
        fenceChar: opened.fenceChar,
        fenceLen: opened.fenceLen,
        openIndent: opened.openIndent,
        language: opened.language,
        rawLines: [line],
        sourceLines: [],
      };
      continue;
    }

    textLines.push(line);
  }

  if (activeFence) {
    // Unclosed fence consumes all lines to EOF without emitting inner example fences.
    closeActiveFence(false);
  }
  flushText();
  return segments;
}
